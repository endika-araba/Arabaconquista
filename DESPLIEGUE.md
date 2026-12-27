# Despliegue: estado y pasos pendientes

**Estado real: el servidor SÍ está en línea**, en
**https://arabaconquista.onrender.com** (Render, desde el repo GitHub
`endika-araba/arabaconquista`). Lo que sigue más abajo sobre Render y
GitHub queda como registro de cómo se hizo.

**Lo único que falta para que Strava funcione de verdad** son dos pasos
cortos de Endika (sección «Strava» al final): crear su app en Strava y
pegar tres claves en Render. El código ya está listo y probado con un
Strava simulado.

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

## Strava: los dos pasos que faltan (Endika, desde el móvil)

El código de Strava ya está en el servidor y probado con un Strava
simulado. Para encenderlo de verdad solo faltan tus claves, porque la app
de Strava tiene que ser tuya. Son dos pasos, unos 5 minutos en total, y no
hay que pagar nada.

### Paso 1: crear tu app en Strava

1. En el navegador del móvil entra en **strava.com/settings/api** e inicia
   sesión con tu cuenta de Strava de siempre.
2. Rellena el formulario de crear aplicación:
   - **Application Name**: `ArabaConquista`
   - **Category**: elige la que salga parecida a «Juegos» o «Social» (si
     dudas, la primera opción vale).
   - **Website**: `arabaconquista.onrender.com`
   - **Authorization Callback Domain**: `arabaconquista.onrender.com`
     (solo el dominio, sin `https://` ni nada detrás).
   - Marca la casilla de que aceptas las normas y pulsa **Create**.
3. Strava te mostrará tu app con dos datos: **Client ID** (un número) y
   **Client Secret** (una clave larga; pulsa «Show» para verla). Déjalos a
   mano para el paso 2. **No los mandes por WhatsApp**: se pegan solo en
   Render, en el paso siguiente.

### Paso 2: pegar las claves en Render

1. Entra en **render.com**, inicia sesión y abre tu servicio
   **arabaconquista**.
2. En el menú del servicio, entra en **Environment**.
3. Añade estas tres variables, una a una, con **Add Environment Variable**:
   - `STRAVA_CLIENT_ID` → el número del paso 1.
   - `STRAVA_CLIENT_SECRET` → la clave larga del paso 1.
   - `STRAVA_VERIFY_TOKEN` → **inventa tú una palabra o frase secreta**
     (larga, como una contraseña más; vale por ejemplo varias palabras
     juntas sin espacios). Es una clave que solo conocen tu servidor y
     Strava; no tiene que coincidir con nada que ya tengas.
4. Pulsa **Save Changes**. Render reiniciará el servidor solo; al arrancar,
   él mismo crea la suscripción de avisos con Strava (queda registrado en
   el log del servicio, en **Logs**: busca «Strava: suscripción de webhook
   creada»).

### Paso 3: avisar a Muse

Cuando esté guardado, di por WhatsApp: **«Strava pegado»**. Muse
comprobará que el servidor ve las claves, y con la nueva versión de la app
solo tendrás que entrar en «Jugar con otros» y pulsar **«Conectar con
Strava»** una vez. A partir de ahí, cada salida que suba a tu Strava
contará sola en el mapa.
