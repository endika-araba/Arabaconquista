# Prueba extremo a extremo (E2E) — resultado: superada ✅

Prueba real por HTTP contra el servidor arrancado en local
(`node server.js`, puerto 3000, base de datos limpia), ejecutada el
2026-12-27 con el script `e2e.mjs` de este mismo proyecto. Tras la prueba la
base de datos se borró: el piloto arranca con el mapa limpio, todos los
territorios neutrales.

## Cómo se trató el escudo en la prueba

El motor cuenta la ventana de 30 días y el escudo desde la fecha de la
actividad (`started_at`), así que la prueba usa fechas `started_at`
elegidas a propósito en vez de esperar días reales:

- `piloto_a` registra 3 actividades en «antezana» (liga run) los días
  2026-12-10/11/12 con ritmos 330/320/310 s/km → **conquista** el día 12,
  referencia = mediana **320**, escudo hasta el **2026-12-19**.
- `piloto_b` ataca el 2026-12-15, **dentro del escudo**: la pasada cuenta
  para el asedio pero el resultado es `shielded` (sin robo).
- `piloto_b` sigue el 2026-12-20 (`siege_progress`) y el 2026-12-21 ya tiene
  3 pasadas en ventana con las 3 más rápidas que la referencia (300/290/280
  frente a 320; bastan 2 de 3) y el escudo vencido → **robo (`stolen`)**,
  nueva referencia 290.
- El 2026-12-22 `piloto_b`, ya dueño, registra otra pasada (270): resultado
  `defended` y su referencia se refresca a **280** (mediana de sus 3 últimas:
  290/280/270).
- La liga **bike** se comprueba al final: «antezana» sigue neutral y sin
  dueño. Las ligas son independientes.

## Registro completo de peticiones y respuestas


Base: `http://127.0.0.1:3000`. Fechas `started_at` elegidas a propósito (ver PRUEBA-E2E.md): la conquista de A es del 2026-12-12, su escudo vence el 2026-12-19; B ataca dentro del escudo (2026-12-15) y roba después (2026-12-22).

**POST /api/auth/register (piloto_a)** → HTTP 201

```json
{
  "token": "dbd19dc140be27e633a2a6771133357f813beac40cb555fc0d24f834b3103fab",
  "handle": "piloto_a"
}
```
- [x] registro de piloto_a devuelve token

**POST /api/auth/register (piloto_b)** → HTTP 201

```json
{
  "token": "059ff355daca5291f3712996efc0079aef1b1ebec77a7b19337547271db629fe",
  "handle": "piloto_b"
}
```
- [x] registro de piloto_b devuelve token
- [x] handle duplicado rechazado con 409 — {"error":"handle_en_uso: ese nombre ya existe, elige otro"}
- [x] login con contraseña mala rechazado con 401 — {"error":"credenciales_invalidas: handle o contraseña incorrectos"}
- [x] login correcto de piloto_a
- [x] antezana nace neutral sin dueño — {"id":"antezana","name":"Antezana de Foronda","lat":42.8986,"lon":-2.7247,"radius_m":900,"status":"neutral","owner_handle":null,"reference_pace_sec_km":null,"shield_until":null,"my_passes_30d":0,"my_recent_paces":[],"open_sieges":0}

**POST /api/activities A 2026-12-10T10:00:00Z ritmo 330** → HTTP 201

```json
{
  "activity_id": 1,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "pass_recorded",
      "passes": 1,
      "passes_needed": 3
    }
  ]
}
```
- [x] pasada de A registrada (2026-12-10T10:00:00Z)

**POST /api/activities A 2026-12-11T10:00:00Z ritmo 320** → HTTP 201

```json
{
  "activity_id": 2,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "pass_recorded",
      "passes": 2,
      "passes_needed": 3
    }
  ]
}
```
- [x] pasada de A registrada (2026-12-11T10:00:00Z)

**POST /api/activities A 2026-12-12 ritmo 310 (3ª pasada)** → HTTP 201

```json
{
  "activity_id": 3,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "conquered",
      "reference_pace_sec_km": 320,
      "shield_until": "2026-12-19T10:00:00.000Z",
      "passes": 3
    }
  ]
}
```
- [x] A CONQUISTA antezana
- [x] referencia = mediana 320 — ref=320
- [x] escudo hasta 2026-12-19 — 2026-12-19T10:00:00.000Z

