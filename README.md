# ArabaConquista — servidor piloto

Versión mínima y honesta de la especificación Pro: es la **fuente compartida de
verdad** para competir entre usuarios reales (territorios, dueños, asedios y
rankings). La app Android v2 se construye contra este contrato; no cambiar
rutas ni campos sin actualizar la app.

> Estado: corre **en local** en el VM. Todavía **no está en línea** (ver
> `DESPLIEGUE.md` para el paso que falta).

## Stack elegido y por qué

- **Node.js 24 con cero dependencias** (solo módulos nativos):
  - `node:http` para el servidor.
  - `node:crypto` (`scrypt`) para el hash de contraseñas y tokens de sesión
    aleatorios opacos.
  - `node:sqlite` (`DatabaseSync`, disponible y verificado en el Node
    v24.22.1 de este VM) para persistencia en un solo fichero.
- Por qué: nada que instalar (`npm install` innecesario), nada que se rompa
  por dependencias, arranque instantáneo y despliegue trivial (un fichero JS
  + la base de datos). Para un piloto con pocos usuarios es lo más robusto y
  simple. Si algún día hace falta escalar, el contrato API no cambia y solo
  se sustituiría la capa de datos.

## Arranque

```bash
node server.js          # o: npm start
```

Variables de entorno:

| Variable  | Defecto                              | Qué es                     |
|-----------|--------------------------------------|----------------------------|
| `PORT`    | `3000`                               | Puerto de escucha          |
| `HOST`    | `0.0.0.0`                            | Interfaz de escucha        |
| `DB_PATH` | `data/arabaconquista.db` (junto al código) | Fichero SQLite de datos |

Con Docker:

```bash
docker build -t arabaconquista-piloto .
docker run -p 3000:3000 -v arabaconquista-data:/app/data arabaconquista-piloto
```

## Contrato API

Base `/api`, JSON. Salvo registro/login, todo requiere
`Authorization: Bearer <token>`.

- `POST /api/auth/register` `{handle, password}` → `201 {token, handle}`.
  Handle único, 3–30 caracteres sin espacios. Errores: `409 handle_en_uso`,
  `400 handle_invalido` / `password_invalida` (mínimo 6).
- `POST /api/auth/login` `{handle, password}` → `{token, handle}`;
  `401 credenciales_invalidas` si falla.
- `GET /api/territories?league=run|bike` → `{league, territories: [...]}` con
  `id, name, lat, lon, radius_m, status (neutral|owned|contested),
  owner_handle, reference_pace_sec_km, shield_until, my_passes_30d,
  my_recent_paces, open_sieges` (asedios abiertos = atacantes distintos con
  pasadas en ventana contra ese territorio).
- `POST /api/activities` `{league, started_at (ISO), duration_sec,
  distance_m, avg_speed_kmh, max_speed_kmh, passes: [{territory_id,
  meters_inside, pace_sec_km}]}` → `201 {activity_id, league, results}`.
  Cada resultado es uno de: `pass_recorded`, `conquered`,
  `siege_progress {passes, beats}`, `stolen`, `defended`, `shielded`,
  `rejected` (con `reason`). La actividad entera se rechaza con `400` si es
  incoherente (la media declarada no cuadra con distancia/duración, la máxima
  es menor que la media, o las velocidades no son plausibles: run media máx
  30 km/h y punta 45; bike media máx 90 km/h y punta 120).
- `GET /api/sieges?league=run|bike` → asedios en los que participa el usuario:
  `role: attacker` (los que ataca) y `role: defender` (los que sufre), con
  territorio, `rival_handle`, `passes`, `beats`, ritmo de referencia, escudo
  y ventana (`window_start`/`window_end`).
- `GET /api/rankings?league=run|bike` → `{handle, territories,
  avg_days_held}` ordenado por territorios controlados en esa liga.

## Motor (reglas oficiales; ligas run y bike totalmente separadas)

- Pasada válida: `meters_inside ≥ 150` dentro de una actividad aceptada.
- Ventana rodante de 30 días, contada desde la fecha de la actividad
  (`started_at`).
- **Neutral**: 3 pasadas válidas del mismo usuario en 30 días → conquista.
  Referencia = mediana de sus 3 últimas pasadas. Escudo de 7 días.
- **De otro**: asedio con las pasadas en ventana. Robo cuando entre las 3
  últimas pasadas del atacante al menos 2 baten (`pace_sec_km` menor) la
  referencia del defensor → nuevo dueño, nueva referencia = mediana de las
  3 del atacante, escudo de 7 días. En escudo las pasadas cuentan para el
  asedio pero el robo no se ejecuta: resultado `shielded`.
- **Defensa**: si el dueño registra pasadas, su referencia baja a
  `min(actual, mediana de sus 3 últimas pasadas)`.
- Se persisten actividades, pasadas, propiedad actual e historial de
  propiedad (de ahí sale `avg_days_held`).

Territorios semilla: los 10 fijos de la especificación del piloto
(Antezana, Arrazua-Ubarrundia, Elburgo, Alegría-Dulantzi, Iruraiz-Gauna,
Salvatierra/Agurain, Vitoria-Gasteiz centro, Nanclares, Mendoza, Armentia).
Todos nacen **neutrales, sin dueño**: mapa limpio para usuarios reales.

## Prueba extremo a extremo

`PRUEBA-E2E.md` guarda el registro completo (peticiones y respuestas reales)
de la prueba local: conquista de Antezana por `piloto_a`, pasada de
`piloto_b` bloqueada por el escudo, asedio y robo tras vencer el escudo, y
liga bike intacta. Se puede repetir con el servidor arrancado:

```bash
node e2e.mjs            # usa una BD limpia: borra data/ antes si hace falta
```

## Límites honestos del piloto

- Sin recuperación de contraseña, sin email, sin GPS en el servidor (la app
  calcula las pasadas; el servidor valida coherencia básica, no la ruta).
- SQLite en un fichero: perfecto para el piloto, no para muchos usuarios
  simultáneos ni para despliegues con disco efímero (ver `DESPLIEGUE.md`).
