# Cents en un servidor o NAS

[English](README.md) · [Probar la demo pública](https://cents.regiatlas.com/)

Elige un método para la primera instalación. Ambos usan un contenedor Linux
(AMD64 o ARM64), Docker Compose v2.12+ con `up --wait` y dos volúmenes persistentes.
Usa un servidor de confianza. El alta solo se abre en la interfaz local del
servidor. Para entrar por primera vez necesitas acceso SSH.

## Desde tu ordenador

En tu ordenador necesitas un intérprete de comandos POSIX y OpenSSH.
Tu usuario del servidor debe poder ejecutar Docker, Compose, curl y sha256sum
sin sudo. Sustituye `user@server` por tu usuario y servidor o por un alias SSH.

```sh
curl -fsSLo cents-install.sh https://github.com/alexregii/cents-finance/releases/download/v0.1.0/install.sh &&
sh cents-install.sh user@server
```

[El instalador](install.sh) descarga la configuración de la versión publicada
en `~/cents-finance` del servidor, comprueba su integridad, espera a que Cents
esté listo y abre un túnel SSH. Puede pedirte que te identifiques dos veces.
Si el puerto 8080 está ocupado en alguno de los equipos, usa
`CENTS_PORT=9080 sh cents-install.sh user@server` la primera vez. Si ya existe
la carpeta, el contenedor o algún volumen del proyecto, el instalador se detiene.

Abre [localhost:8080](http://localhost:8080) en tu ordenador, ajusta el puerto
si hace falta y crea la cuenta propietaria. Ctrl+C cierra el túnel. Para volver
a entrar, usa el comando SSH que muestra el instalador. Si falla la descarga
o el arranque, revisa los archivos de la carpeta del servidor. Consulta
`docker compose logs app` allí y ejecuta `docker compose up -d --wait`
tras solucionar el problema. Conserva los dos volúmenes.

## Desde un NAS o un panel de Docker

Copia la [plantilla YAML](compose.yaml) en un proyecto nuevo llamado
`cents-finance` con Docker Compose. Antes de desplegar, comprueba que el editor
conserva `127.0.0.1:8080:8080`, los volúmenes en `/app/state` y `/app/keys` y el identificador
SHA-256 de la imagen. Si los altera, usa el instalador por SSH.

| Plataforma | Dónde pegar la plantilla |
| --- | --- |
| [Portainer](https://docs.portainer.io/user/docker/stacks/add) | Stacks → Add stack → Web editor |
| [Synology](https://kb.synology.com/en-global/DSM/help/ContainerManager/docker_project) | Container Manager → Proyecto → Crear. Elige una carpeta vacía y pega el YAML. |
| [TrueNAS](https://apps.truenas.com/managing-apps/installing-custom-apps/) | Apps → Discover Apps → menú → Install via YAML en versiones con Docker |
| [CasaOS](https://github.com/IceWhaleTech/CasaOS-AppStore/blob/main/docs/specs/compose-and-x-casaos.md) | Custom Install → Import. Revisa la dirección del puerto tras importar. |
| Unraid | Usa el editor de proyectos del complemento Compose Manager o Portainer. El editor nativo de plantillas de Docker usa otro formato. |

La importación es manual. Hemos probado la configuración de Compose en Linux.
Los menús pueden variar según la versión del panel. Para [crear tu cuenta](http://localhost:8080),
abre este túnel desde tu ordenador. El acceso directo del NAS no llega al puerto local.

```sh
ssh -N -L 127.0.0.1:8080:127.0.0.1:8080 user@server
```

## Desde el móvil

Crea primero tu cuenta en el ordenador, directamente o con el túnel SSH
anterior. En el móvil, `localhost` apunta al teléfono. Necesitas una dirección
HTTPS que te lleve al servidor. Elige una de las opciones siguientes.

### Acceso privado con Tailscale Serve

[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
funciona tanto con datos móviles como con Wi-Fi sin abrir puertos en el
router. Evita `tailscale funnel` porque publicaría el servicio en internet.

1. [Instala Tailscale](https://tailscale.com/download) en el móvil y en el
   equipo que ejecuta Docker. Conecta ambos a la misma red de Tailscale y
   limita el acceso a tus dispositivos. Serve debe poder llegar al puerto
   local de Cents desde ese equipo.
2. En la consola de Tailscale, activa MagicDNS y los
   [certificados HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates).
   El nombre DNS del servidor aparecerá en registros públicos de certificados.
   Usa un nombre que no revele información privada.
3. Copia el nombre DNS completo del servidor desde la lista de dispositivos.
   Ejecuta `tailscale serve status` en el servidor y elige un puerto HTTPS
   libre. Aquí usamos `nas.example.ts.net` y `8443`. Sustituye ambos por los tuyos.

**Configura la dirección en Cents.** En la carpeta de instalación del servidor
(`~/cents-finance` si usaste el instalador SSH), crea `compose.override.yml`
junto a `compose.yml`. Si ya hay un archivo de ajustes, incorpora estas
variables sin sobrescribir las demás. En un panel de Docker, añádelas al
bloque `environment` del servicio `app` existente.

```yaml
services:
  app:
    environment:
      APP_SETUP_ENABLED: "false"
      APP_ALLOWED_HOSTS: nas.example.ts.net
      APP_ORIGIN: https://nas.example.ts.net:8443
      APP_SECURE_COOKIES: "true"
```

`APP_ALLOWED_HOSTS` lleva solo el nombre del servidor. `APP_ORIGIN` incluye
`https://` y el puerto, sin barra final. Conserva el nombre del proyecto,
las tareas internas, los dos volúmenes y el enlace a `127.0.0.1`.

**Activa el acceso.** Ejecuta estos comandos desde esa carpeta en el servidor.
Si usas un panel, vuelve a desplegar el mismo proyecto en lugar del primer
comando. Si cambiaste `CENTS_PORT`, sustituye `8080` por ese puerto.

```sh
docker compose up -d --wait
tailscale serve --bg --https=8443 http://127.0.0.1:8080
tailscale serve status
```

**Prueba desde el teléfono.** Con Tailscale conectado, abre la dirección
HTTPS que muestra Serve, incluido el puerto (`https://nas.example.ts.net:8443`).
Inicia sesión con tu cuenta de Cents. Apaga la Wi-Fi un momento para
comprobar el acceso con datos móviles. Puedes cerrar el túnel SSH.
Usa la misma dirección desde el ordenador con Tailscale conectado.

En Safari para iPhone, pulsa Compartir → Añadir a pantalla de inicio.
En Chrome para Android, abre el menú → Añadir a la pantalla de inicio →
Instalar. El acceso sigue necesitando el servidor y la conexión a Tailscale.

### Otras opciones

- **Solo en la Wi-Fi de casa**. Usa un proxy HTTPS en el servidor, un nombre
  DNS que el móvil resuelva en tu red y un certificado de confianza. Limita
  el acceso a la red local.
- **Tu propia VPN**. Conecta el móvil a la VPN y comprueba que tanto el
  nombre DNS como el proxy HTTPS anterior sean accesibles a través de ella.
- **Dominio propio**. Configura [Caddy, Nginx o Traefik](../docs/operations.md#https-and-phones)
  con la dirección HTTPS de tu dominio. Si el proxy es público, cualquiera
  puede llegar a la pantalla de acceso. Restringe quién puede conectarse.

En todos los casos, usa el nombre y la dirección reales en `APP_ALLOWED_HOSTS`
y `APP_ORIGIN`, conserva las cookies seguras y mantén cerrada el alta.
El puerto de Docker debe seguir en `127.0.0.1`.

### Diagnóstico

- **No carga**. Comprueba `docker compose ps` en la carpeta de instalación y
  `tailscale serve status`. Verifica que los dos dispositivos estén conectados
  y que Tailscale permita llegar al puerto HTTPS elegido.
- **Aparece otro servicio**. Incluye `:8443` si es el puerto que elegiste.
  Sin puerto, el navegador intenta conectar al `443`.
- **El certificado falla**. Revisa MagicDNS y los certificados HTTPS.
  Abre el nombre DNS completo. Una IP o un nombre corto no coincidirán.
- **Falla el inicio de sesión**. Comprueba el nombre, el puerto y `APP_ORIGIN`.
  Aplica los cambios con `docker compose up -d --wait` y usa la dirección HTTPS.
- **Para retirar el acceso**. Si dedicaste `8443` a Cents, ejecuta
  `tailscale serve --https=8443 off` y comprueba `tailscale serve status`.
  Conserva ambos volúmenes. No uses `docker compose down -v`.

## Conserva tus datos

Mantén el nombre del proyecto y ambos volúmenes al actualizar. [Guárdalos por separado
y prueba la restauración](../docs/operations.md#backup-and-recovery).
Si usas un panel, adapta los comandos al nombre real del proyecto y a su archivo
YAML. Perder el volumen de claves impide recuperar incluso las copias cifradas.
