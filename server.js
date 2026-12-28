'use strict';
/**
 * ArabaConquista — servidor piloto mínimo (cero dependencias).
 *
 * Stack: Node.js >= 22, solo módulos nativos:
 *   - node:http          servidor HTTP
 *   - node:crypto        scrypt (hash de contraseñas) + tokens aleatorios
 *   - node:sqlite        persistencia SQLite local (DatabaseSync)
 *   - fetch nativo       cliente HTTP de Turso (libSQL) y de Strava
 *
 * Contrato API: ver README.md. No cambiar las rutas ni los campos sin
 * actualizar la app Android, que se construye contra este contrato.
 *
 * Persistencia: por defecto, SQLite local (fichero en DB_PATH). En Render
 * gratis ese fichero se pierde en cada redespliegue, así que el servidor
 * puede usar una base externa duradera **Turso (libSQL)** por su API HTTP:
 * si hay credenciales (variables de entorno TURSO_URL / TURSO_TOKEN o las
 * que el dueño guardó una sola vez desde la propia app), TODAS las tablas
 * viven en Turso y la SQLite local queda aparcada. Sin credenciales, todo
 * funciona igual que antes con la base local. Ver DESPLIEGUE.md.
 *
 * Strava (opcional): las credenciales salen de las variables de entorno
 * STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET / STRAVA_VERIFY_TOKEN o, si no
 * hay, de las que el dueño guardó una sola vez desde la propia app (tabla
 * app_config). Sin credenciales, todo lo de Strava queda desactivado y el
 * resto del servidor funciona igual. Ver README.md y DESPLIEGUE.md.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'arabaconquista.db');
require('node:fs').mkdirSync(path.dirname(DB_PATH), { recursive: true });

// --------------------------------------------------------------------- Strava
// Credenciales de la app de Strava de Endika (strava.com/settings/api).
// Configuración efectiva: primero las variables de entorno STRAVA_CLIENT_ID
// / STRAVA_CLIENT_SECRET / STRAVA_VERIFY_TOKEN; si faltan, los valores que
// el dueño guardó desde la propia app (tabla app_config, más abajo).
// STRAVA_REDIRECT_URI aquí es la URL pública base del
// servidor (sin barra final); de ella cuelgan /api/strava/callback y
// /webhooks/strava. STRAVA_API_BASE solo se toca en pruebas (mock local).
const ENV_STRAVA = {
  client_id: process.env.STRAVA_CLIENT_ID || '',
  client_secret: process.env.STRAVA_CLIENT_SECRET || '',
  verify_token: process.env.STRAVA_VERIFY_TOKEN || '',
};
const STRAVA_API_BASE = (process.env.STRAVA_API_BASE || 'https://www.strava.com').replace(/\/+$/, '');
const PUBLIC_BASE = (process.env.STRAVA_REDIRECT_URI || 'https://arabaconquista.onrender.com').replace(/\/+$/, '');

// ---------------------------------------------------------------------- Turso
// Credenciales de la base duradera (turso.tech). Configuración efectiva:
// primero TURSO_URL / TURSO_TOKEN del entorno; si faltan, los valores que
// el dueño guardó desde la propia app (app_config: turso_url/turso_token).
const ENV_TURSO = {
  url: process.env.TURSO_URL || '',
  token: process.env.TURSO_TOKEN || '',
};

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 30 * DAY_MS;
const SHIELD_MS = 7 * DAY_MS;
const MIN_METERS_INSIDE = 150;
const PASSES_TO_CONQUER = 3;
const BEATS_TO_STEAL = 2;

// Velocidades plausibles por liga (km/h). avg sostenido y max puntual.
const LEAGUES = {
  run:  { maxAvgKmh: 30, maxPeakKmh: 45, minPaceSecKm: 120 },
  bike: { maxAvgKmh: 90, maxPeakKmh: 120, minPaceSecKm: 40 },
};

// ---------------------------------------------------------------- territorios
const TERRITORIES = [
  { id: 'antezana',    name: 'Antezana de Foronda',   lat: 42.8986, lon: -2.7247, radius_m: 900 },
  { id: 'arrazua',     name: 'Arrazua-Ubarrundia',    lat: 42.9189, lon: -2.6069, radius_m: 1500 },
  { id: 'elburgo',     name: 'Elburgo/Burgelu',       lat: 42.8497, lon: -2.5403, radius_m: 1400 },
  { id: 'alegria',     name: 'Alegría-Dulantzi',      lat: 42.8419, lon: -2.5131, radius_m: 1200 },
  { id: 'iruraiz',     name: 'Iruraiz-Gauna',         lat: 42.8231, lon: -2.4969, radius_m: 1600 },
  { id: 'salvatierra', name: 'Salvatierra/Agurain',   lat: 42.8500, lon: -2.3889, radius_m: 1300 },
  { id: 'vitoria',     name: 'Vitoria-Gasteiz centro', lat: 42.8467, lon: -2.6716, radius_m: 2500 },
  { id: 'nanclares',   name: 'Nanclares de la Oca',   lat: 42.8169, lon: -2.7281, radius_m: 1100 },
  { id: 'mendoza',     name: 'Mendoza',               lat: 42.8628, lon: -2.7753, radius_m: 900 },
  { id: 'armentia',    name: 'Armentia',              lat: 42.8328, lon: -2.6989, radius_m: 800 },
];
const TERRITORY_BY_ID = new Map(TERRITORIES.map(t => [t.id, t]));

// ------------------------------------------------------------- capa de datos
// Interfaz mínima común a los dos backends (todo asíncrono):
//   get(sql, params)  -> fila (objeto) o undefined
//   all(sql, params)  -> array de filas
//   run(sql, params)  -> { changes, lastInsertRowid }
//   exec(sql)         -> una sentencia sin resultado (DDL)
//   execMany([sql..]) -> varias sentencias DDL
//   batch([{sql, params}..]) -> varios run en una tanda
// El motor y las rutas solo conocen qGet/qAll/qRun, que delegan en el
// backend activo (`store.backend`): SQLite local o Turso.
const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    handle TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ownership (
    league TEXT NOT NULL,
    territory_id TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    reference_pace_sec_km REAL NOT NULL,
    shield_until INTEGER,
    conquered_at INTEGER NOT NULL,
    PRIMARY KEY (league, territory_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ownership_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    league TEXT NOT NULL,
    territory_id TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    from_ts INTEGER NOT NULL,
    to_ts INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS activities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    league TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    duration_sec REAL NOT NULL,
    distance_m REAL NOT NULL,
    avg_speed_kmh REAL NOT NULL,
    max_speed_kmh REAL NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS passes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    activity_id INTEGER NOT NULL REFERENCES activities(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    league TEXT NOT NULL,
    territory_id TEXT NOT NULL,
    meters_inside REAL NOT NULL,
    pace_sec_km REAL NOT NULL,
    ts INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_passes_lookup
    ON passes (league, territory_id, user_id, ts)`,
  `CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS strava_connections (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    athlete_id INTEGER NOT NULL,
    athlete_name TEXT,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS strava_activities (
    strava_id INTEGER PRIMARY KEY,
    activity_id INTEGER REFERENCES activities(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
];

function makeLocalBackend(db) {
  const backend = {
    kind: 'local',
    async get(sql, params = []) { return db.prepare(sql).get(...params); },
    async all(sql, params = []) { return db.prepare(sql).all(...params); },
    async run(sql, params = []) {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
    async exec(sql) { db.exec(sql); },
    async execMany(statements) { if (statements.length) db.exec(statements.join(';\n')); },
    async batch(items) {
      const out = [];
      for (const it of items) out.push(await backend.run(it.sql, it.params || []));
      return out;
    },
  };
  return backend;
}

// Cliente mínimo de la API HTTP de Turso (libSQL), endpoint /v2/pipeline.
function tursoHttpBase(raw) {
  return String(raw || '').trim()
    .replace(/^libsql:\/\//i, 'https://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/\/+$/, '');
}
function tursoEncode(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
  if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  }
  return { type: 'text', value: String(v) };
}
function tursoDecode(v) {
  if (!v || v.type === 'null' || v.value === undefined) return null;
  if (v.type === 'integer' || v.type === 'float') return Number(v.value);
  return v.value; // text (y blob en base64, que no usamos)
}
function makeTursoBackend(rawUrl, token) {
  const base = tursoHttpBase(rawUrl);
  async function pipeline(requests) {
    const res = await fetch(`${base}/v2/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [...requests, { type: 'close' }] }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`turso_http_${res.status}`);
    const data = await res.json();
    const out = [];
    for (const r of data.results || []) {
      if (r.type === 'error') {
        throw new Error(`turso: ${r.error && r.error.message ? r.error.message : 'error desconocido'}`);
      }
      out.push(r.response);
    }
    return out;
  }
  async function execute(sql, params = []) {
    const [resp] = await pipeline([{ type: 'execute', stmt: { sql, args: params.map(tursoEncode) } }]);
    return resp.result;
  }
  const toRow = (cols, row) => {
    const o = {};
    cols.forEach((c, i) => { o[c.name] = tursoDecode(row[i]); });
    return o;
  };
  const runResult = r => ({
    changes: r.affected_row_count || 0,
    lastInsertRowid: r.last_insert_rowid != null ? Number(r.last_insert_rowid) : 0,
  });
  const backend = {
    kind: 'turso',
    async get(sql, params = []) {
      const r = await execute(sql, params);
      return r.rows.length ? toRow(r.cols, r.rows[0]) : undefined;
    },
    async all(sql, params = []) {
      const r = await execute(sql, params);
      return r.rows.map(row => toRow(r.cols, row));
    },
    async run(sql, params = []) { return runResult(await execute(sql, params)); },
    async exec(sql) { await execute(sql, []); },
    async execMany(statements) {
      if (!statements.length) return;
      await pipeline(statements.map(sql => ({ type: 'execute', stmt: { sql, args: [] } })));
    },
    async batch(items) {
      if (!items.length) return [];
      const resps = await pipeline(items.map(it => ({
        type: 'execute', stmt: { sql: it.sql, args: (it.params || []).map(tursoEncode) },
      })));
      return resps.slice(0, items.length).map(r => runResult(r.result));
    },
  };
  return backend;
}

const store = { backend: null };
const qGet = (sql, params = []) => store.backend.get(sql, params);
const qAll = (sql, params = []) => store.backend.all(sql, params);
const qRun = (sql, params = []) => store.backend.run(sql, params);

async function initSchema(backend) {
  await backend.execMany(SCHEMA_STATEMENTS);
}
// Migraciones suaves para BDs creadas antes de Strava: origen de la
// actividad. Se detectan mirando el CREATE TABLE guardado en
// sqlite_master, que existe igual en SQLite local y en libSQL.
async function migrateColumns(backend) {
  const row = await backend.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activities'", []);
  const sql = row && row.sql ? String(row.sql) : '';
  if (!sql.includes('source')) {
    try { await backend.exec("ALTER TABLE activities ADD COLUMN source TEXT NOT NULL DEFAULT 'app'"); }
    catch (e) { if (!/duplicate/i.test(e.message)) throw e; }
  }
  if (!sql.includes('external_id')) {
    try { await backend.exec('ALTER TABLE activities ADD COLUMN external_id TEXT'); }
    catch (e) { if (!/duplicate/i.test(e.message)) throw e; }
  }
}

// Copia las filas de todas las tablas del backend origen al destino,
// solo en las tablas que en el destino estén vacías (no pisa datos).
// Sirve al pasar de la SQLite local a Turso sin perder lo ya jugado.
const COPY_TABLES = ['users', 'sessions', 'app_config', 'ownership', 'ownership_history',
  'activities', 'passes', 'strava_connections', 'strava_activities'];
async function copyAllTables(from, to) {
  for (const t of COPY_TABLES) {
    try {
      const target = await to.get(`SELECT COUNT(*) AS n FROM ${t}`, []);
      if (target && Number(target.n) > 0) continue;
      const rows = await from.all(`SELECT * FROM ${t}`, []);
      if (!rows.length) continue;
      const cols = Object.keys(rows[0]);
      const sql = `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      await to.batch(rows.map(r => ({ sql, params: cols.map(c => r[c]) })));
      console.log(`Base de datos: copiadas ${rows.length} filas de ${t} a la base duradera`);
    } catch (e) {
      console.log(`Base de datos: no se pudo copiar la tabla ${t}: ${e.message}`);
    }
  }
}

// ------------------------------------------------- configuración de la app
// app_config guarda ajustes que se configuran una sola vez desde la app
// (las credenciales de Strava y las de Turso). Así Endika no tiene que
// tocar la consola de Render: pega los códigos en la app y quedan aquí
// guardados. Los valores se cachean en memoria porque stravaConfig() y
// compañía se leen en caliente en sitios síncronos; la caché se carga al
// arrancar y en cada cambio de backend, y setDbConfig escribe a la vez
// en la base activa y en la caché.
const configCache = new Map();
async function loadConfigCache() {
  configCache.clear();
  const rows = await qAll('SELECT key, value FROM app_config', []);
  for (const r of rows) configCache.set(r.key, r.value);
}
function dbConfig(key) {
  return configCache.get(key) || '';
}
async function setDbConfig(key, value) {
  configCache.set(key, value);
  await qRun(`INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, Date.now()]);
}
// Configuración efectiva de Strava: variables de entorno primero; si no
// hay, lo guardado en app_config. Se lee en cada uso, así un cambio en
// caliente (configurar desde la app) vale sin reiniciar el servidor.
function stravaConfig() {
  return {
    client_id: ENV_STRAVA.client_id || dbConfig('strava_client_id'),
    client_secret: ENV_STRAVA.client_secret || dbConfig('strava_client_secret'),
    verify_token: ENV_STRAVA.verify_token || dbConfig('strava_verify_token'),
  };
}
function stravaEnabled() {
  const c = stravaConfig();
  return !!(c.client_id && c.client_secret && c.verify_token);
}
function stravaSavedInDb() {
  return !!(dbConfig('strava_client_id') && dbConfig('strava_client_secret') && dbConfig('strava_verify_token'));
}
function sessionSecret() {
  return process.env.SESSION_SECRET || stravaConfig().client_secret || 'arabaconquista-piloto-secreto-local';
}
async function firstUserId() {
  const row = await qGet('SELECT MIN(id) AS id FROM users', []);
  return row ? row.id : null;
}
async function userCount() {
  const row = await qGet('SELECT COUNT(*) AS n FROM users', []);
  return row ? Number(row.n) : 0;
}
// ¿Puede este usuario hacer la configuración inicial de Strava? Solo el
// primer usuario registrado (el dueño, Endika), solo si Strava aún no
// está activo y aún no hay configuración guardada en app_config.
async function stravaCanSetup(userId) {
  return !stravaEnabled() && !stravaSavedInDb() && (await firstUserId()) === userId;
}

// ---------------------------------------------------------------------- Turso
function tursoCreds() {
  return {
    url: ENV_TURSO.url || dbConfig('turso_url'),
    token: ENV_TURSO.token || dbConfig('turso_token'),
  };
}
function tursoActive() {
  return !!store.backend && store.backend.kind === 'turso';
}
// ¿Puede este usuario configurar la base duradera? Solo el primer
// usuario registrado (el dueño) y solo si aún no está activa.
async function dbCanSetup(userId) {
  return !tursoActive() && (await firstUserId()) === userId;
}
function validateTursoCreds(url, token) {
  if (!url || !/^(libsql|https?|wss):\/\//i.test(url)) {
    return 'la dirección de la base de datos no parece válida: tiene que empezar por libsql:// o https://';
  }
  try { new URL(tursoHttpBase(url)); } catch {
    return 'la dirección de la base de datos no parece válida: revísala entera';
  }
  if (!token || token.length < 10) {
    return 'el token de la base de datos es demasiado corto: revisa que lo has copiado entero';
  }
  return null;
}
// Conecta con Turso, crea el esquema si falta, copia los datos locales
// que aún no estén allí y deja Turso como backend activo, en caliente.
// Las credenciales quedan guardadas en la propia base duradera
// (app_config) para que la configuración sea coherente tras el cambio.
async function activateTurso(url, token) {
  const backend = makeTursoBackend(url, token);
  await backend.get('SELECT 1 AS uno', []); // prueba de conexión y token
  await initSchema(backend);
  await migrateColumns(backend);
  if (store.backend && store.backend.kind === 'local') {
    await copyAllTables(store.backend, backend);
  }
  store.backend = backend;
  await setDbConfig('turso_url', url);
  await setDbConfig('turso_token', token);
  await loadConfigCache();
  console.log('Base de datos: usando Turso (duradera); la SQLite local queda aparcada');
  return backend;
}

// ------------------------------------------------------------------ utilidades
const iso = ts => (ts == null ? null : new Date(ts).toISOString());
const median = arr => {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}
function verifyPassword(password, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(expected, actual);
}
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await qRun('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)',
    [token, userId, Date.now()]);
  return token;
}

// Consultas de pasadas dentro de la ventana rodante de 30 días que termina en `atTs`.
async function passesInWindow(userId, league, territoryId, atTs) {
  return qAll(`
    SELECT pace_sec_km, ts FROM passes
    WHERE user_id = ? AND league = ? AND territory_id = ? AND ts > ? AND ts <= ?
    ORDER BY ts DESC, id DESC
  `, [userId, league, territoryId, atTs - WINDOW_MS, atTs]);
}
async function lastPaces(userId, league, territoryId, atTs, n = 3) {
  return (await passesInWindow(userId, league, territoryId, atTs)).slice(0, n).map(r => r.pace_sec_km);
}
function countBeats(paces, referencePace) {
  return paces.filter(p => p < referencePace).length;
}
// Nº de atacantes distintos (no dueños) con pasadas en ventana: asedios abiertos.
async function openSiegeAttackers(league, territoryId, ownerId, atTs) {
  const rows = await qAll(`
    SELECT DISTINCT user_id FROM passes
    WHERE league = ? AND territory_id = ? AND ts > ? AND ts <= ? AND user_id <> ?
  `, [league, territoryId, atTs - WINDOW_MS, atTs, ownerId]);
  return rows.length;
}

async function getOwnership(league, territoryId) {
  return (await qGet('SELECT * FROM ownership WHERE league = ? AND territory_id = ?',
    [league, territoryId])) || null;
}

async function conquer(league, territoryId, userId, referencePace, atTs) {
  const prev = await getOwnership(league, territoryId);
  if (prev) {
    await qRun(`UPDATE ownership_history SET to_ts = ?
                WHERE league = ? AND territory_id = ? AND owner_id = ? AND to_ts IS NULL`,
      [atTs, league, territoryId, prev.owner_id]);
    await qRun('DELETE FROM ownership WHERE league = ? AND territory_id = ?',
      [league, territoryId]);
  }
  await qRun(`INSERT INTO ownership
              (league, territory_id, owner_id, reference_pace_sec_km, shield_until, conquered_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
    [league, territoryId, userId, referencePace, atTs + SHIELD_MS, atTs]);
  await qRun(`INSERT INTO ownership_history (league, territory_id, owner_id, from_ts, to_ts)
              VALUES (?, ?, ?, ?, NULL)`,
    [league, territoryId, userId, atTs]);
}

// ---------------------------------------------------------------------- motor
async function processPass(user, activity, pass) {
  const base = { territory_id: pass.territory_id };
  const territory = TERRITORY_BY_ID.get(pass.territory_id);
  if (!territory) return { ...base, result: 'rejected', reason: 'territorio_desconocido' };
  if (!Number.isFinite(pass.meters_inside) || pass.meters_inside < MIN_METERS_INSIDE) {
    return { ...base, result: 'rejected', reason: `pasada_invalida: menos de ${MIN_METERS_INSIDE} m dentro del territorio` };
  }
  const limits = LEAGUES[activity.league];
  if (!Number.isFinite(pass.pace_sec_km) || pass.pace_sec_km < limits.minPaceSecKm || pass.pace_sec_km > 3600) {
    return { ...base, result: 'rejected', reason: 'ritmo_no_plausible_para_la_liga' };
  }

  const atTs = activity.started_at;
  await qRun(`INSERT INTO passes (activity_id, user_id, league, territory_id, meters_inside, pace_sec_km, ts)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [activity.id, user.id, activity.league, pass.territory_id, pass.meters_inside, pass.pace_sec_km, atTs]);

  return applyPassLogic(user.id, activity.league, pass.territory_id, atTs);
}

// Aplica las reglas de conquista con las pasadas YA guardadas en la BD (la
// pasada que dispara la evaluación debe estar insertada). Lo usa el motor en
// directo y también la reevaluación al borrar una actividad de Strava.
async function applyPassLogic(userId, league, territoryId, atTs) {
  const base = { territory_id: territoryId };
  const own = await getOwnership(league, territoryId);
  const myWindow = await passesInWindow(userId, league, territoryId, atTs);
  const myLast3 = myWindow.slice(0, 3).map(r => r.pace_sec_km);

  // Territorio neutral: 3 pasadas en 30 días conquistan.
  if (!own) {
    if (myWindow.length >= PASSES_TO_CONQUER) {
      const reference = median(myLast3);
      await conquer(league, territoryId, userId, reference, atTs);
      return { ...base, result: 'conquered', reference_pace_sec_km: reference, shield_until: iso(atTs + SHIELD_MS), passes: myWindow.length };
    }
    return { ...base, result: 'pass_recorded', passes: myWindow.length, passes_needed: PASSES_TO_CONQUER };
  }

  // Territorio propio: defensa, refresca la referencia a la baja.
  if (own.owner_id === userId) {
    if (myWindow.length >= 3) {
      const refreshed = Math.min(own.reference_pace_sec_km, median(myLast3));
      if (refreshed !== own.reference_pace_sec_km) {
        await qRun('UPDATE ownership SET reference_pace_sec_km = ? WHERE league = ? AND territory_id = ?',
          [refreshed, league, territoryId]);
      }
      return { ...base, result: 'defended', reference_pace_sec_km: refreshed };
    }
    return { ...base, result: 'defended', reference_pace_sec_km: own.reference_pace_sec_km };
  }

  // Territorio de otro: asedio.
  const beats = countBeats(myLast3, own.reference_pace_sec_km);
  const siege = { passes: myWindow.length, beats };
  if (own.shield_until && own.shield_until > atTs) {
    // Las pasadas cuentan para el asedio, pero el robo no se ejecuta en escudo.
    return { ...base, result: 'shielded', ...siege, shield_until: iso(own.shield_until) };
  }
  if (myWindow.length >= PASSES_TO_CONQUER && beats >= BEATS_TO_STEAL) {
    const reference = median(myLast3);
    await conquer(league, territoryId, userId, reference, atTs);
    return { ...base, result: 'stolen', ...siege, reference_pace_sec_km: reference, shield_until: iso(atTs + SHIELD_MS) };
  }
  return { ...base, result: 'siege_progress', ...siege };
}

// Reevaluación simple tras borrar pasadas: se limpia la propiedad del
// territorio y se «repiten» en orden cronológico las pasadas que quedan,
// con las mismas reglas. Así el mapa refleja lo que habría pasado sin la
// actividad borrada, sin casos especiales.
async function rebuildTerritory(league, territoryId) {
  await qRun('DELETE FROM ownership WHERE league = ? AND territory_id = ?', [league, territoryId]);
  await qRun('DELETE FROM ownership_history WHERE league = ? AND territory_id = ?', [league, territoryId]);
  const rows = await qAll(`
    SELECT user_id, ts FROM passes WHERE league = ? AND territory_id = ? ORDER BY ts ASC, id ASC
  `, [league, territoryId]);
  for (const row of rows) await applyPassLogic(row.user_id, league, territoryId, row.ts);
}

// ------------------------------------------------------------------ validación
function validateActivity(body) {
  const league = body.league;
  if (!LEAGUES[league]) return 'liga_invalida: usa run o bike';
  const started = Date.parse(body.started_at);
  if (!Number.isFinite(started)) return 'started_at_invalido: se espera fecha ISO';
  const { duration_sec, distance_m, avg_speed_kmh, max_speed_kmh } = body;
  for (const [k, v] of Object.entries({ duration_sec, distance_m, avg_speed_kmh, max_speed_kmh })) {
    if (!Number.isFinite(v) || v <= 0) return `${k}_invalido`;
  }
  if (!Array.isArray(body.passes)) return 'passes_invalido: se espera un array';
  const computedAvg = (distance_m / duration_sec) * 3.6;
  if (Math.abs(computedAvg - avg_speed_kmh) > Math.max(2, computedAvg * 0.25)) {
    return `velocidad_media_incoherente: distancia/duración dan ${computedAvg.toFixed(1)} km/h y se declara ${avg_speed_kmh} km/h`;
  }
  if (max_speed_kmh < avg_speed_kmh) return 'velocidad_maxima_menor_que_la_media';
  const limits = LEAGUES[league];
  if (avg_speed_kmh > limits.maxAvgKmh) return `velocidad_media_no_plausible_para_${league}: máx ${limits.maxAvgKmh} km/h`;
  if (max_speed_kmh > limits.maxPeakKmh) return `velocidad_maxima_no_plausible_para_${league}: máx ${limits.maxPeakKmh} km/h`;
  return null;
}

// --------------------------------------------------------------------- Strava
// `state` del OAuth: identifica al usuario de la app, firmado con HMAC para
// que nadie pueda conectar su Strava a la cuenta de otro. Caduca a los 15 min.
function signState(userId) {
  const payload = Buffer.from(JSON.stringify({ u: userId, t: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyState(state) {
  const parts = String(state || '').split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', sessionSecret()).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!data.u || Date.now() - data.t > 15 * 60 * 1000) return null;
    return data.u;
  } catch { return null; }
}

// Llamadas a la API de Strava. STRAVA_API_BASE permite apuntar a un mock en
// las pruebas locales (strava-test.mjs); en producción es www.strava.com.
const StravaApi = {
  async tokenRequest(params) {
    const res = await fetch(`${STRAVA_API_BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    if (!res.ok) throw new Error(`strava_token_http_${res.status}`);
    return res.json();
  },
  async fetchActivity(accessToken, stravaId) {
    const res = await fetch(`${STRAVA_API_BASE}/api/v3/activities/${stravaId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error(`strava_actividad_http_${res.status}`);
    return res.json();
  },
  async deauthorize(accessToken) {
    const res = await fetch(`${STRAVA_API_BASE}/oauth/deauthorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: accessToken }).toString(),
    });
    if (!res.ok) throw new Error(`strava_deauthorize_http_${res.status}`);
    return res.json().catch(() => ({}));
  },
  async listSubscriptions() {
    const cfg = stravaConfig();
    const q = new URLSearchParams({ client_id: cfg.client_id, client_secret: cfg.client_secret });
    const res = await fetch(`${STRAVA_API_BASE}/api/v3/push_subscriptions?${q}`);
    if (!res.ok) throw new Error(`strava_subs_http_${res.status}`);
    return res.json();
  },
  async createSubscription(callbackUrl) {
    const cfg = stravaConfig();
    const res = await fetch(`${STRAVA_API_BASE}/api/v3/push_subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.client_id, client_secret: cfg.client_secret,
        callback_url: callbackUrl, verify_token: cfg.verify_token,
      }).toString(),
    });
    if (!res.ok) throw new Error(`strava_subs_crear_http_${res.status}`);
    return res.json();
  },
};

async function getStravaConnection(userId) {
  return (await qGet('SELECT * FROM strava_connections WHERE user_id = ?', [userId])) || null;
}
async function saveStravaConnection(userId, tok) {
  const athlete = tok.athlete || {};
  const name = [athlete.firstname, athlete.lastname].filter(Boolean).join(' ') || null;
  const now = Date.now();
  await qRun(`
    INSERT INTO strava_connections (user_id, athlete_id, athlete_name, access_token, refresh_token, expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET athlete_id = excluded.athlete_id, athlete_name = excluded.athlete_name,
      access_token = excluded.access_token, refresh_token = excluded.refresh_token,
      expires_at = excluded.expires_at, updated_at = excluded.updated_at
  `, [userId, athlete.id, name, tok.access_token, tok.refresh_token, tok.expires_at, now, now]);
}
// Devuelve un access_token válido, refrescándolo si caduca en < 2 minutos.
async function validStravaToken(conn) {
  if (conn.expires_at * 1000 > Date.now() + 120_000) return conn.access_token;
  const cfg = stravaConfig();
  const tok = await StravaApi.tokenRequest({
    client_id: cfg.client_id, client_secret: cfg.client_secret,
    grant_type: 'refresh_token', refresh_token: conn.refresh_token,
  });
  await qRun(`UPDATE strava_connections
              SET access_token = ?, refresh_token = ?, expires_at = ?, updated_at = ?
              WHERE user_id = ?`,
    [tok.access_token, tok.refresh_token, tok.expires_at, Date.now(), conn.user_id]);
  return tok.access_token;
}

// ------------------------------------------------------- geometría de la ruta
function haversineM(la1, lo1, la2, lo2) {
  const R = 6371000, dLa = (la2 - la1) * Math.PI / 180, dLo = (lo2 - lo1) * Math.PI / 180;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * Math.PI / 180) * Math.cos(la2 * Math.PI / 180) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// Decodifica el formato polyline de Google/Strava a [[lat, lon], ...].
function decodePolyline(str) {
  const points = []; let index = 0, lat = 0, lon = 0;
  while (index < str.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, byte;
      do {
        byte = str.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (which === 0) lat += delta; else lon += delta;
    }
    points.push([lat / 1e5, lon / 1e5]);
  }
  return points;
}
// Metros del recorrido dentro del círculo del territorio: cada segmento se
// parte en trozos de ≤ 20 m y suman los cuyo centro cae dentro del radio.
function metersInsideTerritory(points, terr) {
  let inside = 0;
  for (let i = 1; i < points.length; i++) {
    const [la1, lo1] = points[i - 1]; const [la2, lo2] = points[i];
    const segLen = haversineM(la1, lo1, la2, lo2);
    if (!(segLen > 0)) continue;
    const steps = Math.max(1, Math.ceil(segLen / 20));
    for (let s = 0; s < steps; s++) {
      const f = (s + 0.5) / steps;
      if (haversineM(la1 + (la2 - la1) * f, lo1 + (lo2 - lo1) * f, terr.lat, terr.lon) <= terr.radius_m) {
        inside += segLen / steps;
      }
    }
  }
  return inside;
}

function leagueFromStrava(act) {
  const t = act.sport_type || act.type || '';
  if (['Run', 'TrailRun', 'VirtualRun'].includes(t)) return 'run';
  if (['Ride', 'VirtualRide', 'GravelRide', 'MountainBikeRide', 'EBikeRide'].includes(t)) return 'bike';
  return null;
}

// Importa (o reimporta, si es un update) una actividad de Strava y la pasa
// por el mismo motor de conquista que las actividades de la app. El ritmo
// dentro de cada territorio es el ritmo medio en movimiento de la actividad
// (proporcional: tiempo dentro = moving_time × metros dentro / distancia).
async function importStravaActivity(conn, stravaId) {
  const accessToken = await validStravaToken(conn);
  const act = await StravaApi.fetchActivity(accessToken, stravaId);
  const league = leagueFromStrava(act);
  if (!league) { console.log(`Strava: actividad ${stravaId} ignorada (deporte sin liga: ${act.sport_type || act.type})`); return; }
  const encoded = act.map && (act.map.polyline || act.map.summary_polyline);
  if (!encoded) { console.log(`Strava: actividad ${stravaId} ignorada (sin ruta)`); return; }
  const distance = Number(act.distance) || 0;
  const moving = Number(act.moving_time) || 0;
  if (!(distance > 0) || !(moving > 0)) { console.log(`Strava: actividad ${stravaId} ignorada (sin distancia/tiempo)`); return; }
  const avgKmh = distance / moving * 3.6;
  if (avgKmh > LEAGUES[league].maxAvgKmh) { console.log(`Strava: actividad ${stravaId} ignorada (media no plausible: ${avgKmh.toFixed(1)} km/h)`); return; }
  const maxKmh = act.max_speed ? Number(act.max_speed) * 3.6 : avgKmh;

  // Update de algo ya importado: se retira la versión anterior y se reimporta.
  const prev = await qGet('SELECT * FROM strava_activities WHERE strava_id = ?', [stravaId]);
  if (prev && !prev.deleted) await removeStravaActivity(stravaId);

  const startedAt = Date.parse(act.start_date) || Date.now();
  const info = await qRun(`INSERT INTO activities
    (user_id, league, started_at, duration_sec, distance_m, avg_speed_kmh, max_speed_kmh, created_at, source, external_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'strava', ?)`,
    [conn.user_id, league, startedAt, moving, distance, avgKmh, maxKmh, Date.now(), `strava:${stravaId}`]);
  const activity = { id: Number(info.lastInsertRowid), league, started_at: startedAt };
  const points = decodePolyline(encoded);
  const pace = moving / distance * 1000; // s/km medio en movimiento
  const user = { id: conn.user_id };
  for (const terr of TERRITORIES) {
    const inside = metersInsideTerritory(points, terr);
    if (inside >= MIN_METERS_INSIDE) {
      await processPass(user, activity, { territory_id: terr.id, meters_inside: Math.round(inside), pace_sec_km: pace });
    }
  }
  await qRun(`INSERT INTO strava_activities (strava_id, activity_id, user_id, deleted, updated_at)
              VALUES (?, ?, ?, 0, ?)
              ON CONFLICT(strava_id) DO UPDATE SET activity_id = excluded.activity_id,
                user_id = excluded.user_id, deleted = 0, updated_at = excluded.updated_at`,
    [stravaId, activity.id, conn.user_id, Date.now()]);
  console.log(`Strava: actividad ${stravaId} importada para el usuario ${conn.user_id} (${league})`);
}

// Retira una actividad importada: borra sus pasadas y la actividad, marca el
// enlace como borrado y reevalúa los territorios tocados (ver rebuildTerritory).
async function removeStravaActivity(stravaId) {
  const link = await qGet('SELECT * FROM strava_activities WHERE strava_id = ?', [stravaId]);
  if (!link || link.deleted || !link.activity_id) return;
  const affected = await qAll('SELECT DISTINCT league, territory_id FROM passes WHERE activity_id = ?', [link.activity_id]);
  // Primero se suelta el enlace (strava_activities.activity_id referencia a
  // activities), luego se borran pasadas y actividad, y al final se reevalúa.
  await qRun('UPDATE strava_activities SET deleted = 1, activity_id = NULL, updated_at = ? WHERE strava_id = ?',
    [Date.now(), stravaId]);
  await qRun('DELETE FROM passes WHERE activity_id = ?', [link.activity_id]);
  await qRun('DELETE FROM activities WHERE id = ?', [link.activity_id]);
  for (const a of affected) await rebuildTerritory(a.league, a.territory_id);
  console.log(`Strava: actividad ${stravaId} retirada y territorios reevaluados`);
}

async function processStravaEvent(ev) {
  if (!ev || ev.object_type !== 'activity') return;
  const conn = await qGet('SELECT * FROM strava_connections WHERE athlete_id = ?', [ev.owner_id]);
  if (!conn) return; // atleta sin conexión en la app: se ignora
  if (ev.aspect_type === 'delete') { await removeStravaActivity(ev.object_id); return; }
  if (ev.aspect_type === 'create' || ev.aspect_type === 'update') {
    await importStravaActivity(conn, ev.object_id);
  }
}

// Al arrancar: deja creada la suscripción de webhook de esta app de Strava
// apuntando a nuestro /webhooks/strava, si no existe ya. Strava solo permite
// UNA suscripción por app: si hay una con otra URL, se avisa y no se toca.
async function ensureStravaSubscription() {
  if (!stravaEnabled()) { console.log('Strava: desactivado (faltan credenciales: ni variables de entorno ni configuración guardada desde la app)'); return; }
  const callback = `${PUBLIC_BASE}/webhooks/strava`;
  try {
    const subs = await StravaApi.listSubscriptions();
    if (Array.isArray(subs) && subs.some(s => s.callback_url === callback)) {
      console.log(`Strava: suscripción de webhook ya existente para ${callback}`);
      return;
    }
    if (Array.isArray(subs) && subs.length > 0) {
      console.log(`Strava: ya hay una suscripción con otro callback (${subs[0].callback_url}); no se crea otra.`);
      return;
    }
    const created = await StravaApi.createSubscription(callback);
    console.log(`Strava: suscripción de webhook creada (id ${created.id}) para ${callback}`);
  } catch (e) {
    console.log(`Strava: no se pudo comprobar/crear la suscripción de webhook: ${e.message}`);
  }
}

// Página simple para el navegador del móvil tras el OAuth de Strava.
function sendHtml(res, status, title, msg) {
  const html = `<!doctype html><html lang="es"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ArabaConquista</title>
<body style="font-family:sans-serif;background:#0B0D10;color:#F3F4F6;text-align:center;padding:48px 24px">
<h1 style="color:#84CC16">${title}</h1><p style="font-size:18px;line-height:1.5">${msg}</p>
<p style="color:#9CA3AF;margin-top:40px">Conectado con Strava · Powered by Strava</p></body></html>`;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

// ----------------------------------------------------------------------- HTTP
function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 1_000_000) { reject(new Error('body_too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('json_invalido')); }
    });
    req.on('error', reject);
  });
}
async function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const row = await qGet(`SELECT u.id, u.handle FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, [m[1]]);
  return row || null;
}
async function handleOf(userId) {
  const r = await qGet('SELECT handle FROM users WHERE id = ?', [userId]);
  return r ? r.handle : null;
}
function requireLeague(url) {
  const league = url.searchParams.get('league');
  return LEAGUES[league] ? league : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
      return res.end();
    }
    if (req.method === 'GET' && p === '/') {
      return sendJson(res, 200, { name: 'ArabaConquista piloto', ok: true });
    }

    // ---- auth (sin token)
    if (req.method === 'POST' && (p === '/api/auth/register' || p === '/api/auth/login')) {
      const body = await readBody(req);
      const handle = typeof body.handle === 'string' ? body.handle.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!/^[A-Za-z0-9_.-]{3,30}$/.test(handle)) {
        return sendJson(res, 400, { error: 'handle_invalido: 3-30 caracteres, sin espacios (letras, números, _ . -)' });
      }
      if (password.length < 6) return sendJson(res, 400, { error: 'password_invalida: mínimo 6 caracteres' });

      if (p === '/api/auth/register') {
        if (await qGet('SELECT id FROM users WHERE handle = ?', [handle])) {
          return sendJson(res, 409, { error: 'handle_en_uso: ese nombre ya existe, elige otro' });
        }
        const info = await qRun('INSERT INTO users (handle, pass_hash, created_at) VALUES (?, ?, ?)',
          [handle, hashPassword(password), Date.now()]);
        return sendJson(res, 201, { token: await newSession(Number(info.lastInsertRowid)), handle });
      }
      const found = await qGet('SELECT * FROM users WHERE handle = ?', [handle]);
      if (!found || !verifyPassword(password, found.pass_hash)) {
        return sendJson(res, 401, { error: 'credenciales_invalidas: handle o contraseña incorrectos' });
      }
      return sendJson(res, 200, { token: await newSession(found.id), handle: found.handle });
    }

    // ---- base de datos duradera: estado público y restauración del dueño
    // Estado sin sesión: la app lo usa al abrir «Jugar con otros» para saber
    // si el servidor está configurado (p. ej. tras un redespliegue de
    // Render que haya borrado la SQLite local, la sesión guardada ya no
    // vale y aun así hay que poder ofrecer la restauración).
    if (req.method === 'GET' && p === '/api/db/status') {
      return sendJson(res, 200, {
        configured: tursoActive(),
        users_exist: (await userCount()) > 0,
        backend: store.backend ? store.backend.kind : 'local',
      });
    }
    // Restauración del dueño SIN sesión: el móvil del dueño guarda las
    // credenciales de Turso (y las de Strava) y las reenvía aquí cuando el
    // servidor ha perdido su base local. Solo se acepta si el servidor
    // está en modo local y NO existe ningún usuario registrado: en cuanto
    // hay cuentas, este endpoint está cerrado.
    if (req.method === 'POST' && p === '/api/db/restore') {
      if (tursoActive()) {
        return sendJson(res, 409, { error: 'db_ya_configurada: la base de datos duradera ya está activa en este servidor' });
      }
      if ((await userCount()) > 0) {
        return sendJson(res, 403, { error: 'restauracion_no_permitida: este servidor ya tiene cuentas registradas' });
      }
      const body = await readBody(req);
      const tUrl = typeof body.turso_url === 'string' ? body.turso_url.trim() : '';
      const tToken = typeof body.turso_token === 'string' ? body.turso_token.trim() : '';
      const vErr = validateTursoCreds(tUrl, tToken);
      if (vErr) return sendJson(res, 400, { error: `config_invalida: ${vErr}` });
      try {
        await activateTurso(tUrl, tToken);
      } catch (e) {
        console.error('Restauración de la base de datos:', e.message);
        return sendJson(res, 400, { error: 'config_invalida: no se pudo conectar con la base de datos: revisa la dirección y el token' });
      }
      console.log('Base de datos: restaurada desde la app del dueño (sin sesión, servidor sin usuarios)');
      // Strava opcional en la misma restauración: solo si la base duradera
      // aún no tiene configuración de Strava guardada (no se pisa).
      const sv = body.strava && typeof body.strava === 'object' ? body.strava : null;
      if (sv && !stravaSavedInDb() && !ENV_STRAVA.client_id) {
        const ci = sv.client_id == null ? '' : String(sv.client_id).trim();
        const cs = typeof sv.client_secret === 'string' ? sv.client_secret.trim() : '';
        const vt = typeof sv.verify_token === 'string' ? sv.verify_token.trim() : '';
        if (/^\d+$/.test(ci) && cs.length >= 8 && vt.length >= 8) {
          await setDbConfig('strava_client_id', ci);
          await setDbConfig('strava_client_secret', cs);
          await setDbConfig('strava_verify_token', vt);
          console.log('Strava: configuración restaurada junto con la base de datos; intentando la suscripción de webhook');
          setImmediate(() => { ensureStravaSubscription().catch(e => console.error('Strava suscripción:', e.message)); });
        }
      }
      return sendJson(res, 200, { ok: true, configured: true, users_exist: (await userCount()) > 0 });
    }

    // ---- Strava: rutas públicas (callback OAuth y webhook)
    if (req.method === 'GET' && p === '/api/strava/callback') {
      if (!stravaEnabled()) return sendHtml(res, 503, 'Strava no disponible', 'Strava aún no está activado en el servidor. Vuelve a la app y avísanos.');
      const code = url.searchParams.get('code');
      const userId = verifyState(url.searchParams.get('state'));
      if (!code || !userId) {
        return sendHtml(res, 400, 'Enlace no válido', 'El enlace de conexión no es válido o ha caducado. Vuelve a la app y pulsa «Conectar con Strava» otra vez.');
      }
      try {
        const cfg = stravaConfig();
        const tok = await StravaApi.tokenRequest({
          client_id: cfg.client_id, client_secret: cfg.client_secret,
          code, grant_type: 'authorization_code',
        });
        if (!tok.access_token || !tok.athlete) throw new Error('respuesta_incompleta');
        await saveStravaConnection(userId, tok);
        return sendHtml(res, 200, 'Strava conectado', 'Tu Strava ya está conectado con ArabaConquista. Ya puedes cerrar esta ventana y volver a la app: tus próximas salidas contarán solas.');
      } catch (e) {
        console.error('Strava callback:', e.message);
        return sendHtml(res, 502, 'Algo ha fallado', 'Strava no ha respondido bien. Vuelve a la app e inténtalo otra vez.');
      }
    }
    if (req.method === 'GET' && p === '/webhooks/strava') {
      // Desafío de verificación de la suscripción de Strava.
      if (stravaEnabled()
        && url.searchParams.get('hub.mode') === 'subscribe'
        && url.searchParams.get('hub.verify_token') === stravaConfig().verify_token) {
        return sendJson(res, 200, { 'hub.challenge': url.searchParams.get('hub.challenge') || '' });
      }
      return sendJson(res, 403, { error: 'verificacion_invalida' });
    }
    if (req.method === 'POST' && p === '/webhooks/strava') {
      // Se responde 200 enseguida y se procesa en segundo plano.
      const ev = await readBody(req).catch(() => null);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      if (stravaEnabled() && ev) setImmediate(() => {
        processStravaEvent(ev).catch(e => console.error('Strava webhook:', e.message));
      });
      return;
    }

    // ---- resto de la API: requiere token
    const user = await authUser(req);
    if (!user) return sendJson(res, 401, { error: 'no_autorizado: falta token Bearer válido' });

    // ---- Strava: rutas con sesión de la app
    if (req.method === 'GET' && p === '/api/strava/connect') {
      if (!stravaEnabled()) return sendJson(res, 503, { error: 'strava_no_configurado: Strava aún no está activado en el servidor' });
      const q = new URLSearchParams({
        client_id: stravaConfig().client_id,
        response_type: 'code',
        redirect_uri: `${PUBLIC_BASE}/api/strava/callback`,
        approval_prompt: 'auto',
        scope: 'read,activity:read_all',
        state: signState(user.id),
      });
      return sendJson(res, 200, { url: `${STRAVA_API_BASE}/oauth/authorize?${q}` });
    }
    if (req.method === 'GET' && p === '/api/strava/status') {
      const conn = stravaEnabled() ? await getStravaConnection(user.id) : null;
      return sendJson(res, 200, {
        enabled: stravaEnabled(),
        connected: !!conn,
        athlete_name: conn ? conn.athlete_name : null,
      });
    }
    if (req.method === 'POST' && p === '/api/strava/disconnect') {
      const conn = await getStravaConnection(user.id);
      if (conn) {
        try {
          const accessToken = await validStravaToken(conn);
          await StravaApi.deauthorize(accessToken);
        } catch (e) {
          console.log(`Strava: no se pudo revocar en Strava (se borra la conexión local igual): ${e.message}`);
        }
        await qRun('DELETE FROM strava_connections WHERE user_id = ?', [user.id]);
      }
      return sendJson(res, 200, { ok: true, connected: false });
    }

    // Configuración inicial de Strava desde la propia app: el dueño pega
    // una sola vez el Client ID, el Client Secret y una palabra secreta
    // inventada, y quedan guardados en app_config. Así no hay que tocar
    // la consola de Render. Una vez guardada, la API no la sobrescribe:
    // para cambiarla hay que borrar las filas strava_* de app_config a
    // mano en el servidor (ver DESPLIEGUE.md).
    if (req.method === 'GET' && p === '/api/strava/config-status') {
      return sendJson(res, 200, { configured: stravaEnabled(), can_setup: await stravaCanSetup(user.id) });
    }
    if (req.method === 'POST' && p === '/api/strava/config') {
      if (stravaSavedInDb() || stravaEnabled()) {
        return sendJson(res, 409, { error: 'config_ya_guardada: Strava ya está configurado y no se puede cambiar desde la app' });
      }
      if (!(await stravaCanSetup(user.id))) {
        return sendJson(res, 403, { error: 'config_no_permitida: solo el primer usuario registrado (el dueño) puede activar Strava' });
      }
      const body = await readBody(req);
      const clientId = body.client_id == null ? '' : String(body.client_id).trim();
      const clientSecret = typeof body.client_secret === 'string' ? body.client_secret.trim() : '';
      const verifyToken = typeof body.verify_token === 'string' ? body.verify_token.trim() : '';
      if (!/^\d+$/.test(clientId)) {
        return sendJson(res, 400, { error: 'config_invalida: el Client ID de Strava tiene que ser solo números' });
      }
      if (clientSecret.length < 8) {
        return sendJson(res, 400, { error: 'config_invalida: el Client Secret es demasiado corto: revisa que lo has copiado entero' });
      }
      if (verifyToken.length < 8) {
        return sendJson(res, 400, { error: 'config_invalida: la palabra secreta tiene que tener al menos 8 caracteres' });
      }
      await setDbConfig('strava_client_id', clientId);
      await setDbConfig('strava_client_secret', clientSecret);
      await setDbConfig('strava_verify_token', verifyToken);
      console.log(`Strava: configuración guardada desde la app por el usuario ${user.id}; intentando la suscripción de webhook`);
      // En segundo plano: si Strava tarda o falla, la respuesta no se bloquea.
      setImmediate(() => { ensureStravaSubscription().catch(e => console.error('Strava suscripción:', e.message)); });
      return sendJson(res, 200, { ok: true, configured: true });
    }

    // Configuración de la base de datos duradera (Turso) desde la propia
    // app, espejo de la de Strava: el dueño pega una sola vez la dirección
    // y el token de su base en turso.tech y el servidor migra el esquema,
    // copia los datos locales y empieza a usarla en caliente. Una vez
    // activa no se cambia desde la app.
    if (req.method === 'GET' && p === '/api/db/config-status') {
      return sendJson(res, 200, {
        configured: tursoActive(),
        can_setup: await dbCanSetup(user.id),
        backend: store.backend ? store.backend.kind : 'local',
      });
    }
    if (req.method === 'POST' && p === '/api/db/config') {
      if (tursoActive()) {
        return sendJson(res, 409, { error: 'db_ya_configurada: la base de datos duradera ya está activa y no se puede cambiar desde la app' });
      }
      if (!(await dbCanSetup(user.id))) {
        return sendJson(res, 403, { error: 'db_config_no_permitida: solo el primer usuario registrado (el dueño) puede configurar la base de datos' });
      }
      const body = await readBody(req);
      const tUrl = typeof body.turso_url === 'string' ? body.turso_url.trim() : '';
      const tToken = typeof body.turso_token === 'string' ? body.turso_token.trim() : '';
      const vErr = validateTursoCreds(tUrl, tToken);
      if (vErr) return sendJson(res, 400, { error: `config_invalida: ${vErr}` });
      try {
        await activateTurso(tUrl, tToken);
      } catch (e) {
        console.error('Configuración de la base de datos:', e.message);
        return sendJson(res, 400, { error: 'config_invalida: no se pudo conectar con la base de datos: revisa la dirección y el token' });
      }
      console.log(`Base de datos: configurada desde la app por el usuario ${user.id}`);
      return sendJson(res, 200, { ok: true, configured: true });
    }

    if (req.method === 'GET' && p === '/api/territories') {
      const league = requireLeague(url);
      if (!league) return sendJson(res, 400, { error: 'liga_invalida: usa ?league=run o ?league=bike' });
      const now = Date.now();
      const list = [];
      for (const t of TERRITORIES) {
        const own = await getOwnership(league, t.id);
        const mine = await passesInWindow(user.id, league, t.id, now);
        const attackers = own ? await openSiegeAttackers(league, t.id, own.owner_id, now) : 0;
        list.push({
          id: t.id, name: t.name, lat: t.lat, lon: t.lon, radius_m: t.radius_m,
          status: !own ? 'neutral' : (attackers > 0 ? 'contested' : 'owned'),
          owner_handle: own ? await handleOf(own.owner_id) : null,
          reference_pace_sec_km: own ? own.reference_pace_sec_km : null,
          shield_until: own ? iso(own.shield_until) : null,
          my_passes_30d: mine.length,
          my_recent_paces: mine.slice(0, 3).map(r => r.pace_sec_km),
          open_sieges: attackers,
        });
      }
      return sendJson(res, 200, { league, territories: list });
    }

    if (req.method === 'POST' && p === '/api/activities') {
      const body = await readBody(req);
      const err = validateActivity(body);
      if (err) return sendJson(res, 400, { error: err });
      const started_at = Date.parse(body.started_at);
      const info = await qRun(`INSERT INTO activities
        (user_id, league, started_at, duration_sec, distance_m, avg_speed_kmh, max_speed_kmh, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [user.id, body.league, started_at, body.duration_sec, body.distance_m, body.avg_speed_kmh, body.max_speed_kmh, Date.now()]);
      const activity = { id: Number(info.lastInsertRowid), league: body.league, started_at };
      const results = [];
      for (const pass of body.passes) results.push(await processPass(user, activity, pass || {}));
      return sendJson(res, 201, { activity_id: activity.id, league: body.league, results });
    }

    if (req.method === 'GET' && p === '/api/sieges') {
      const league = requireLeague(url);
      if (!league) return sendJson(res, 400, { error: 'liga_invalida: usa ?league=run o ?league=bike' });
      const now = Date.now();
      const sieges = [];
      // Los que yo ataco: territorios de otros donde tengo pasadas en ventana.
      const attacking = await qAll(`
        SELECT DISTINCT territory_id FROM passes
        WHERE user_id = ? AND league = ? AND ts > ? AND ts <= ?
      `, [user.id, league, now - WINDOW_MS, now]);
      for (const { territory_id } of attacking) {
        const own = await getOwnership(league, territory_id);
        if (!own || own.owner_id === user.id) continue;
        const mine = await passesInWindow(user.id, league, territory_id, now);
        sieges.push({
          territory_id, territory_name: TERRITORY_BY_ID.get(territory_id).name, league,
          role: 'attacker', rival_handle: await handleOf(own.owner_id),
          passes: mine.length,
          beats: countBeats(mine.slice(0, 3).map(r => r.pace_sec_km), own.reference_pace_sec_km),
          reference_pace_sec_km: own.reference_pace_sec_km,
          shield_until: iso(own.shield_until),
          window_start: iso(mine[mine.length - 1].ts), window_end: iso(mine[mine.length - 1].ts + WINDOW_MS),
        });
      }
      // Los que sufro como defensor: territorios míos con pasadas de otros en ventana.
      const mineOwned = await qAll('SELECT * FROM ownership WHERE league = ? AND owner_id = ?', [league, user.id]);
      for (const own of mineOwned) {
        const others = await qAll(`
          SELECT DISTINCT user_id FROM passes
          WHERE league = ? AND territory_id = ? AND ts > ? AND ts <= ? AND user_id <> ?
        `, [league, own.territory_id, now - WINDOW_MS, now, user.id]);
        for (const { user_id } of others) {
          const theirs = await passesInWindow(user_id, league, own.territory_id, now);
          sieges.push({
            territory_id: own.territory_id, territory_name: TERRITORY_BY_ID.get(own.territory_id).name, league,
            role: 'defender', rival_handle: await handleOf(user_id),
            passes: theirs.length,
            beats: countBeats(theirs.slice(0, 3).map(r => r.pace_sec_km), own.reference_pace_sec_km),
            reference_pace_sec_km: own.reference_pace_sec_km,
            shield_until: iso(own.shield_until),
            window_start: iso(theirs[theirs.length - 1].ts), window_end: iso(theirs[theirs.length - 1].ts + WINDOW_MS),
          });
        }
      }
      return sendJson(res, 200, { league, sieges });
    }

    if (req.method === 'GET' && p === '/api/rankings') {
      const league = requireLeague(url);
      if (!league) return sendJson(res, 400, { error: 'liga_invalida: usa ?league=run o ?league=bike' });
      const now = Date.now();
      const rows = await qAll(`
        SELECT u.handle AS handle, COUNT(*) AS territories
        FROM ownership o JOIN users u ON u.id = o.owner_id
        WHERE o.league = ? GROUP BY o.owner_id ORDER BY territories DESC, handle ASC
      `, [league]);
      const rankings = [];
      for (const r of rows) {
        const spells = await qAll(`
          SELECT from_ts, to_ts FROM ownership_history h JOIN users u ON u.id = h.owner_id
          WHERE h.league = ? AND u.handle = ?
        `, [league, r.handle]);
        const avg = spells.length
          ? spells.reduce((acc, s) => acc + ((s.to_ts ?? now) - s.from_ts), 0) / spells.length / DAY_MS
          : 0;
        rankings.push({ handle: r.handle, territories: r.territories, avg_days_held: Math.round(avg * 10) / 10 });
      }
      return sendJson(res, 200, { league, rankings });
    }

    return sendJson(res, 404, { error: 'ruta_no_encontrada' });
  } catch (e) {
    if (e.message === 'json_invalido') return sendJson(res, 400, { error: 'json_invalido' });
    if (e.message === 'body_too_large') return sendJson(res, 413, { error: 'cuerpo_demasiado_grande' });
    console.error(e);
    return sendJson(res, 500, { error: 'error_interno' });
  }
});

// --------------------------------------------------------------------- arranque
// Orden: abrir la SQLite local y su esquema, cargar la configuración
// guardada y, si hay credenciales de Turso (entorno o guardadas), migrar
// el esquema a Turso, copiar lo local que falte y seguir ya con Turso.
// Si Turso falla al arrancar, se sigue con la base local y se avisa en el
// log: el juego no se cae por la base duradera.
async function boot() {
  const localDb = new DatabaseSync(DB_PATH);
  try { localDb.exec('PRAGMA journal_mode = WAL'); } catch { /* Turso no pasa por aquí */ }
  store.backend = makeLocalBackend(localDb);
  await initSchema(store.backend);
  await migrateColumns(store.backend);
  await loadConfigCache();
  console.log(`Base de datos: SQLite local en ${DB_PATH}`);
  const tc = tursoCreds();
  if (tc.url && tc.token) {
    try {
      await activateTurso(tc.url, tc.token);
    } catch (e) {
      console.error(`Turso: no se pudo activar al arrancar (${e.message}); se sigue con la base local`);
    }
  }
  server.listen(PORT, HOST, () => {
    console.log(`ArabaConquista piloto escuchando en http://${HOST}:${PORT} (BD activa: ${store.backend.kind})`);
    // Sin await: si Strava falla al arrancar, el servidor sigue funcionando.
    ensureStravaSubscription();
  });
}
boot().catch(e => { console.error('Arranque fallido:', e); process.exit(1); });
