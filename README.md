# ArabaConquista — servidor piloto

Versión mínima y honesta de la especificación Pro: es la **fuente compartida de
verdad** para competir entre usuarios reales (territorios, dueños, asedios y
rankings). La app Android v2 se construye contra este contrato; no cambiar
rutas ni campos sin actualizar la app.

> Estado: desplegado en Render en
> **https://arabaconquista.onrender.com** (repo GitHub
> `endika-araba/arabaconquista`). La integración con **Strava está programada
> y probada con un Strava simulado**, pero aún no funciona en real: faltan
> las credenciales de la app de Strava de Endika, que desde la v8 de la app
> se pegan una sola vez dentro de la propia app (sin tocar Render; pasos
> en `DESPLIEGUE.md`).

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
| `DB_PATH` | `data/arabaconquista.db` (junto al código) | Fichero SQLite de datos (base local; queda aparcada si se activa Turso) |
| `TURSO_URL` | — (sin él, base local) | Dirección de la base duradera en Turso (`libsql://...`). Opcional: si no está, vale la guardada desde la app (tabla `app_config`) |
| `TURSO_TOKEN` | — | Token de acceso de esa base (misma nota) |
| `STRAVA_CLIENT_ID` | — (sin él, Strava desactivado) | Client ID de la app de Strava de Endika. Opcional: si no está, vale el guardado desde la app (tabla `app_config`) |
| `STRAVA_CLIENT_SECRET` | — | Client Secret de esa app (misma nota) |
| `STRAVA_VERIFY_TOKEN` | — | Palabra secreta inventada por Endika para verificar el webhook (misma nota) |
| `STRAVA_REDIRECT_URI` | `https://arabaconquista.onrender.com` | URL pública base del servidor (de ella cuelgan el callback OAuth y el webhook) |
| `SESSION_SECRET` | el Client Secret si no se define | Clave para firmar el `state` del OAuth de Strava |
| `STRAVA_API_BASE` | `https://www.strava.com` | Solo para pruebas: permite apuntar a un Strava simulado |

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
- **Strava** (solo si hay credenciales, por variables `STRAVA_*` o
  guardadas desde la app en `app_config`; si no, `503
  strava_no_configurado` y el resto del servidor funciona igual):
  - `GET /api/strava/config-status` (con sesión) → `{configured,
    can_setup}`. `can_setup` solo es `true` para el primer usuario
    registrado (el dueño) y solo si aún no hay configuración guardada.
  - `POST /api/strava/config` (con sesión, solo si `can_setup`)
    `{client_id, client_secret, verify_token}` → guarda las credenciales
    en `app_config` y dispara la creación de la suscripción de webhook.
    Una vez guardada no se puede sobrescribir por API (`409
    config_ya_guardada`); un segundo usuario recibe `403
    config_no_permitida` y datos mal formados, `400 config_invalida`.
  - `GET /api/strava/connect` (con sesión) → `{url}` de autorización de
    Strava (scope `read,activity:read_all`, `state` firmado con HMAC que
    identifica al usuario y caduca a los 15 min).
  - `GET /api/strava/callback` (público, vuelve Strava) → intercambia el
    código, guarda la conexión y muestra una página HTML simple «Strava
    conectado, ya puedes cerrar» con la atribución «Powered by Strava».
  - `GET /api/strava/status` (con sesión) → `{enabled, connected,
    athlete_name}`.
  - `POST /api/strava/disconnect` (con sesión) → revoca en Strava si puede
    y borra la conexión local.
  - `GET /webhooks/strava` (público) → responde al desafío de Strava
    (`hub.challenge`) si el `hub.verify_token` coincide con el verify
    token configurado; si no, `403`.
  - `POST /webhooks/strava` (público) → responde `200` enseguida y procesa
    en segundo plano (ver la sección Strava).
