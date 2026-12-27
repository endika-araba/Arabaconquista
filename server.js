'use strict';
/**
 * ArabaConquista — servidor piloto mínimo (cero dependencias).
 *
 * Stack: Node.js >= 22, solo módulos nativos:
 *   - node:http          servidor HTTP
 *   - node:crypto        scrypt (hash de contraseñas) + tokens aleatorios
 *   - node:sqlite        persistencia SQLite (DatabaseSync)
 *
 * Contrato API: ver README.md. No cambiar las rutas ni los campos sin
 * actualizar la app Android, que se construye contra este contrato.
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

// ---------------------------------------------------------------------- base
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    handle TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ownership (
    league TEXT NOT NULL,
    territory_id TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    reference_pace_sec_km REAL NOT NULL,
    shield_until INTEGER,
    conquered_at INTEGER NOT NULL,
    PRIMARY KEY (league, territory_id)
  );
  CREATE TABLE IF NOT EXISTS ownership_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    league TEXT NOT NULL,
    territory_id TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    from_ts INTEGER NOT NULL,
    to_ts INTEGER
  );
  CREATE TABLE IF NOT EXISTS activities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    league TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    duration_sec REAL NOT NULL,
    distance_m REAL NOT NULL,
    avg_speed_kmh REAL NOT NULL,
    max_speed_kmh REAL NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS passes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    activity_id INTEGER NOT NULL REFERENCES activities(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    league TEXT NOT NULL,
    territory_id TEXT NOT NULL,
    meters_inside REAL NOT NULL,
    pace_sec_km REAL NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_passes_lookup
    ON passes (league, territory_id, user_id, ts);
  CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS strava_connections (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    athlete_id INTEGER NOT NULL,
    athlete_name TEXT,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS strava_activities (
    strava_id INTEGER PRIMARY KEY,
    activity_id INTEGER REFERENCES activities(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`);
// Migraciones suaves para BDs creadas antes de Strava: origen de la actividad.
{
  const cols = db.prepare('PRAGMA table_info(activities)').all().map(r => r.name);
  if (!cols.includes('source')) db.exec("ALTER TABLE activities ADD COLUMN source TEXT NOT NULL DEFAULT 'app'");
  if (!cols.includes('external_id')) db.exec('ALTER TABLE activities ADD COLUMN external_id TEXT');
}

// ------------------------------------------------- configuración de la app
// app_config guarda ajustes que se configuran una sola vez desde la app
// (hoy: las credenciales de Strava). Así Endika no tiene que tocar la
// consola de Render: pega los códigos en la app y quedan aquí guardados.
function dbConfig(key) {
  const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(key);
  return row ? row.value : '';
}
function setDbConfig(key, value) {
  db.prepare(`INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, value, Date.now());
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
function firstUserId() {
  const row = db.prepare('SELECT MIN(id) AS id FROM users').get();
  return row ? row.id : null;
}
// ¿Puede este usuario hacer la configuración inicial de Strava? Solo el
// primer usuario registrado (el dueño, Endika), solo si Strava aún no
// está activo y aún no hay configuración guardada en app_config.
function stravaCanSetup(userId) {
  return !stravaEnabled() && !stravaSavedInDb() && firstUserId() === userId;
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
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)')
    .run(token, userId, Date.now());
  return token;
}

// Consultas de pasadas dentro de la ventana rodante de 30 días que termina en `atTs`.
function passesInWindow(userId, league, territoryId, atTs) {
  return db.prepare(`
    SELECT pace_sec_km, ts FROM passes
    WHERE user_id = ? AND league = ? AND territory_id = ? AND ts > ? AND ts <= ?
    ORDER BY ts DESC, id DESC
  `).all(userId, league, territoryId, atTs - WINDOW_MS, atTs);
}
function lastPaces(userId, league, territoryId, atTs, n = 3) {
  return passesInWindow(userId, league, territoryId, atTs).slice(0, n).map(r => r.pace_sec_km);
}
function countBeats(paces, referencePace) {
  return paces.filter(p => p < referencePace).length;
}
// Nº de atacantes distintos (no dueños) con pasadas en ventana: asedios abiertos.
function openSiegeAttackers(league, territoryId, ownerId, atTs) {
  const rows = db.prepare(`
    SELECT DISTINCT user_id FROM passes
    WHERE league = ? AND territory_id = ? AND ts > ? AND ts <= ? AND user_id <> ?
  `).all(league, territoryId, atTs - WINDOW_MS, atTs, ownerId);
  return rows.length;
}

function getOwnership(league, territoryId) {
  return db.prepare('SELECT * FROM ownership WHERE league = ? AND territory_id = ?')
    .get(league, territoryId) || null;
}

function conquer(league, territoryId, userId, referencePace, atTs) {
  const prev = getOwnership(league, territoryId);
  if (prev) {
    db.prepare(`UPDATE ownership_history SET to_ts = ?
                WHERE league = ? AND territory_id = ? AND owner_id = ? AND to_ts IS NULL`)
      .run(atTs, league, territoryId, prev.owner_id);
    db.prepare('DELETE FROM ownership WHERE league = ? AND territory_id = ?')
      .run(league, territoryId);
  }
  db.prepare(`INSERT INTO ownership
              (league, territory_id, owner_id, reference_pace_sec_km, shield_until, conquered_at)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(league, territoryId, userId, referencePace, atTs + SHIELD_MS, atTs);
  db.prepare(`INSERT INTO ownership_history (league, territory_id, owner_id, from_ts, to_ts)
              VALUES (?, ?, ?, ?, NULL)`)
    .run(league, territoryId, userId, atTs);
}

// ---------------------------------------------------------------------- motor
function processPass(user, activity, pass) {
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
  db.prepare(`INSERT INTO passes (activity_id, user_id, league, territory_id, meters_inside, pace_sec_km, ts)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(activity.id, user.id, activity.league, pass.territory_id, pass.meters_inside, pass.pace_sec_km, atTs);

  return applyPassLogic(user.id, activity.league, pass.territory_id, atTs);
}

// Aplica las reglas de conquista con las pasadas YA guardadas en la BD (la
// pasada que dispara la evaluación debe estar insertada). Lo usa el motor en
// directo y también la reevaluación al borrar una actividad de Strava.
function applyPassLogic(userId, league, territoryId, atTs) {
  const base = { territory_id: territoryId };
  const own = getOwnership(league, territoryId);
  const myWindow = passesInWindow(userId, league, territoryId, atTs);
  const myLast3 = myWindow.slice(0, 3).map(r => r.pace_sec_km);

  // Territorio neutral: 3 pasadas en 30 días conquistan.
  if (!own) {
    if (myWindow.length >= PASSES_TO_CONQUER) {
      const reference = median(myLast3);
      conquer(league, territoryId, userId, reference, atTs);
      return { ...base, result: 'conquered', reference_pace_sec_km: reference, shield_until: iso(atTs + SHIELD_MS), passes: myWindow.length };
    }
    return { ...base, result: 'pass_recorded', passes: myWindow.length, passes_needed: PASSES_TO_CONQUER };
  }

  // Territorio propio: defensa, refresca la referencia a la baja.
  if (own.owner_id === userId) {
    if (myWindow.length >= 3) {
      const refreshed = Math.min(own.reference_pace_sec_km, median(myLast3));
      if (refreshed !== own.reference_pace_sec_km) {
        db.prepare('UPDATE ownership SET reference_pace_sec_km = ? WHERE league = ? AND territory_id = ?')
          .run(refreshed, league, territoryId);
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
    conquer(league, territoryId, userId, reference, atTs);
    return { ...base, result: 'stolen', ...siege, reference_pace_sec_km: reference, shield_until: iso(atTs + SHIELD_MS) };
  }
  return { ...base, result: 'siege_progress', ...siege };
}

// Reevaluación simple tras borrar pasadas: se limpia la propiedad del
// territorio y se «repiten» en orden cronológico las pasadas que quedan,
// con las mismas reglas. Así el mapa refleja lo que habría pasado sin la
// actividad borrada, sin casos especiales.
function rebuildTerritory(league, territoryId) {
  db.prepare('DELETE FROM ownership WHERE league = ? AND territory_id = ?').run(league, territoryId);
  db.prepare('DELETE FROM ownership_history WHERE league = ? AND territory_id = ?').run(league, territoryId);
  const rows = db.prepare(`
    SELECT user_id, ts FROM passes WHERE league = ? AND territory_id = ? ORDER BY ts ASC, id ASC
  `).all(league, territoryId);
  for (const row of rows) applyPassLogic(row.user_id, league, territoryId, row.ts);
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

function getStravaConnection(userId) {
  return db.prepare('SELECT * FROM strava_connections WHERE user_id = ?').get(userId) || null;
}
function saveStravaConnection(userId, tok) {
  const athlete = tok.athlete || {};
  const name = [athlete.firstname, athlete.lastname].filter(Boolean).join(' ') || null;
  const now = Date.now();
  db.prepare(`
    INSERT INTO strava_connections (user_id, athlete_id, athlete_name, access_token, refresh_token, expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET athlete_id = excluded.athlete_id, athlete_name = excluded.athlete_name,
      access_token = excluded.access_token, refresh_token = excluded.refresh_token,
      expires_at = excluded.expires_at, updated_at = excluded.updated_at
  `).run(userId, athlete.id, name, tok.access_token, tok.refresh_token, tok.expires_at, now, now);
}
// Devuelve un access_token válido, refrescándolo si caduca en < 2 minutos.
async function validStravaToken(conn) {
  if (conn.expires_at * 1000 > Date.now() + 120_000) return conn.access_token;
  const cfg = stravaConfig();
  const tok = await StravaApi.tokenRequest({
    client_id: cfg.client_id, client_secret: cfg.client_secret,
    grant_type: 'refresh_token', refresh_token: conn.refresh_token,
  });
  db.prepare(`UPDATE strava_connections
              SET access_token = ?, refresh_token = ?, expires_at = ?, updated_at = ?
              WHERE user_id = ?`)
    .run(tok.access_token, tok.refresh_token, tok.expires_at, Date.now(), conn.user_id);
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
  const prev = db.prepare('SELECT * FROM strava_activities WHERE strava_id = ?').get(stravaId);
  if (prev && !prev.deleted) removeStravaActivity(stravaId);

  const startedAt = Date.parse(act.start_date) || Date.now();
  const info = db.prepare(`INSERT INTO activities
    (user_id, league, started_at, duration_sec, distance_m, avg_speed_kmh, max_speed_kmh, created_at, source, external_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'strava', ?)`)
    .run(conn.user_id, league, startedAt, moving, distance, avgKmh, maxKmh, Date.now(), `strava:${stravaId}`);
  const activity = { id: Number(info.lastInsertRowid), league, started_at: startedAt };
  const points = decodePolyline(encoded);
  const pace = moving / distance * 1000; // s/km medio en movimiento
  const user = { id: conn.user_id };
  for (const terr of TERRITORIES) {
    const inside = metersInsideTerritory(points, terr);
    if (inside >= MIN_METERS_INSIDE) {
      processPass(user, activity, { territory_id: terr.id, meters_inside: Math.round(inside), pace_sec_km: pace });
    }
  }
  db.prepare(`INSERT INTO strava_activities (strava_id, activity_id, user_id, deleted, updated_at)
              VALUES (?, ?, ?, 0, ?)
              ON CONFLICT(strava_id) DO UPDATE SET activity_id = excluded.activity_id,
                user_id = excluded.user_id, deleted = 0, updated_at = excluded.updated_at`)
    .run(stravaId, activity.id, conn.user_id, Date.now());
  console.log(`Strava: actividad ${stravaId} importada para el usuario ${conn.user_id} (${league})`);
}

// Retira una actividad importada: borra sus pasadas y la actividad, marca el
// enlace como borrado y reevalúa los territorios tocados (ver rebuildTerritory).
function removeStravaActivity(stravaId) {
  const link = db.prepare('SELECT * FROM strava_activities WHERE strava_id = ?').get(stravaId);
  if (!link || link.deleted || !link.activity_id) return;
  const affected = db.prepare('SELECT DISTINCT league, territory_id FROM passes WHERE activity_id = ?').all(link.activity_id);
  // Primero se suelta el enlace (strava_activities.activity_id referencia a
  // activities), luego se borran pasadas y actividad, y al final se reevalúa.
  db.prepare('UPDATE strava_activities SET deleted = 1, activity_id = NULL, updated_at = ? WHERE strava_id = ?')
    .run(Date.now(), stravaId);
  db.prepare('DELETE FROM passes WHERE activity_id = ?').run(link.activity_id);
  db.prepare('DELETE FROM activities WHERE id = ?').run(link.activity_id);
  for (const a of affected) rebuildTerritory(a.league, a.territory_id);
  console.log(`Strava: actividad ${stravaId} retirada y territorios reevaluados`);
}

async function processStravaEvent(ev) {
  if (!ev || ev.object_type !== 'activity') return;
  const conn = db.prepare('SELECT * FROM strava_connections WHERE athlete_id = ?').get(ev.owner_id);
  if (!conn) return; // atleta sin conexión en la app: se ignora
  if (ev.aspect_type === 'delete') { removeStravaActivity(ev.object_id); return; }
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
function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const row = db.prepare(`SELECT u.id, u.handle FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(m[1]);
  return row || null;
}
function handleOf(userId) {
  const r = db.prepare('SELECT handle FROM users WHERE id = ?').get(userId);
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
        if (db.prepare('SELECT id FROM users WHERE handle = ?').get(handle)) {
          return sendJson(res, 409, { error: 'handle_en_uso: ese nombre ya existe, elige otro' });
        }
        const info = db.prepare('INSERT INTO users (handle, pass_hash, created_at) VALUES (?, ?, ?)')
          .run(handle, hashPassword(password), Date.now());
        return sendJson(res, 201, { token: newSession(Number(info.lastInsertRowid)), handle });
      }
      const user = db.prepare('SELECT * FROM users WHERE handle = ?').get(handle);
      if (!user || !verifyPassword(password, user.pass_hash)) {
        return sendJson(res, 401, { error: 'credenciales_invalidas: handle o contraseña incorrectos' });
      }
      return sendJson(res, 200, { token: newSession(user.id), handle: user.handle });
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
        saveStravaConnection(userId, tok);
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
    const user = authUser(req);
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
      const conn = stravaEnabled() ? getStravaConnection(user.id) : null;
      return sendJson(res, 200, {
        enabled: stravaEnabled(),
        connected: !!conn,
        athlete_name: conn ? conn.athlete_name : null,
      });
    }
    if (req.method === 'POST' && p === '/api/strava/disconnect') {
      const conn = getStravaConnection(user.id);
      if (conn) {
        try {
          const accessToken = await validStravaToken(conn);
          await StravaApi.deauthorize(accessToken);
        } catch (e) {
          console.log(`Strava: no se pudo revocar en Strava (se borra la conexión local igual): ${e.message}`);
        }
        db.prepare('DELETE FROM strava_connections WHERE user_id = ?').run(user.id);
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
      return sendJson(res, 200, { configured: stravaEnabled(), can_setup: stravaCanSetup(user.id) });
    }
    if (req.method === 'POST' && p === '/api/strava/config') {
      if (stravaSavedInDb() || stravaEnabled()) {
        return sendJson(res, 409, { error: 'config_ya_guardada: Strava ya está configurado y no se puede cambiar desde la app' });
      }
      if (!stravaCanSetup(user.id)) {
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
      setDbConfig('strava_client_id', clientId);
      setDbConfig('strava_client_secret', clientSecret);
      setDbConfig('strava_verify_token', verifyToken);
      console.log(`Strava: configuración guardada desde la app por el usuario ${user.id}; intentando la suscripción de webhook`);
      // En segundo plano: si Strava tarda o falla, la respuesta no se bloquea.
      setImmediate(() => { ensureStravaSubscription().catch(e => console.error('Strava suscripción:', e.message)); });
      return sendJson(res, 200, { ok: true, configured: true });
    }

    if (req.method === 'GET' && p === '/api/territories') {
      const league = requireLeague(url);
      if (!league) return sendJson(res, 400, { error: 'liga_invalida: usa ?league=run o ?league=bike' });
      const now = Date.now();
      const list = TERRITORIES.map(t => {
        const own = getOwnership(league, t.id);
        const mine = passesInWindow(user.id, league, t.id, now);
        const attackers = own ? openSiegeAttackers(league, t.id, own.owner_id, now) : 0;
        return {
          id: t.id, name: t.name, lat: t.lat, lon: t.lon, radius_m: t.radius_m,
          status: !own ? 'neutral' : (attackers > 0 ? 'contested' : 'owned'),
          owner_handle: own ? handleOf(own.owner_id) : null,
          reference_pace_sec_km: own ? own.reference_pace_sec_km : null,
          shield_until: own ? iso(own.shield_until) : null,
          my_passes_30d: mine.length,
          my_recent_paces: mine.slice(0, 3).map(r => r.pace_sec_km),
          open_sieges: attackers,
        };
      });
      return sendJson(res, 200, { league, territories: list });
    }

    if (req.method === 'POST' && p === '/api/activities') {
      const body = await readBody(req);
      const err = validateActivity(body);
      if (err) return sendJson(res, 400, { error: err });
      const started_at = Date.parse(body.started_at);
      const info = db.prepare(`INSERT INTO activities
        (user_id, league, started_at, duration_sec, distance_m, avg_speed_kmh, max_speed_kmh, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(user.id, body.league, started_at, body.duration_sec, body.distance_m, body.avg_speed_kmh, body.max_speed_kmh, Date.now());
      const activity = { id: Number(info.lastInsertRowid), league: body.league, started_at };
      const results = body.passes.map(pass => processPass(user, activity, pass || {}));
      return sendJson(res, 201, { activity_id: activity.id, league: body.league, results });
    }

    if (req.method === 'GET' && p === '/api/sieges') {
      const league = requireLeague(url);
      if (!league) return sendJson(res, 400, { error: 'liga_invalida: usa ?league=run o ?league=bike' });
      const now = Date.now();
      const sieges = [];
      // Los que yo ataco: territorios de otros donde tengo pasadas en ventana.
      const attacking = db.prepare(`
        SELECT DISTINCT territory_id FROM passes
        WHERE user_id = ? AND league = ? AND ts > ? AND ts <= ?
      `).all(user.id, league, now - WINDOW_MS, now);
      for (const { territory_id } of attacking) {
        const own = getOwnership(league, territory_id);
        if (!own || own.owner_id === user.id) continue;
        const mine = passesInWindow(user.id, league, territory_id, now);
        sieges.push({
          territory_id, territory_name: TERRITORY_BY_ID.get(territory_id).name, league,
          role: 'attacker', rival_handle: handleOf(own.owner_id),
          passes: mine.length,
          beats: countBeats(mine.slice(0, 3).map(r => r.pace_sec_km), own.reference_pace_sec_km),
          reference_pace_sec_km: own.reference_pace_sec_km,
          shield_until: iso(own.shield_until),
          window_start: iso(mine[mine.length - 1].ts), window_end: iso(mine[mine.length - 1].ts + WINDOW_MS),
        });
      }
      // Los que sufro como defensor: territorios míos con pasadas de otros en ventana.
      const mineOwned = db.prepare('SELECT * FROM ownership WHERE league = ? AND owner_id = ?').all(league, user.id);
      for (const own of mineOwned) {
        const others = db.prepare(`
          SELECT DISTINCT user_id FROM passes
          WHERE league = ? AND territory_id = ? AND ts > ? AND ts <= ? AND user_id <> ?
        `).all(league, own.territory_id, now - WINDOW_MS, now, user.id);
        for (const { user_id } of others) {
          const theirs = passesInWindow(user_id, league, own.territory_id, now);
          sieges.push({
            territory_id: own.territory_id, territory_name: TERRITORY_BY_ID.get(own.territory_id).name, league,
            role: 'defender', rival_handle: handleOf(user_id),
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
      const rows = db.prepare(`
        SELECT u.handle AS handle, COUNT(*) AS territories
        FROM ownership o JOIN users u ON u.id = o.owner_id
        WHERE o.league = ? GROUP BY o.owner_id ORDER BY territories DESC, handle ASC
      `).all(league);
      const rankings = rows.map(r => {
        const spells = db.prepare(`
          SELECT from_ts, to_ts FROM ownership_history h JOIN users u ON u.id = h.owner_id
          WHERE h.league = ? AND u.handle = ?
        `).all(league, r.handle);
        const avg = spells.length
          ? spells.reduce((acc, s) => acc + ((s.to_ts ?? now) - s.from_ts), 0) / spells.length / DAY_MS
          : 0;
        return { handle: r.handle, territories: r.territories, avg_days_held: Math.round(avg * 10) / 10 };
      });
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

server.listen(PORT, HOST, () => {
  console.log(`ArabaConquista piloto escuchando en http://${HOST}:${PORT} (BD: ${DB_PATH})`);
  // Sin await: si Strava falla al arrancar, el servidor sigue funcionando.
  ensureStravaSubscription();
});
