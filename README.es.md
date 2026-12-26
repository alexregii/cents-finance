<div align="center">
  <img src="frontend-react/public/brand/logo.svg" width="72" alt="">
  <h1>Cents</h1>
  <p><strong>Tus cuentas en el móvil. Tus datos en tu servidor.</strong></p>
  <p>Finanzas personales autoalojadas por <a href="https://github.com/alexregii">Alejandro Regidor Orellana</a></p>
  <a href="https://github.com/alexregii/cents-finance/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/alexregii/cents-finance/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/alexregii/cents-finance/actions/workflows/release.yml?query=branch%3Av0.1.0"><img alt="Container" src="https://github.com/alexregii/cents-finance/actions/workflows/release.yml/badge.svg?branch=v0.1.0"></a>
  <a href="https://github.com/alexregii/cents-finance/releases/tag/v0.1.0"><img alt="v0.1.0" src="https://img.shields.io/badge/release-0.1.0-156256"></a>
  <a href="https://github.com/alexregii/cents-finance/pkgs/container/cents-finance"><img alt="GHCR" src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-304D5A"></a>
  <a href="LICENSE"><img alt="AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0-103B43"></a>
  <p><a href="README.md">English</a> · <strong><a href="https://cents.regiatlas.com/">Demo en vivo</a></strong> · <a href="deploy/README.es.md">Servidor o NAS</a> · <a href="deploy/README.es.md#desde-el-móvil">Guía para el móvil</a> · <a href="docs/operations.md">Copias de seguridad</a> · <a href="CONTRIBUTING.md">Contribuir</a></p>
</div>

![Resumen en el móvil y estadísticas de gasto en el ordenador](docs/images/overview.png)

¿Y si pagas el alquiler antes de cobrar? Abre Cents en el móvil, elige
una cuenta y compara el saldo previsto de los próximos 30 días con y sin
tu nómina. Toca un día para ver qué pagos explican el saldo.