- **Base de datos duradera (Turso)**: la SQLite local se pierde en cada
  redespliegue de Render gratis. Si hay credenciales de Turso (variables
  `TURSO_URL`/`TURSO_TOKEN` o guardadas desde la app en `app_config`),
  TODAS las tablas viven en Turso (API HTTP `/v2/pipeline`, sin
  dependencias) y la local queda aparcada. Al activarla se crea el
  esquema allí, se copian los datos locales que falten y el cambio es en
  caliente. Endpoints:
  - `GET /api/db/status` (público) → `{configured, users_exist,
    backend}`: lo usa la app para saber si el servidor está configurado
    aunque la sesión guardada ya no valga.
  - `GET /api/db/config-status` (con sesión) → `{configured, can_setup,
    backend}`; `can_setup` solo para el primer usuario (el dueño) y solo
    si Turso aún no está activo.
  - `POST /api/db/config` (con sesión, solo si `can_setup`)
    `{turso_url, turso_token}` → valida conectando, migra, copia y
    activa. Ya activa → `409 db_ya_configurada`; otro usuario → `403
    db_config_no_permitida`; datos malos o base inalcanzable → `400
    config_invalida`.
  - `POST /api/db/restore` (público, SIN sesión) `{turso_url,
    turso_token, strava?}` → restauración del dueño: solo se acepta si
    el servidor está en modo local y no existe NINGÚN usuario registrado
    (`403 restauracion_no_permitida` si hay cuentas; `409
    db_ya_configurada` si ya está activa). Conecta con Turso y, si se
    manda `strava` y la base duradera aún no tiene esa configuración, la
    guarda también. Responde `{ok, configured, users_exist}`.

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

## Strava

Para quien ya corre con Strava (y su reloj vuelca allí), las actividades
entran solas, sin grabar desde la app:

- **Conexión**: el usuario pulsa «Conectar con Strava» en la app → se abre
  la autorización de Strava en el navegador → el servidor guarda en
  `strava_connections` solo lo necesario (id y nombre del atleta y los
  tokens; el access token se refresca solo al caducar). No se guarda nada
  más de su cuenta de Strava.
- **Webhook**: al arrancar, el servidor comprueba si existe la suscripción
  de webhook de su app de Strava apuntando a
  `<URL pública>/webhooks/strava` y la crea si falta (Strava solo permite
  una por app; si hay otra con otra URL, avisa en el log y no la toca).
- **Importación**: en los eventos create/update se descarga la actividad de
  la API de Strava, se decodifica su polyline y se calculan los metros
  dentro de cada territorio (centro+radio, troceando los segmentos en
  ≤ 20 m). El ritmo dentro es el ritmo medio en movimiento de la actividad
  (el tiempo dentro se reparte en proporción a la distancia dentro). La
  actividad se guarda con `source = 'strava'` y pasa por **el mismo motor**
  de conquista que las de la app. Deportes sin liga (nadar, andar…) se
  ignoran; Run/TrailRun cuentan como `run` y Ride/Gravel/MTB/eBike como
  `bike`. Un update reimporta: retira la versión anterior y la vuelve a
  meter.
- **Borrado en Strava**: el evento delete retira la actividad y sus
  pasadas, y cada territorio tocado se **reevalúa repitiendo en orden
  cronológico las pasadas que quedan** con las mismas reglas (así la
  propiedad queda como si esa actividad nunca hubiera contado).
- Eventos de atletas sin conexión en la app: se ignoran.

**Probado** (con `node strava-test.mjs`, contra un Strava simulado local,
sin credenciales reales): desafío del webhook bueno y malo,
auto-suscripción al arrancar, flujo OAuth completo (connect → callback →
conexión guardada y nombre de atleta), importación desde polyline con
pasada en Antezana, conquista con 3 actividades, borrado con reevaluación
a neutral, evento de atleta desconocido ignorado, desconexión con
revocación, y que sin variables `STRAVA_*` el servidor arranca y responde
`503` en lo de Strava sin romperse. La prueba e2e anterior (`e2e.mjs`)
sigue pasando entera.

**No probado** (imposible sin las credenciales reales): el circuito
completo contra el Strava de verdad — crear la app en
strava.com/settings/api, pegar las claves en Render y conectar una cuenta
real. Los pasos exactos para Endika están en `DESPLIEGUE.md`.

## Límites honestos del piloto

- Sin recuperación de contraseña, sin email, sin GPS en el servidor (la app
  calcula las pasadas; el servidor valida coherencia básica, no la ruta).
- SQLite en un fichero: perfecto para el piloto, no para muchos usuarios
  simultáneos ni para despliegues con disco efímero (ver `DESPLIEGUE.md`).
