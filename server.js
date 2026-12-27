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
 * actualizar la app Android v2, que se construye contra este contrato.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'arabaconquista.db');
require('node:fs').mkdirSync(path.dirname(DB_PATH), { recursive: true });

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
`);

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

  const own = getOwnership(activity.league, pass.territory_id);
  const myWindow = passesInWindow(user.id, activity.league, pass.territory_id, atTs);
  const myLast3 = myWindow.slice(0, 3).map(r => r.pace_sec_km);

  // Territorio neutral: 3 pasadas en 30 días conquistan.
  if (!own) {
    if (myWindow.length >= PASSES_TO_CONQUER) {
      const reference = median(myLast3);
      conquer(activity.league, pass.territory_id, user.id, reference, atTs);
      return { ...base, result: 'conquered', reference_pace_sec_km: reference, shield_until: iso(atTs + SHIELD_MS), passes: myWindow.length };
    }
    return { ...base, result: 'pass_recorded', passes: myWindow.length, passes_needed: PASSES_TO_CONQUER };
  }

  // Territorio propio: defensa, refresca la referencia a la baja.
  if (own.owner_id === user.id) {
    if (myWindow.length >= 3) {
      const refreshed = Math.min(own.reference_pace_sec_km, median(myLast3));
      if (refreshed !== own.reference_pace_sec_km) {
        db.prepare('UPDATE ownership SET reference_pace_sec_km = ? WHERE league = ? AND territory_id = ?')
          .run(refreshed, activity.league, pass.territory_id);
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
    conquer(activity.league, pass.territory_id, user.id, reference, atTs);
    return { ...base, result: 'stolen', ...siege, reference_pace_sec_km: reference, shield_until: iso(atTs + SHIELD_MS) };
  }
  return { ...base, result: 'siege_progress', ...siege };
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

    // ---- resto de la API: requiere token
    const user = authUser(req);
    if (!user) return sendJson(res, 401, { error: 'no_autorizado: falta token Bearer válido' });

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
});