[**Instalar Cents**](#lleva-tus-propias-cuentas) · [Con un agente](#instalar-con-un-agente) · [Ver la previsión en 30 s](https://raw.githubusercontent.com/alexregii/cents-finance/main/docs/images/Cents-ES.mp4)

## Pruébalo

[Abre la demo en el móvil](https://cents.regiatlas.com/) y explora un año de movimientos
sin registrarte. Es de solo lectura y se reinicia a diario. Evita introducir datos personales.

<details>
<summary>Probar la edición con Docker en mi equipo</summary>

Para añadir un gasto o editar movimientos, usa la demo local.
Necesitas Docker con Compose v2.12+ y contenedores Linux (AMD64 o ARM64).
Desde un directorio vacío, descarga [el archivo de la demo](docker-compose.demo.yml)
y arráncala.

```sh
curl -fLO https://github.com/alexregii/cents-finance/releases/download/v0.1.0/docker-compose.demo.yml
docker compose -f docker-compose.demo.yml up -d --wait
```

Abre [la demo](http://localhost:8081) y pulsa **Entrar en la demo**.
La demo se reinicia al arrancar. No importes extractos reales. Para pararla,
ejecuta `docker compose -f docker-compose.demo.yml down`.

</details>

## En el móvil

En el móvil, `localhost` es el propio teléfono. Crea primero tu cuenta desde
el ordenador y elige cómo conectarte al servidor.

- **En casa y fuera de ella** · [Configura Tailscale Serve](deploy/README.es.md#desde-el-móvil)
  para entrar por Wi-Fi o datos móviles con una dirección HTTPS privada,
  sin abrir puertos en el router.
- **Si ya tienes tu propia red** · Usa un proxy HTTPS en la Wi-Fi de casa,
  tu VPN o un dominio propio. [Ver opciones y requisitos](deploy/README.es.md#otras-opciones).

Abre la dirección HTTPS en el móvil e inicia sesión. En Safari para iPhone,
pulsa Compartir → Añadir a pantalla de inicio. En Chrome para Android, abre
el menú → Añadir a la pantalla de inicio → Instalar. El servidor debe seguir
accesible. Si tu dispositivo lo permite, mantén pulsado el icono para añadir
un gasto, revisar movimientos o abrir las estadísticas.

Así se ve al apuntar un café de 2,80 € y volver al resumen. Puedes probarlo
en la demo local o en tu instalación.

<p align="center"><img src="docs/images/tour-ES.gif" width="290" alt="Cómo añadir un café desde el móvil y consultarlo en los últimos movimientos"></p>

<details>
<summary>Estadísticas en modo oscuro</summary>

![Estadísticas en modo oscuro](docs/images/basalt.png)

</details>

## Lleva tus propias cuentas

**[Instalar en un servidor o NAS](deploy/README.es.md)** · Instalador por SSH,
plantilla para paneles Docker y **[acceso privado desde el móvil](deploy/README.es.md#desde-el-móvil)**.

Para instalar en este equipo, descarga [el archivo de instalación](compose.yml) en una carpeta nueva. Si ya
has clonado este repositorio, ejecuta solo el segundo comando en su raíz.

```sh
curl -fLO https://github.com/alexregii/cents-finance/releases/download/v0.1.0/compose.yml
docker compose up -d --wait
```

Abre [localhost:8080](http://localhost:8080). Confirma la zona horaria,
añade tu primera cuenta si quieres y crea tu usuario. Puedes
[importar un CSV de ejemplo](docs/banking.es.md#empezar-con-un-csv)
y revisar los movimientos antes de confirmarlos.

**Haz una copia de los dos volúmenes.** `cents` guarda el libro cifrado,
los adjuntos y las copias. `cents_keys` contiene la única copia de la clave
de cifrado hasta que [la guardes por separado](docs/operations.md#backup-and-recovery).
La contraseña no sustituye a esa clave. Evita `docker compose down -v` en
tu instalación personal.

### Instalar con un agente

Copia este mensaje en un agente con acceso a la terminal y a Docker.
Puedes [revisar las instrucciones](AGENTS.md) antes de empezar.

```text
Instala Cents siguiendo https://raw.githubusercontent.com/alexregii/cents-finance/main/AGENTS.md
Si aún no sabes dónde, pregúntame si lo quiero en este equipo o por SSH.
Comprueba que funciona y dame el enlace para crear mi cuenta.
```

El agente comprueba las descargas y se detiene si encuentra una instalación
anterior. Crea tu contraseña en el navegador. No la compartas en el chat.

Para compilar la aplicación desde el código fuente, consulta
[la guía de desarrollo](CONTRIBUTING.md#local-development).

## ¿Qué se queda en tu servidor?

Cents está pensado para **una persona y un libro en euros**. Puedes llevar
cuentas de cualquier país en EUR. Cents no convierte divisas.

La versión 0.1.0 ofrece español e inglés. Al compilar esta rama también puedes
elegir francés o alemán. El idioma del alta da nombre a las diez categorías
iniciales y al perfil CSV. Puedes cambiarles el nombre. Cambiar el idioma de la
interfaz conserva tus datos y la zona horaria del libro.

- **Entra** con contraseña o con una [passkey](docs/operations.md#passkeys).
  Si tu dispositivo reconoce la passkey, deja el usuario en blanco. Con ambos
  métodos puedes mantener la sesión 30 días en tu dispositivo personal.
  El cifrado automático protege los datos si alguien se lleva solo el volumen
  del libro. Quien controle el servidor Docker también podrá acceder a la clave.
- **Añade movimientos a mano o [importa un CSV](docs/banking.es.md#empezar-con-un-csv)**.
  Los perfiles se adaptan al formato de tu extracto.
- **Sincroniza cuentas en euros** con tu propia aplicación de
  [Enable Banking](docs/banking.es.md#conectar-con-enable-banking).
  Elige el país de tu banco entre los que tengas habilitados. Al conectar
  o renovar, Cents solicita el plazo máximo que permite la entidad.
  [Revisar tres movimientos en el móvil · 17 s](https://raw.githubusercontent.com/alexregii/cents-finance/main/docs/images/bank-ES.mp4)
- **Comparte totales mensuales** con [MCP](integrations/mcp/README.es.md) si
  te interesa. Puedes usar un archivo o dar acceso temporal de solo lectura.
  El proveedor de IA podría conservar las respuestas. Cents funciona sin IA.

[Pruebas y límites de la versión](docs/audit-0.1.0.md) ·
[Actualizar una instalación](docs/operations.md#updates)

## Construyámoslo juntos

[Hoja de ruta](docs/roadmap.md#español) · [Arquitectura](docs/architecture.md) · [Contribuir](CONTRIBUTING.md) ·
[Cambios](CHANGELOG.md) · [Seguridad](SECURITY.md) ·
[Debates](https://github.com/alexregii/cents-finance/discussions)

Copyright (C) 2026 Alejandro Regidor Orellana.
[AGPL-3.0-only](LICENSE) · [Avisos de terceros](THIRD_PARTY_NOTICES.md)
