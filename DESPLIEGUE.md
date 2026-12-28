# Despliegue: estado y pasos pendientes

**Estado real: el servidor SÍ está en línea**, en
**https://arabaconquista.onrender.com** (Render, desde el repo GitHub
`endika-araba/arabaconquista`). Lo que sigue más abajo sobre Render y
GitHub queda como registro de cómo se hizo.

**Lo que falta para jugar «de verdad» sin perder datos** es activar la
**base de datos duradera (Turso)**: se hace una sola vez desde la propia
app (versión 9, en «Jugar con otros» → tarjeta «Base de datos»), sin
tocar Render. Los pasos exactos están en la sección «Base de datos
duradera» de aquí abajo. Y para que Strava funcione de verdad falta
pegar los códigos de Strava, también dentro de la app (sección «Strava»).

## Por qué hace falta una base de datos duradera (explicación honesta)

Render gratis guarda la base de datos del servidor en un fichero local
(SQLite) que **se borra en cada redespliegue**: cada vez que el servidor
se actualiza, las cuentas de los jugadores, los territorios conquistados
y las configuraciones guardadas desaparecen, y todo el mundo tiene que
crear su cuenta otra vez. Ya ha pasado.

La solución sin pagar y sin tocar consolas nuevas: **Turso**
(turso.tech), una base de datos gratuita en internet. El servidor la usa
por su API web: si está configurada, TODAS las tablas viven en Turso y
los redespliegues de Render ya no borran nada. Si no está configurada,
el servidor sigue funcionando con la base local de siempre.

Detalles de cómo queda guardada la configuración:

- Las credenciales de Turso (dirección y token) se pegan **una sola
  vez** dentro de la app, solo puede hacerlo el primer usuario
  registrado (el dueño), y el servidor las guarda en la propia base
  duradera. Al guardarlas, el servidor crea el esquema en Turso, copia
  los datos locales que ya hubiera y empieza a usarla en caliente.
- El móvil del dueño guarda además una copia de la configuración
  (Turso y Strava). Si algún día el servidor arranca con la base local
  vacía (un redespliegue antes de activar Turso, por ejemplo), la app
  muestra el botón **«Restaurar mi servidor»**: reenvía lo guardado y el
  servidor vuelve a conectarse a Turso solo. Si además se hubiera
  perdido la cuenta del dueño, en la pantalla de entrar hay un acceso
  discreto **«Soy el dueño: restaurar»** que hace lo mismo y permite
  recrear la cuenta; el servidor solo acepta esa restauración cuando no
  existe **ningún** usuario registrado.
- Como con Strava, es una **solución de piloto**: los secretos viajan
  por HTTPS y se guardan en la base de datos. Si el proyecto crece, la
  opción «seria» es poner `TURSO_URL` y `TURSO_TOKEN` como variables de
  entorno en Render: el servidor las acepta y tienen prioridad sobre lo
  guardado desde la app.

## Base de datos duradera: los pasos de Endika (desde el móvil, una vez)

### Paso 1: crear tu base en Turso

1. Abre en el navegador del móvil: **turso.tech**
2. Entra con tu cuenta de **GitHub** (la misma de `endika-araba`):
   botón de entrar / «Sign in» → «Continue with GitHub» y acepta.
3. Crea una base de datos nueva («Create Database»): nombre
   `arabaconquista`. Si te pregunta el plan, elige el **gratis**
   («Free» / «Starter» sin pagar). Si alguna pantalla pide tarjeta,
   para y avisa a Muse.
4. Dentro de tu base, busca la opción de crear un **token** de acceso
   («Create Token» / «Generate Token») y cópialo. Apunta también la
   **dirección** de la base (empieza por `libsql://` y se ve en la
   ficha de la base).
5. **No mandes el token por WhatsApp**: se pega solo dentro de la app,
   en el paso 2.

### Paso 2: pegar los dos valores en la app ArabaConquista (v9)

1. Abre la app (versión 9) y entra en **Yo → Jugar con otros**, con tu
   cuenta iniciada (eres el primer usuario registrado, el dueño: solo a
   ti te sale el formulario).
2. En la tarjeta **«Base de datos»** verás dos campos:
   - **Dirección de la base de datos (Turso)**: la que empieza por
     `libsql://` del paso 1.
   - **Token de la base de datos**: el token del paso 1.
3. Pulsa **«Guardar base de datos»**. La app te dirá «Base de datos
   activada: tus datos ya no se borran». A partir de ahí, las cuentas y
   los territorios viven en Turso y los redespliegues ya no los borran.

### Paso 3: avisar a Muse

Cuando lo tengas, di por WhatsApp: **«Base de datos pegada»** y Muse
comprobará que el servidor la ha cogido bien.

## La opción gratuita recomendada: Render (plan gratis)

