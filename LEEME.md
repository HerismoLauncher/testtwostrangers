# Dos Extraños: versión pública

## Variables de entorno (obligatorias)
| Variable | Qué es |
|---|---|
| `ADMIN_PASSWORD` | Contraseña del panel `/admin`. Si no la defines, el panel queda apagado. Usa una larga. |
| `SALT` | Texto largo y aleatorio. Se usa para guardar las IP como códigos, no en claro. |
| `TRUST_HOPS` | Opcional. Proxies delante del servidor: `1` en Render (por defecto), `2` si pones Cloudflare delante. |
| `DATA_DIR` | Opcional. Carpeta donde se guarda `data.json` (reportes, suspensiones, filtros). Apúntala a un disco persistente. |

## Probar en tu PC
    npm install
    # Windows (PowerShell):  $env:ADMIN_PASSWORD="mi-clave-larga"; $env:SALT="texto-aleatorio"; npm start
    # Mac/Linux:             ADMIN_PASSWORD=mi-clave-larga SALT=texto-aleatorio npm start
Chat: http://localhost:3000   Panel: http://localhost:3000/admin

## Publicarlo en internet (ejemplo con Render)
1. Sube esta carpeta a un repositorio de GitHub (el `.gitignore` ya excluye `node_modules` y `data.json`).
2. En render.com: New > Web Service > elige el repositorio.
3. Build Command: `npm install`   Start Command: `npm start`
4. En Environment agrega `ADMIN_PASSWORD` y `SALT`.
5. Deploy. Te da una dirección https://tu-app.onrender.com: esa es la página pública, y /admin es tu panel.
Notas: el plan gratis se duerme tras un rato sin visitas (la primera carga tarda), y su disco se borra al reiniciar, así que reportes y suspensiones se pierden. Para uso real usa un plan pago con disco persistente (y pon `DATA_DIR` en esa ruta) o un VPS.
Los WebSockets funcionan por https sin cambios. Un dominio propio es opcional.

## Qué incluye la moderación
- Entrada solo para mayores de 18 (aceptan las normas una vez).
- Botón Reportar: guarda los últimos 30 mensajes de esa conversación para revisarlos.
- Suspensión automática de 24 h con 3 reportes de personas distintas en un día.
- Panel: estadísticas en vivo, reportes con conversación, suspender (1 h, 24 h, 7 días, permanente), quitar suspensiones, filtro de palabras, bloqueo de enlaces y anuncios a todos los conectados.
- Límites: velocidad de mensajes, mensajes repetidos, máximo de conexiones por IP, intentos de login limitados.

## Límites que debes conocer
- Las suspensiones son por IP: afectan a todos los que comparten esa conexión (casa, colegio, datos móviles). Usa suspensiones cortas salvo casos graves.
- Una IP no identifica a una persona; un VPN la evita. Esto reduce el abuso, no lo elimina.
- No hay revisión de imágenes porque el chat es solo texto, a propósito.
- Revisa las leyes de tu país sobre datos personales y plataformas con desconocidos, y publica unas normas de uso y una política de privacidad.
