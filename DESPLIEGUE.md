# Despliegue: qué falta para ponerlo en línea

**Estado real: el servidor NO está en línea.** Corre en local en el ordenador
de Muse. No se ha creado ninguna cuenta ni se ha pagado nada.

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
