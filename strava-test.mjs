'use strict';
/**
 * Prueba local de la integración Strava SIN credenciales reales.
 *
 * Levanta «Stravas falsos» (mocks HTTP) que imitan oauth/token,
 * api/v3/activities/:id, oauth/deauthorize y push_subscriptions, y arranca
 * server.js apuntando a ellos (STRAVA_API_BASE). Comprueba:
 *   1. El desafío del webhook (hub.challenge) con el verify token bueno y malo.
 *   2. El flujo OAuth: /api/strava/connect → callback → conexión guardada.
 *   3. Un webhook de creación importa la actividad, calcula los metros dentro
 *      de Antezana desde la polyline y la pasada cuenta en el motor.
 *   4. Tres actividades conquistan el territorio; un webhook de borrado
 *      retira una y la propiedad se reevalúa (vuelve a neutral).
 *   5. Desconectar Strava borra la conexión local.
 *   6. Sin variables STRAVA_* el servidor arranca igual y Strava da 503.
 *   7. Configuración desde la app (sin variables de entorno): solo el primer
 *      usuario registrado puede guardar las credenciales de Strava una sola
 *      vez; al guardarlas se crea la suscripción de webhook en caliente y
 *      el circuito OAuth + importación funciona igual que con el entorno.
 *
 * Uso: node strava-test.mjs   (sale con código 0 si todo pasa)
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT_APP = 3210;
const PORT_LIBRE = 3212;
const PORT_APP_CFG = 3213;
const PORT_MOCK = 3211;
const PORT_MOCK2 = 3214;
const BASE = `http://127.0.0.1:${PORT_APP}`;
const BASE_LIBRE = `http://127.0.0.1:${PORT_LIBRE}`;
const BASE_CFG = `http://127.0.0.1:${PORT_APP_CFG}`;
const VERIFY = 'token-secreto-de-prueba';

// ---------------------------------------------------------- polyline de ejemplo
// Codificador polyline estándar (el inverso de decodePolyline del servidor).
function encodePolyline(points) {
  let out = '';
  let prevLat = 0, prevLon = 0;
  const enc = v => {
    let s = v < 0 ? ~(v << 1) : (v << 1);
    let str = '';
    while (s >= 0x20) { str += String.fromCharCode((0x20 | (s & 0x1f)) + 63); s >>= 5; }
    return str + String.fromCharCode(s + 63);
  };
  for (const [lat, lon] of points) {
    const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5);
    out += enc(la - prevLat) + enc(lo - prevLon);
    prevLat = la; prevLon = lo;
  }
  return out;
}
// Recta norte-sur que cruza el centro de Antezana de Foronda (42.8986,-2.7247,
// radio 900 m): unos 1,8 km dentro del círculo.
const rutaAntezana = [];
for (let i = 0; i <= 10; i++) rutaAntezana.push([42.8896 + i * 0.0018, -2.7247]);
const POLYLINE = encodePolyline(rutaAntezana);

// ---------------------------------------------------------------- Strava falso
function crearMockStrava() {
  const estado = { sub: null, desautorizado: false };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const form = new URLSearchParams(body);
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        return send(200, {
          access_token: 'access-falso', refresh_token: 'refresh-falso',
          expires_at: Math.floor(Date.now() / 1000) + 21600,
          athlete: { id: 12345, firstname: 'Endika', lastname: 'Prueba' },
        });
      }
      if (req.method === 'POST' && url.pathname === '/oauth/deauthorize') { estado.desautorizado = true; return send(200, {}); }
      if (req.method === 'GET' && url.pathname === '/api/v3/push_subscriptions') return send(200, estado.sub ? [estado.sub] : []);
      if (req.method === 'POST' && url.pathname === '/api/v3/push_subscriptions') {
        estado.sub = { id: 1, callback_url: form.get('callback_url'), verify_token: form.get('verify_token') };
        return send(201, estado.sub);
      }
      const m = /^\/api\/v3\/activities\/(\d+)$/.exec(url.pathname);
      if (req.method === 'GET' && m) {
        return send(200, {
          id: Number(m[1]), type: 'Run', sport_type: 'Run',
          start_date: new Date().toISOString(),
          distance: 5000, moving_time: 1500, elapsed_time: 1560, max_speed: 4.2,
          map: { polyline: POLYLINE },
        });
      }
      return send(404, { message: 'Not Found' });
    });
  });
  return { server, estado };
}
const mock1 = crearMockStrava();
const mock2 = crearMockStrava();

// -------------------------------------------------------------------- utilidades
let fallos = 0;
function ok(cond, nombre) {
  console.log(`${cond ? 'OK  ' : 'FALLO'} ${nombre}`);
  if (!cond) fallos++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, nombre, timeout = 9000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return true; await sleep(300); }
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
    env: { ...process.env, ...envExtra, DB_PATH: dbFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', d => process.stderr.write(`[servidor] ${d}`));
  return child;
}
// Sin credenciales de Strava en el entorno, aunque el proceso padre las tuviera.
const SIN_STRAVA_ENV = { STRAVA_CLIENT_ID: '', STRAVA_CLIENT_SECRET: '', STRAVA_VERIFY_TOKEN: '' };

// ------------------------------------------------------------------------- main
const hijos = [];
try {
  await new Promise(r => mock1.server.listen(PORT_MOCK, r));
  await new Promise(r => mock2.server.listen(PORT_MOCK2, r));

  // Servidor CON Strava por variables de entorno (apuntando al mock 1)
  hijos.push(arrancar({
    PORT: String(PORT_APP), HOST: '127.0.0.1',
    STRAVA_CLIENT_ID: '999', STRAVA_CLIENT_SECRET: 'secreto-falso', STRAVA_VERIFY_TOKEN: VERIFY,
    STRAVA_API_BASE: `http://127.0.0.1:${PORT_MOCK}`,
    STRAVA_REDIRECT_URI: BASE,
  }, '/tmp/arabaconquista-strava-test.db'));
  await waitFor(async () => (await fetch(BASE + '/').catch(() => null))?.ok, 'arranque del servidor con Strava');

  // La auto-suscripción del webhook se crea sola al arrancar
  await waitFor(() => !!mock1.estado.sub, 'auto-suscripción del webhook creada al arrancar');
  ok(mock1.estado.sub && mock1.estado.sub.callback_url === `${BASE}/webhooks/strava` && mock1.estado.sub.verify_token === VERIFY,
    'la suscripción apunta a /webhooks/strava con el verify token');

  // 1) Desafío del webhook
  const ch = await fetch(`${BASE}/webhooks/strava?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=abc123`);
  const chJson = await ch.json();
  ok(ch.status === 200 && chJson['hub.challenge'] === 'abc123', 'desafío del webhook correcto');
  const chBad = await fetch(`${BASE}/webhooks/strava?hub.mode=subscribe&hub.verify_token=malo&hub.challenge=abc123`);
  ok(chBad.status === 403, 'desafío con verify token malo → 403');

  // 2) Usuario + OAuth
  const reg = await api(BASE, 'POST', '/api/auth/register', null, { handle: 'piloto_strava', password: 'secreto1' });
  ok(reg.status === 201, 'registro de usuario');
  const token = reg.json.token;

  const st0 = await api(BASE, 'GET', '/api/strava/status', token);
  ok(st0.json.enabled === true && st0.json.connected === false, 'estado inicial: Strava activado, sin conectar');

  const conn = await api(BASE, 'GET', '/api/strava/connect', token);
  const authUrl = new URL(conn.json.url);
  ok(authUrl.pathname === '/oauth/authorize'
    && authUrl.searchParams.get('client_id') === '999'
    && authUrl.searchParams.get('scope') === 'read,activity:read_all'
    && !!authUrl.searchParams.get('state'), 'URL de autorización de Strava bien formada');

  const cb = await fetch(`${BASE}/api/strava/callback?code=codigo-falso&state=${encodeURIComponent(authUrl.searchParams.get('state'))}`);
  const cbHtml = await cb.text();
  ok(cb.status === 200 && cbHtml.includes('Strava conectado') && cbHtml.includes('Powered by Strava'),
    'callback guarda la conexión y muestra la página «Strava conectado»');

  const st1 = await api(BASE, 'GET', '/api/strava/status', token);
  ok(st1.json.connected === true && st1.json.athlete_name === 'Endika Prueba', 'estado: conectado con nombre de atleta');

  // 3) Webhook de creación → importa y calcula pasadas desde la polyline
  const ev = id => ({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: 12345, event_time: Math.floor(Date.now() / 1000) });
  await api(BASE, 'POST', '/webhooks/strava', null, ev(777));
  const terrs = async () => (await api(BASE, 'GET', '/api/territories?league=run', token)).json.territories;
  const antezana = list => list.find(t => t.id === 'antezana');
  await waitFor(async () => antezana(await terrs()).my_passes_30d === 1, 'la actividad de Strava suma 1 pasada en Antezana');

  // 4) Dos más → conquista; un borrado → reevaluación a neutral
  await api(BASE, 'POST', '/webhooks/strava', null, ev(778));
  await api(BASE, 'POST', '/webhooks/strava', null, ev(779));
  await waitFor(async () => antezana(await terrs()).owner_handle === 'piloto_strava', 'con 3 actividades de Strava conquista Antezana');
  await api(BASE, 'POST', '/webhooks/strava', null, { object_type: 'activity', aspect_type: 'delete', object_id: 777, owner_id: 12345, event_time: Math.floor(Date.now() / 1000) });
  await waitFor(async () => { const a = antezana(await terrs()); return a.owner_handle === null && a.my_passes_30d === 2; },
    'al borrar una actividad en Strava, se retira su pasada y el territorio vuelve a neutral');

  // Evento de un atleta sin conexión: se ignora sin romper nada
  await api(BASE, 'POST', '/webhooks/strava', null, { object_type: 'activity', aspect_type: 'create', object_id: 999, owner_id: 555, event_time: Math.floor(Date.now() / 1000) });
  await sleep(700);
  ok(antezana(await terrs()).my_passes_30d === 2, 'evento de atleta sin conexión ignorado');

  // 5) Desconectar
  const disc = await api(BASE, 'POST', '/api/strava/disconnect', token);
  const st2 = await api(BASE, 'GET', '/api/strava/status', token);
  ok(disc.json.ok === true && st2.json.connected === false && mock1.estado.desautorizado, 'desconectar borra la conexión y revoca en Strava');

  // 6) Servidor SIN variables de Strava: arranca igual, Strava desactivado
  hijos.push(arrancar({ PORT: String(PORT_LIBRE), HOST: '127.0.0.1', ...SIN_STRAVA_ENV }, '/tmp/arabaconquista-sin-strava-test.db'));
  await waitFor(async () => (await fetch(BASE_LIBRE + '/').catch(() => null))?.ok, 'arranque del servidor sin Strava');
  const reg2 = await api(BASE_LIBRE, 'POST', '/api/auth/register', null, { handle: 'piloto_libre', password: 'secreto1' });
  const connOff = await api(BASE_LIBRE, 'GET', '/api/strava/connect', reg2.json.token);
  ok(connOff.status === 503, 'sin credenciales de Strava, /api/strava/connect → 503 y el resto funciona');

  // 7) Configuración desde la app: sin variables de entorno, el dueño pega
  // las credenciales en la app y quedan guardadas en app_config.
  hijos.push(arrancar({
    PORT: String(PORT_APP_CFG), HOST: '127.0.0.1', ...SIN_STRAVA_ENV,
    STRAVA_API_BASE: `http://127.0.0.1:${PORT_MOCK2}`,
    STRAVA_REDIRECT_URI: BASE_CFG,
  }, '/tmp/arabaconquista-config-test.db'));
  await waitFor(async () => (await fetch(BASE_CFG + '/').catch(() => null))?.ok, 'arranque del servidor para configurar desde la app');

  const regD = await api(BASE_CFG, 'POST', '/api/auth/register', null, { handle: 'dueno_cfg', password: 'secreto1' });
  const regS = await api(BASE_CFG, 'POST', '/api/auth/register', null, { handle: 'segundo_cfg', password: 'secreto1' });
  ok(regD.status === 201 && regS.status === 201, 'registro del dueño y de un segundo usuario');
  const tokenD = regD.json.token, tokenS = regS.json.token;

  const csD0 = await api(BASE_CFG, 'GET', '/api/strava/config-status', tokenD);
  ok(csD0.json.configured === false && csD0.json.can_setup === true, 'antes de configurar: el dueño (primer usuario) puede configurar');
  const csS0 = await api(BASE_CFG, 'GET', '/api/strava/config-status', tokenS);
  ok(csS0.json.configured === false && csS0.json.can_setup === false, 'antes de configurar: el segundo usuario NO puede configurar');

  const cfgBody = { client_id: '999', client_secret: 'secreto-falso', verify_token: VERIFY };
  const postS = await api(BASE_CFG, 'POST', '/api/strava/config', tokenS, cfgBody);
  ok(postS.status === 403, 'el segundo usuario no puede guardar la configuración (403)');
  const postBad = await api(BASE_CFG, 'POST', '/api/strava/config', tokenD, { client_id: 'abc', client_secret: 'secreto-falso', verify_token: VERIFY });
  ok(postBad.status === 400, 'Client ID no numérico → 400');
  const postBad2 = await api(BASE_CFG, 'POST', '/api/strava/config', tokenD, { client_id: '999', client_secret: 'corto', verify_token: VERIFY });
  ok(postBad2.status === 400, 'Client Secret demasiado corto → 400');
  const postD = await api(BASE_CFG, 'POST', '/api/strava/config', tokenD, cfgBody);
  ok(postD.status === 200 && postD.json.configured === true, 'el dueño guarda la configuración desde la app');

  const csD1 = await api(BASE_CFG, 'GET', '/api/strava/config-status', tokenD);
  ok(csD1.json.configured === true && csD1.json.can_setup === false, 'después de configurar: configured=true y can_setup=false');
  const postD2 = await api(BASE_CFG, 'POST', '/api/strava/config', tokenD, cfgBody);
  ok(postD2.status === 409, 'configurar dos veces → 409 (no se sobrescribe)');

  // Al guardar en caliente se crea la suscripción de webhook sin reiniciar
  await waitFor(() => !!mock2.estado.sub, 'suscripción de webhook creada en caliente tras configurar');
  ok(mock2.estado.sub && mock2.estado.sub.callback_url === `${BASE_CFG}/webhooks/strava` && mock2.estado.sub.verify_token === VERIFY,
    'la suscripción en caliente apunta a /webhooks/strava con el verify token guardado');

  // El desafío del webhook ya funciona con el token guardado en la BD
  const chCfg = await fetch(`${BASE_CFG}/webhooks/strava?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=xyz789`);
  const chCfgJson = await chCfg.json();
  ok(chCfg.status === 200 && chCfgJson['hub.challenge'] === 'xyz789', 'desafío del webhook con la configuración de la BD');

  // Y el circuito completo: connect → callback → webhook importa la actividad
  const connCfg = await api(BASE_CFG, 'GET', '/api/strava/connect', tokenD);
  const authUrlCfg = new URL(connCfg.json.url);
  ok(authUrlCfg.searchParams.get('client_id') === '999', 'connect usa el Client ID guardado en la BD');
  const cbCfg = await fetch(`${BASE_CFG}/api/strava/callback?code=codigo-falso&state=${encodeURIComponent(authUrlCfg.searchParams.get('state'))}`);
  ok(cbCfg.status === 200, 'callback funciona con la configuración de la BD');
  const stCfg = await api(BASE_CFG, 'GET', '/api/strava/status', tokenD);
  ok(stCfg.json.enabled === true && stCfg.json.connected === true && stCfg.json.athlete_name === 'Endika Prueba',
    'estado tras conectar con configuración de la BD: conectado');
  await api(BASE_CFG, 'POST', '/webhooks/strava', null, ev(555));
  const terrsCfg = async () => (await api(BASE_CFG, 'GET', '/api/territories?league=run', tokenD)).json.territories;
  await waitFor(async () => antezana(await terrsCfg()).my_passes_30d === 1,
    'la actividad de Strava se importa igual con la configuración de la BD');
} finally {
  for (const h of hijos) h.kill();
  mock1.server.close();
  mock2.server.close();
  for (const f of ['/tmp/arabaconquista-strava-test.db', '/tmp/arabaconquista-sin-strava-test.db', '/tmp/arabaconquista-config-test.db']) {
    for (const suf of ['', '-wal', '-shm']) { try { fs.unlinkSync(f + suf); } catch { /* nada */ } }
  }
}
console.log(fallos === 0 ? '\nTODO CORRECTO' : `\n${fallos} FALLO(S)`);
process.exit(fallos === 0 ? 0 : 1);