Render puede alojar este servidor gratis. El plan gratis tiene dos pegas
que hay que conocer:

1. **Se duerme**: si nadie lo usa en un rato, tarda ~1 minuto en despertar
   en la primera visita. Para un piloto vale.
2. **Los datos se borran al reiniciarse**: el plan gratis no guarda el
   fichero de la base de datos local. **Esto ya tiene arreglo sin pagar**:
   la base duradera de Turso (sección de arriba). Sin activarla, usuarios
   y territorios se pierden en cada reinicio.

Otras opciones miradas y descartadas por ahora: Fly.io y Oracle Free Tier
piden tarjeta aunque no cobren; Railway es de prueba temporal.

## El paso que hizo Endika en su día (registro histórico)

Render necesitaba el código en **GitHub**, y la cuenta
(`endika-araba`) y el repositorio (`arabaconquista`) ya están creados y
conectados. El despliegue en Render se hace solo al subir código nuevo
al repositorio. Nada pendiente aquí.

## Arranque manual (por si se aloja en otro sitio)

```bash
PORT=3000 node server.js
# o con Docker:
docker build -t arabaconquista-piloto . && docker run -p 3000:3000 -v arabaconquista-data:/app/data arabaconquista-piloto
```

Variables: `PORT` (defecto 3000), `HOST` (defecto `0.0.0.0`), `DB_PATH`
(defecto `data/arabaconquista.db`). Opcionales: `TURSO_URL` y
`TURSO_TOKEN` (base duradera sin configurarla desde la app; tienen
prioridad), y las de Strava `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`
y `STRAVA_VERIFY_TOKEN` (también con prioridad sobre la app).

## Strava: el único paso que falta (Endika, desde el móvil)

El código de Strava ya está en el servidor y probado con un Strava
simulado. Para encenderlo de verdad solo faltan tus códigos, porque la
app de Strava tiene que ser tuya. **Ya no hay que tocar Render**: desde
la versión 8 de la app, los códigos se pegan una sola vez dentro de la
propia app y el servidor los guarda.

### Paso 1: tu app en Strava (HECHO)

Tu app de Strava ya está creada: **Client ID 313949**, con Website y
Authorization Callback Domain en `arabaconquista.onrender.com`. Nada que
hacer aquí, salvo tener a mano el **Client Secret** (en
**strava.com/settings/api**, pulsa «Mostrar» para verlo). **No lo mandes
por WhatsApp**: se pega solo dentro de la app, en el paso 2.

### Paso 2: pegar los códigos en la app ArabaConquista (v8 o v9)

1. Abre la app y entra en **Yo → Jugar con otros**, con tu cuenta
   iniciada (tu usuario es el primero que se registró, el dueño: solo a
   ti te sale el formulario).
2. En la tarjeta de **Strava** verás el formulario de activación, con
   tres campos:
   - **Client ID de Strava**: `313949`
   - **Client Secret de Strava**: el código largo del paso 1.
   - **Inventa una palabra secreta**: una palabra o frase larga que
     inventes tú (mínimo 8 caracteres). Es una clave que solo conocen tu
     servidor y Strava; no tiene que coincidir con nada que ya tengas.
3. Pulsa **«Guardar y activar Strava»**. La app te dirá «Strava
   activado» y el servidor crea solo la suscripción de avisos con
   Strava.

### Paso 3: conectar tu Strava y avisar a Muse

Con Strava ya activado, en la misma tarjeta pulsa **«Conectar con
Strava»** una vez y acepta la autorización en el navegador. A partir de
ahí, cada salida que suba a tu Strava contará sola en el mapa. Cuando lo
tengas, di por WhatsApp: **«Strava pegado»** y Muse comprobará que el
servidor lo ha cogido bien.

### Notas honestas sobre cómo se guardan los códigos

- Los códigos viajan por HTTPS y el servidor los guarda en su base de
  datos (tabla `app_config`). Es una **solución de piloto**: cómoda y
  suficiente para jugar con amigos, pero si el proyecto crece habrá que
  pasar las credenciales a variables de entorno del servidor (la opción
  «seria»), que el servidor sigue aceptando y tienen prioridad sobre
  las guardadas en la app.
- Una vez guardados, **no se pueden cambiar desde la app** (la API lo
  rechaza a propósito). Para cambiarlos hay que borrar a mano en el
  servidor las filas `strava_client_id`, `strava_client_secret` y
  `strava_verify_token` de la tabla `app_config`, y la app volverá a
  mostrar el formulario al dueño.
- Sin la base duradera de Turso, un reinicio del servidor en Render
  gratis borra también esta configuración. Con Turso activa, vive en la
  base duradera; y aunque algo fallara, el móvil del dueño guarda copia
  y la app ofrece **«Restaurar mi servidor»** (ver la primera sección).
