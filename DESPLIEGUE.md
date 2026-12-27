# Despliegue: estado y pasos pendientes

**Estado real: el servidor SÍ está en línea**, en
**https://arabaconquista.onrender.com** (Render, desde el repo GitHub
`endika-araba/arabaconquista`). Lo que sigue más abajo sobre Render y
GitHub queda como registro de cómo se hizo.

**Lo único que falta para que Strava funcione de verdad** es que Endika
pegue sus códigos de Strava **dentro de la propia app** (versión 8, en
«Jugar con otros»): su app de Strava ya está creada (Client ID 313949) y
ya NO hay que tocar Render para esto. El código está listo y probado con
un Strava simulado, incluida la configuración desde la app.

## La opción gratuita recomendada: Render (plan gratis)

Render puede alojar este servidor gratis. El plan gratis tiene dos pegas
que hay que conocer:

1. **Se duerme**: si nadie lo usa en un rato, tarda ~1 minuto en despertar
   en la primera visita. Para un piloto vale.
2. **Los datos se borran al reiniciarse**: el plan gratis no guarda el
   fichero de la base de datos, así que usuarios y territorios conquistados
   se perderían en cada reinicio. Para probar con amigos vale; para jugar
   «de verdad» habría que pasar al disco de pago de Render (desde ~1 €/mes)
   o mover la base de datos a un sitio gratuito persistente (p. ej. Neon).
   Eso se decide después, con el piloto ya probado.

Otras opciones miradas y descartadas por ahora: Fly.io y Oracle Free Tier
piden tarjeta aunque no cobren; Railway es de prueba temporal.

## El paso que tiene que hacer Endika (desde el móvil, ~10 minutos)

Render necesita el código en **GitHub** (una web gratuita donde se guarda el
código). Muse no puede crear cuentas a tu nombre, así que este paso es tuyo.
Cuando lo tengas, Muse te guía con el despliegue en Render en el momento.

### Paso 1: crear tu cuenta de GitHub

1. Abre en el navegador del móvil: **github.com**
2. Toca **Sign up**.
3. Escribe tu correo (**endtorre@gmail.com**), inventa una contraseña y un
   nombre de usuario (por ejemplo `endika1511`).
4. Te llegará un código al correo: cópialo y pégalo donde te lo pide.
5. Si te pregunta el plan, elige **Free** (gratis). Si te ofrece cosas de
   pago, toca **Skip** / saltar.

### Paso 2: avisar a Muse

Cuando tengas la cuenta creada, di por WhatsApp: **«GitHub listo»** y el
**nombre de usuario** que elegiste.

A partir de ahí Muse te dice los siguientes toques exactos (crear el
repositorio `arabaconquista-piloto`, subir los ficheros que ya están
preparados y conectar Render), y comprueba que el servidor queda en línea
antes de darlo por bueno. No pagues nada en ningún paso: si alguna pantalla
pide tarjeta, para y avisa a Muse.

## Arranque manual (por si se aloja en otro sitio)

```bash
PORT=3000 node server.js
# o con Docker:
docker build -t arabaconquista-piloto . && docker run -p 3000:3000 -v arabaconquista-data:/app/data arabaconquista-piloto
```

Variables: `PORT` (defecto 3000), `HOST` (defecto `0.0.0.0`), `DB_PATH`
(defecto `data/arabaconquista.db`).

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

### Paso 2: pegar los códigos en la app ArabaConquista (v8)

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
  datos SQLite (tabla `app_config`). Es una **solución de piloto**:
  cómoda y suficiente para jugar con amigos, pero si el proyecto crece
  habrá que pasar las credenciales a variables de entorno del servidor
  (la opción «seria»), que el servidor sigue aceptando y tienen
  prioridad sobre las guardadas en la app.
- Una vez guardados, **no se pueden cambiar desde la app** (la API lo
  rechaza a propósito). Para cambiarlos hay que borrar a mano en el
  servidor las filas `strava_client_id`, `strava_client_secret` y
  `strava_verify_token` de la tabla `app_config`, y la app volverá a
  mostrar el formulario al dueño.
- Recuerda la pega del plan gratis de Render: si el servidor se
  reinicia, la base de datos se pierde y habría que pegar los códigos
  otra vez (y volver a crear las cuentas). Es el límite ya conocido del
  piloto gratuito.