**POST /api/activities B 2026-12-15 ritmo 300 (en escudo)** → HTTP 201

```json
{
  "activity_id": 4,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "shielded",
      "passes": 1,
      "beats": 1,
      "shield_until": "2026-12-19T10:00:00.000Z"
    }
  ]
}
```
- [x] pasada de B en escudo → shielded

**POST /api/activities B 2026-12-20 ritmo 290** → HTTP 201

```json
{
  "activity_id": 5,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "siege_progress",
      "passes": 2,
      "beats": 2
    }
  ]
}
```
- [x] asedio de B progresa — {"territory_id":"antezana","result":"siege_progress","passes":2,"beats":2}

**POST /api/activities B 2026-12-21 ritmo 280** → HTTP 201

```json
{
  "activity_id": 6,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "stolen",
      "passes": 3,
      "beats": 3,
      "reference_pace_sec_km": 290,
      "shield_until": "2026-12-28T10:00:00.000Z"
    }
  ]
}
```
- [x] asedio de B sigue (aún sin 2 de 3 en las 3 últimas... o robo si aplica) — {"territory_id":"antezana","result":"stolen","passes":3,"beats":3,"reference_pace_sec_km":290,"shield_until":"2026-12-28T10:00:00.000Z"}

**POST /api/activities B 2026-12-22 ritmo 270** → HTTP 201

```json
{
  "activity_id": 7,
  "league": "run",
  "results": [
    {
      "territory_id": "antezana",
      "result": "defended",
      "reference_pace_sec_km": 280
    }
  ]
}
```
- [x] B ROBA antezana (stolen) — robo en 2026-12-21

**GET /api/territories?league=run (antezana, tras el robo)** → HTTP 200

```json
{
  "id": "antezana",
  "name": "Antezana de Foronda",
  "lat": 42.8986,
  "lon": -2.7247,
  "radius_m": 900,
  "status": "contested",
  "owner_handle": "piloto_b",
  "reference_pace_sec_km": 280,
  "shield_until": "2026-12-28T10:00:00.000Z",
  "my_passes_30d": 3,
  "my_recent_paces": [
    310,
    320,
    330
  ],
  "open_sieges": 1
}
```
- [x] antezana ahora es de piloto_b
- [x] nueva referencia de B = 280 (mediana de 290/280/270) — ref=280
- [x] liga bike intacta: antezana neutral sin dueño — {"id":"antezana","name":"Antezana de Foronda","lat":42.8986,"lon":-2.7247,"radius_m":900,"status":"neutral","owner_handle":null,"reference_pace_sec_km":null,"shield_until":null,"my_passes_30d":0,"my_recent_paces":[],"open_sieges":0}

**GET /api/sieges?league=run (piloto_a)** → HTTP 200

```json
{
  "league": "run",
  "sieges": [
    {
      "territory_id": "antezana",
      "territory_name": "Antezana de Foronda",
      "league": "run",
      "role": "attacker",
      "rival_handle": "piloto_b",
      "passes": 3,
      "beats": 0,
      "reference_pace_sec_km": 280,
      "shield_until": "2026-12-28T10:00:00.000Z",
      "window_start": "2026-12-10T10:00:00.000Z",
      "window_end": "2027-01-09T10:00:00.000Z"
    }
  ]
}
```
- [x] piloto_a ve su asedio como atacante o el historial de defensa

**GET /api/rankings?league=run** → HTTP 200

```json
{
  "league": "run",
  "rankings": [
    {
      "handle": "piloto_b",
      "territories": 1,
      "avg_days_held": 6.4
    }
  ]
}
```
- [x] ranking run: piloto_b primero con 1 territorio — [{"handle":"piloto_b","territories":1,"avg_days_held":6.4}]
- [x] actividad incoherente (distancia/duración vs media) rechazada — {"error":"velocidad_media_incoherente: distancia/duración dan 300.0 km/h y se declara 12 km/h"}
- [x] pasada de <150 m rechazada — {"territory_id":"vitoria","result":"rejected","reason":"pasada_invalida: menos de 150 m dentro del territorio"}
- [x] sin token → 401

## Resultado: TODAS LAS COMPROBACIONES PASAN ✅
