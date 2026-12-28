'use strict';
/**
 * Prueba local de la persistencia duradera con Turso SIN cuenta real.
 *
 * Levanta «Tursos falsos»: servidores HTTP que imitan la API real de
 * Turso (POST /v2/pipeline) ejecutando el SQL contra una SQLite de
 * verdad (node:sqlite) guardada en un fichero. Así el doble se comporta
 * como libSQL (mismo SQL, mismos tipos) y, sobre todo, CONSERVA los
 * datos cuando el servidor de la app «reinicia» con otra SQLite local.
 *
 * Escenarios:
 *   A. Con TURSO_URL/TURSO_TOKEN en el entorno, el servidor usa Turso
 *      desde el arranque: registro, login y conquista funcionan, y un
 *      «redespliegue» (misma app, SQLite local nueva y vacía) conserva
 *      cuentas y territorios.
 *   B. Restauración del dueño sin sesión (POST /api/db/restore): vale
 *      con el servidor vacío y restaura también la configuración de
 *      Strava; se rechaza si ya hay usuarios (403) o si la base ya está
 *      configurada (409).
 *   C. Configuración desde la app (POST /api/db/config): solo el primer
 *      usuario (el dueño), migra y copia los datos locales (la sesión
 *      sigue valiendo) y no se puede repetir (409).
 *
 * Uso: node turso-test.mjs   (sale con código 0 si todo pasa)
 * El modo SQLite local sin Turso lo cubren e2e.mjs y strava-test.mjs.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'token-turso-de-prueba';

// ------------------------------------------------------------- Turso falso
// Doble de la API HTTP de Turso respaldado por una SQLite real en fichero.
function crearMockTurso(dbFile) {
  try { fs.unlinkSync(dbFile); } catch { /* no existía */ }
  const db = new DatabaseSync(dbFile);
  const enc = v => {
    if (v === null || v === undefined) return { type: 'null' };
    if (typeof v === 'number') {
      return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
    }
    if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
    return { type: 'text', value: String(v) };
  };
  const dec = v => {
    if (!v || v.type === 'null') return null;
    if (v.type === 'integer') return Number(v.value);
    if (v.type === 'float') return Number(v.value);
    return v.value;
  };
  function execute(stmt) {
    const sql = stmt.sql;
    const args = (stmt.args || []).map(dec);
    if (/^\s*(CREATE|ALTER|DROP)\b/i.test(sql)) {
      db.exec(sql);
      return { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
    }
    const prepared = db.prepare(sql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql)) {
      const rows = prepared.all(...args);
      let cols = [];
      try { cols = prepared.columns().map(c => ({ name: c.name })); }
      catch { cols = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : []; }
      return {
        cols,
        rows: rows.map(r => cols.map(c => enc(r[c.name]))),
        affected_row_count: 0, last_insert_rowid: null,
      };
    }
    const r = prepared.run(...args);
    return {
      cols: [], rows: [],
      affected_row_count: Number(r.changes),
      last_insert_rowid: r.lastInsertRowid != null ? String(r.lastInsertRowid) : null,
    };
  }
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.method !== 'POST' || !req.url.startsWith('/v2/pipeline')) return send(404, { error: 'not found' });
      if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) return send(401, { error: 'unauthorized' });
      let parsed;
      try { parsed = JSON.parse(body); } catch { return send(400, { error: 'bad json' }); }
      const results = [];
      for (const rq of parsed.requests || []) {
        if (rq.type === 'close') { results.push({ type: 'ok', response: { type: 'close' } }); continue; }
        if (rq.type !== 'execute') { results.push({ type: 'error', error: { message: `tipo no soportado: ${rq.type}`, code: 'UNKNOWN' } }); continue; }
        try { results.push({ type: 'ok', response: { type: 'execute', result: execute(rq.stmt) } }); }
        catch (e) { results.push({ type: 'error', error: { message: String(e.message || e), code: 'SQLITE_ERROR' } }); }
      }
      return send(200, { baton: null, base_url: null, results });
    });
  });
  return { server, db };
}

