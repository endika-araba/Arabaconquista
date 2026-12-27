// Prueba extremo a extremo del piloto ArabaConquista.
// Uso: node e2e.mjs [baseUrl]   (defecto http://127.0.0.1:3000)
// Imprime un registro en Markdown de peticiones y respuestas clave.
const BASE = process.argv[2] || 'http://127.0.0.1:3000';
const out = [];
const log = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let failures = 0;
const check = (name, cond, extra = '') => {
  log(`- [${cond ? 'x' : ' '}] ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
};

async function call(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
const show = (label, r) => log(`\n**${label}** → HTTP ${r.status}\n\n\`\`\`json\n${JSON.stringify(r.json, null, 2)}\n\`\`\``);

// Actividad de running coherente: 5 km en 25 min = 12 km/h de media, máx 18.
const runActivity = (started_at, pace) => ({
  league: 'run', started_at, duration_sec: 1500, distance_m: 5000,
  avg_speed_kmh: 12, max_speed_kmh: 18,
  passes: [{ territory_id: 'antezana', meters_inside: 500, pace_sec_km: pace }],
});

log('# Registro de la prueba E2E');
log(`\nBase: \`${BASE}\`. Fechas \`started_at\` elegidas a propósito (ver PRUEBA-E2E.md): la conquista de A es del 2026-12-12, su escudo vence el 2026-12-19; B ataca dentro del escudo (2026-12-15) y roba después (2026-12-22).`);

// 1) Registro y login
const regA = await call('POST', '/api/auth/register', { body: { handle: 'piloto_a', password: 'piloto123' } });
show('POST /api/auth/register (piloto_a)', regA);
check('registro de piloto_a devuelve token', regA.status === 201 && !!regA.json.token);
const regB = await call('POST', '/api/auth/register', { body: { handle: 'piloto_b', password: 'piloto123' } });
show('POST /api/auth/register (piloto_b)', regB);
check('registro de piloto_b devuelve token', regB.status === 201 && !!regB.json.token);
const dup = await call('POST', '/api/auth/register', { body: { handle: 'piloto_a', password: 'otra1234' } });
check('handle duplicado rechazado con 409', dup.status === 409, JSON.stringify(dup.json));
const badLogin = await call('POST', '/api/auth/login', { body: { handle: 'piloto_a', password: 'malamal1' } });
check('login con contraseña mala rechazado con 401', badLogin.status === 401, JSON.stringify(badLogin.json));
const loginA = await call('POST', '/api/auth/login', { body: { handle: 'piloto_a', password: 'piloto123' } });
check('login correcto de piloto_a', loginA.status === 200 && !!loginA.json.token);
const A = regA.json.token, B = regB.json.token;

// Estado inicial: antezana neutral en run
const t0 = await call('GET', '/api/territories?league=run', { token: A });
const ant0 = t0.json.territories.find(t => t.id === 'antezana');
check('antezana nace neutral sin dueño', ant0.status === 'neutral' && ant0.owner_handle === null, JSON.stringify(ant0));

// 2) A conquista antezana (run): 3 pasadas, ritmos 330/320/310 → mediana 320
for (const [fecha, pace] of [['2026-12-10T10:00:00Z', 330], ['2026-12-11T10:00:00Z', 320]]) {
  const r = await call('POST', '/api/activities', { token: A, body: runActivity(fecha, pace) });
  show(`POST /api/activities A ${fecha} ritmo ${pace}`, r);
  check(`pasada de A registrada (${fecha})`, r.json.results?.[0]?.result === 'pass_recorded');
}
const conq = await call('POST', '/api/activities', { token: A, body: runActivity('2026-12-12T10:00:00Z', 310) });
show('POST /api/activities A 2026-12-12 ritmo 310 (3ª pasada)', conq);
check('A CONQUISTA antezana', conq.json.results?.[0]?.result === 'conquered');
check('referencia = mediana 320', conq.json.results?.[0]?.reference_pace_sec_km === 320, `ref=${conq.json.results?.[0]?.reference_pace_sec_km}`);
check('escudo hasta 2026-12-19', (conq.json.results?.[0]?.shield_until || '').startsWith('2026-12-19'), conq.json.results?.[0]?.shield_until);

// 3) B ataca dentro del escudo (2026-12-15): cuenta pero no roba
const sh = await call('POST', '/api/activities', { token: B, body: runActivity('2026-12-15T10:00:00Z', 300) });
show('POST /api/activities B 2026-12-15 ritmo 300 (en escudo)', sh);
check('pasada de B en escudo → shielded', sh.json.results?.[0]?.result === 'shielded');

// 4) B sigue tras el escudo y roba: 2026-12-20 (290), 2026-12-21 (280) → siege_progress; 2026-12-22 (270) → stolen
const s1 = await call('POST', '/api/activities', { token: B, body: runActivity('2026-12-20T10:00:00Z', 290) });
show('POST /api/activities B 2026-12-20 ritmo 290', s1);
check('asedio de B progresa', s1.json.results?.[0]?.result === 'siege_progress', JSON.stringify(s1.json.results?.[0]));
const s2 = await call('POST', '/api/activities', { token: B, body: runActivity('2026-12-21T10:00:00Z', 280) });
show('POST /api/activities B 2026-12-21 ritmo 280', s2);
check('asedio de B sigue (aún sin 2 de 3 en las 3 últimas... o robo si aplica)', ['siege_progress', 'stolen'].includes(s2.json.results?.[0]?.result), JSON.stringify(s2.json.results?.[0]));
const s3 = await call('POST', '/api/activities', { token: B, body: runActivity('2026-12-22T10:00:00Z', 270) });
show('POST /api/activities B 2026-12-22 ritmo 270', s3);
const stolenAt = s3.json.results?.[0]?.result === 'stolen' ? '2026-12-22' : (s2.json.results?.[0]?.result === 'stolen' ? '2026-12-21' : null);
check('B ROBA antezana (stolen)', !!stolenAt, `robo en ${stolenAt}`);

// Estado tras el robo
const t1 = await call('GET', '/api/territories?league=run', { token: A });
const ant1 = t1.json.territories.find(t => t.id === 'antezana');
show('GET /api/territories?league=run (antezana, tras el robo)', { status: t1.status, json: ant1 });
check('antezana ahora es de piloto_b', ant1.owner_handle === 'piloto_b');
check('nueva referencia de B = 280 (mediana de 290/280/270)', ant1.reference_pace_sec_km === 280, `ref=${ant1.reference_pace_sec_km}`);

// 5) Liga bike intacta
const tb = await call('GET', '/api/territories?league=bike', { token: A });
const antBike = tb.json.territories.find(t => t.id === 'antezana');
check('liga bike intacta: antezana neutral sin dueño', antBike.status === 'neutral' && antBike.owner_handle === null, JSON.stringify(antBike));

// 6) Asedios y rankings
const siegesA = await call('GET', '/api/sieges?league=run', { token: A });
show('GET /api/sieges?league=run (piloto_a)', siegesA);
check('piloto_a ve su asedio como atacante o el historial de defensa', Array.isArray(siegesA.json.sieges));
const rank = await call('GET', '/api/rankings?league=run', { token: B });
show('GET /api/rankings?league=run', rank);
check('ranking run: piloto_b primero con 1 territorio', rank.json.rankings?.[0]?.handle === 'piloto_b' && rank.json.rankings?.[0]?.territories === 1, JSON.stringify(rank.json.rankings));

// 7) Validaciones
const badAct = await call('POST', '/api/activities', { token: A, body: { league: 'run', started_at: '2026-12-23T10:00:00Z', duration_sec: 60, distance_m: 5000, avg_speed_kmh: 12, max_speed_kmh: 18, passes: [] } });
check('actividad incoherente (distancia/duración vs media) rechazada', badAct.status === 400, JSON.stringify(badAct.json));
const shortPass = await call('POST', '/api/activities', { token: A, body: { league: 'run', started_at: '2026-12-23T10:00:00Z', duration_sec: 1500, distance_m: 5000, avg_speed_kmh: 12, max_speed_kmh: 18, passes: [{ territory_id: 'vitoria', meters_inside: 100, pace_sec_km: 300 }] } });
check('pasada de <150 m rechazada', shortPass.json.results?.[0]?.result === 'rejected', JSON.stringify(shortPass.json.results?.[0]));
const noAuth = await call('GET', '/api/territories?league=run', {});
check('sin token → 401', noAuth.status === 401);

log(`\n## Resultado: ${failures === 0 ? 'TODAS LAS COMPROBACIONES PASAN ✅' : `${failures} COMPROBACIÓN(ES) FALLAN ❌`}`);
process.exit(failures ? 1 : 0);