// -------------------------------------------------------------------- utilidades
let fallos = 0;
function ok(cond, nombre) {
  console.log(`${cond ? 'OK  ' : 'FALLO'} ${nombre}`);
  if (!cond) fallos++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, nombre, timeout = 9000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return true; await sleep(250); }
  console.log(`FALLO (timeout) ${nombre}`); fallos++; return false;
}
async function api(base, method, p, token, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}
function arrancar(envExtra, dbFile) {
  try { fs.unlinkSync(dbFile); } catch { /* no existía */ }
  const child = spawn(process.execPath, [path.join(DIR, 'server.js')], {
    env: { ...process.env, TURSO_URL: '', TURSO_TOKEN: '', STRAVA_CLIENT_ID: '', STRAVA_CLIENT_SECRET: '', STRAVA_VERIFY_TOKEN: '', ...envExtra, DB_PATH: dbFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', d => process.stderr.write(`[servidor] ${d}`));
  return child;
}
const runActivity = (started_at, pace) => ({
  league: 'run', started_at, duration_sec: 1500, distance_m: 5000,
  avg_speed_kmh: 12, max_speed_kmh: 18,
  passes: [{ territory_id: 'antezana', meters_inside: 500, pace_sec_km: pace }],
});

// ------------------------------------------------------------------------- main
const hijos = [];
const mocks = [];
const P = { mockA: 3231, mockB: 3232, mockC: 3233, a: 3220, b: 3221, b2: 3222, c: 3223 };
const base = p => `http://127.0.0.1:${p}`;
try {
  const mockA = crearMockTurso('/tmp/turso-mock-a.db'); mocks.push(mockA);
  const mockB = crearMockTurso('/tmp/turso-mock-b.db'); mocks.push(mockB);
  const mockC = crearMockTurso('/tmp/turso-mock-c.db'); mocks.push(mockC);
  await new Promise(r => mockA.server.listen(P.mockA, r));
  await new Promise(r => mockB.server.listen(P.mockB, r));
  await new Promise(r => mockC.server.listen(P.mockC, r));
  const urlA = `http://127.0.0.1:${P.mockA}`;
  const urlB = `libsql://falso-b.turso.io`; // se reescribe abajo: el doble escucha en http local
  const urlBlocal = `http://127.0.0.1:${P.mockB}`;
  const urlC = `http://127.0.0.1:${P.mockC}`;
  void urlB;

  // ------------------------------------------------ A) Turso desde el arranque
  hijos.push(arrancar({ PORT: String(P.a), HOST: '127.0.0.1', TURSO_URL: urlA, TURSO_TOKEN: TOKEN }, '/tmp/app-a1.db'));
  await waitFor(async () => (await fetch(base(P.a) + '/').catch(() => null))?.ok, 'arranque del servidor A con Turso por entorno');
  const stA = await api(base(P.a), 'GET', '/api/db/status', null);
  ok(stA.json.configured === true && stA.json.backend === 'turso' && stA.json.users_exist === false,
    'A: /api/db/status dice configurado (turso) y sin usuarios');

  const regA = await api(base(P.a), 'POST', '/api/auth/register', null, { handle: 'dueno_turso', password: 'secreto1' });
  ok(regA.status === 201, 'A: registro contra Turso');
  const tokA = regA.json.token;
  const loginA = await api(base(P.a), 'POST', '/api/auth/login', null, { handle: 'dueno_turso', password: 'secreto1' });
  ok(loginA.status === 200 && !!loginA.json.token, 'A: login contra Turso');

  let last = null;
  for (const [fecha, pace] of [['2026-12-10T10:00:00Z', 330], ['2026-12-11T10:00:00Z', 320], ['2026-12-12T10:00:00Z', 310]]) {
    last = await api(base(P.a), 'POST', '/api/activities', tokA, runActivity(fecha, pace));
  }
  ok(last.json.results?.[0]?.result === 'conquered' && last.json.results?.[0]?.reference_pace_sec_km === 320,
    'A: conquista de Antezana contra Turso (referencia 320)');

  // «Redespliegue»: se mata el proceso y se arranca con OTRA SQLite local
  // vacía (como hace Render gratis) pero el mismo Turso.
  hijos[0].kill(); await sleep(400);
  hijos.push(arrancar({ PORT: String(P.a), HOST: '127.0.0.1', TURSO_URL: urlA, TURSO_TOKEN: TOKEN }, '/tmp/app-a2.db'));
  await waitFor(async () => (await fetch(base(P.a) + '/').catch(() => null))?.ok, 'arranque del servidor A tras el «redespliegue»');
  const stA2 = await api(base(P.a), 'GET', '/api/db/status', null);
  ok(stA2.json.users_exist === true, 'A: tras el redespliegue sigue habiendo usuarios (están en Turso)');
  const loginA2 = await api(base(P.a), 'POST', '/api/auth/login', null, { handle: 'dueno_turso', password: 'secreto1' });
  ok(loginA2.status === 200, 'A: el login de siempre funciona tras el redespliegue');
  const terrA2 = await api(base(P.a), 'GET', '/api/territories?league=run', loginA2.json.token);
  const antA2 = terrA2.json.territories.find(t => t.id === 'antezana');
  ok(antA2.owner_handle === 'dueno_turso' && antA2.reference_pace_sec_km === 320,
    'A: Antezana sigue conquistada por dueno_turso tras el redespliegue');

  // ------------------------------------------------ B) Restauración del dueño
  hijos.push(arrancar({ PORT: String(P.b), HOST: '127.0.0.1' }, '/tmp/app-b1.db'));
  await waitFor(async () => (await fetch(base(P.b) + '/').catch(() => null))?.ok, 'arranque del servidor B (solo local)');
  const stB = await api(base(P.b), 'GET', '/api/db/status', null);
  ok(stB.json.configured === false && stB.json.users_exist === false, 'B: servidor local sin configurar y sin usuarios');

  const restore = await api(base(P.b), 'POST', '/api/db/restore', null, {
    turso_url: urlBlocal, turso_token: TOKEN,
    strava: { client_id: '999', client_secret: 'secreto-falso', verify_token: 'token-secreto-de-prueba' },
  });
  ok(restore.status === 200 && restore.json.configured === true && restore.json.users_exist === false,
    'B: la restauración sin sesión conecta con Turso (aún sin usuarios allí)');
  const stB2 = await api(base(P.b), 'GET', '/api/db/status', null);
  ok(stB2.json.configured === true && stB2.json.backend === 'turso', 'B: tras restaurar, el backend activo es turso');

  const regB = await api(base(P.b), 'POST', '/api/auth/register', null, { handle: 'dueno_rest', password: 'secreto1' });
  ok(regB.status === 201, 'B: el dueño recrea su cuenta tras la restauración');
  const csB = await api(base(P.b), 'GET', '/api/strava/config-status', regB.json.token);
  ok(csB.json.configured === true, 'B: la configuración de Strava también quedó restaurada');
  const csDbB = await api(base(P.b), 'GET', '/api/db/config-status', regB.json.token);
  ok(csDbB.json.configured === true && csDbB.json.can_setup === false, 'B: db/config-status configurado tras restaurar');

  const restore2 = await api(base(P.b), 'POST', '/api/db/restore', null, { turso_url: urlBlocal, turso_token: TOKEN });
  ok(restore2.status === 409, 'B: restaurar con la base ya configurada → 409');

  hijos.push(arrancar({ PORT: String(P.b2), HOST: '127.0.0.1' }, '/tmp/app-b2.db'));
  await waitFor(async () => (await fetch(base(P.b2) + '/').catch(() => null))?.ok, 'arranque del servidor B2 (solo local)');
  const regB2 = await api(base(P.b2), 'POST', '/api/auth/register', null, { handle: 'alguien', password: 'secreto1' });
  ok(regB2.status === 201, 'B2: registro local previo');
  const restoreBad = await api(base(P.b2), 'POST', '/api/db/restore', null, { turso_url: urlBlocal, turso_token: TOKEN });
  ok(restoreBad.status === 403, 'B2: restaurar con usuarios ya registrados → 403 (cerrado)');

  // ------------------------------------------------ C) Configuración desde la app
  hijos.push(arrancar({ PORT: String(P.c), HOST: '127.0.0.1' }, '/tmp/app-c1.db'));
  await waitFor(async () => (await fetch(base(P.c) + '/').catch(() => null))?.ok, 'arranque del servidor C (solo local)');
  const regC = await api(base(P.c), 'POST', '/api/auth/register', null, { handle: 'dueno_db', password: 'secreto1' });
  const regC2 = await api(base(P.c), 'POST', '/api/auth/register', null, { handle: 'segundo_db', password: 'secreto1' });
  const tokC = regC.json.token, tokC2 = regC2.json.token;
  ok(regC.status === 201 && regC2.status === 201, 'C: registro del dueño y de un segundo usuario en local');

  const csC = await api(base(P.c), 'GET', '/api/db/config-status', tokC);
  ok(csC.json.configured === false && csC.json.can_setup === true, 'C: el dueño puede configurar la base duradera');
  const csC2 = await api(base(P.c), 'GET', '/api/db/config-status', tokC2);
  ok(csC2.json.configured === false && csC2.json.can_setup === false, 'C: el segundo usuario NO puede configurarla');
  const postC2 = await api(base(P.c), 'POST', '/api/db/config', tokC2, { turso_url: urlC, turso_token: TOKEN });
  ok(postC2.status === 403, 'C: el segundo usuario recibe 403 al intentarlo');
  const postBad = await api(base(P.c), 'POST', '/api/db/config', tokC, { turso_url: 'no-es-una-url', turso_token: TOKEN });
  ok(postBad.status === 400, 'C: dirección inválida → 400');
  const postDead = await api(base(P.c), 'POST', '/api/db/config', tokC, { turso_url: 'http://127.0.0.1:9', turso_token: TOKEN });
  ok(postDead.status === 400, 'C: base inalcanzable → 400 y el servidor sigue en local');

  const postC = await api(base(P.c), 'POST', '/api/db/config', tokC, { turso_url: urlC, turso_token: TOKEN });
  ok(postC.status === 200 && postC.json.configured === true, 'C: el dueño configura Turso desde la app');
  const csC3 = await api(base(P.c), 'GET', '/api/db/config-status', tokC);
  ok(csC3.json.configured === true && csC3.json.can_setup === false,
    'C: tras configurar, configured=true (y la sesión local copiada sigue valiendo)');
  const postCagain = await api(base(P.c), 'POST', '/api/db/config', tokC, { turso_url: urlC, turso_token: TOKEN });
  ok(postCagain.status === 409, 'C: configurar dos veces → 409');

  // Los datos locales se copiaron: el dueño juega ya contra Turso sin reentrar.
  const actC = await api(base(P.c), 'POST', '/api/activities', tokC, runActivity('2026-12-10T10:00:00Z', 330));
  ok(actC.status === 201 && actC.json.results?.[0]?.result === 'pass_recorded',
    'C: tras el cambio en caliente, las actividades ya se guardan en Turso');
  const rankC = await api(base(P.c), 'GET', '/api/territories?league=run', tokC2);
  ok(rankC.status === 200, 'C: el segundo usuario (copiado) también sigue dentro tras el cambio');
} finally {
  for (const h of hijos) h.kill();
  for (const m of mocks) { m.server.close(); try { m.db.close(); } catch { /* nada */ } }
  for (const f of ['/tmp/app-a1.db', '/tmp/app-a2.db', '/tmp/app-b1.db', '/tmp/app-b2.db', '/tmp/app-c1.db',
    '/tmp/turso-mock-a.db', '/tmp/turso-mock-b.db', '/tmp/turso-mock-c.db']) {
    for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(f + suf); } catch { /* nada */ } }
  }
}
console.log(fallos === 0 ? '\nTODO CORRECTO' : `\n${fallos} FALLO(S)`);
process.exit(fallos === 0 ? 0 : 1);
