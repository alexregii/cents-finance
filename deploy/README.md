# Cents on a server or NAS

[Español](README.es.md) · [Try the public demo](https://cents.regiatlas.com/)

Choose one method for a fresh installation. Both use a single Linux container
(AMD64 or ARM64), Docker Compose v2.12+ with `up --wait`, and two named volumes.
Use a trusted Docker host. The owner setup port stays on the server's loopback
interface. You need SSH access for the first visit.

## From your laptop

You need a POSIX shell and OpenSSH locally. On the server, your SSH account
must be able to run Docker, Compose, curl and sha256sum without sudo.
Replace `user@server` with your SSH destination or configured alias.

```sh
curl -fsSLo cents-install.sh https://github.com/alexregii/cents-finance/releases/download/v0.1.0/install.sh &&
sh cents-install.sh user@server
```

[Read the installer](install.sh). It downloads the release Compose file into
`~/cents-finance` on the server, verifies its checksum, waits for a healthy
app and opens an SSH tunnel. SSH may ask you to sign in twice. If 8080 is
busy at either end, use `CENTS_PORT=9080 sh cents-install.sh user@server`
on the first run. The installer refuses an existing directory, container
or volume for this project.

Open [localhost:8080](http://localhost:8080) on your laptop, adjusting the
port if needed. Create the owner account. Ctrl+C closes the tunnel. To return,
use the SSH command printed by the installer. If the download or startup
fails, inspect the files in the server directory before retrying. Check
`docker compose logs app` there and use `docker compose up -d --wait`
after fixing the problem. Keep both volumes.

## From a NAS or a Docker dashboard

Copy the [stack YAML](compose.yaml) into a new project called `cents-finance`.
Use standalone Docker Compose. Check the preview before deploying. It must
retain `127.0.0.1:8080:8080`, both mounts (`/app/state` and `/app/keys`) and the image
digest. If the editor drops these settings, use the SSH installer above.

| Platform | Where to paste the YAML |
| --- | --- |
| [Portainer](https://docs.portainer.io/user/docker/stacks/add) | Stacks → Add stack → Web editor |
| [Synology](https://kb.synology.com/en-global/DSM/help/ContainerManager/docker_project) | Container Manager → Project → Create. Choose an empty project folder and paste the YAML. |
| [TrueNAS](https://apps.truenas.com/managing-apps/installing-custom-apps/) | Apps → Discover Apps → menu → Install via YAML on Docker-based versions |
| [CasaOS](https://github.com/IceWhaleTech/CasaOS-AppStore/blob/main/docs/specs/compose-and-x-casaos.md) | Custom Install → Import. Check the port binding after import. |
| Unraid | Use the Compose Manager plugin's stack editor or Portainer. The standard Docker template editor takes a different format. |

These are manual imports. The Compose configuration has been tested on Linux.
Dashboard versions vary. Use the SSH tunnel below from your laptop to open
[the setup page](http://localhost:8080). The default NAS shortcut cannot reach
a loopback port.

```sh
ssh -N -L 127.0.0.1:8080:127.0.0.1:8080 user@server
```

## From your phone

Create the owner account first on your computer or through the SSH tunnel
above. On your phone, `localhost` points to the phone itself. Choose a trusted
HTTPS address that reaches your server.

### Private access with Tailscale Serve

[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
works on mobile data and Wi-Fi without opening router ports. Avoid
`tailscale funnel` because it would publish your service on the internet.

1. [Install Tailscale](https://tailscale.com/download) on your phone and
   the Docker host. Connect both to the same tailnet and restrict access to
   your devices. Serve needs to reach the host's local Cents port.
2. In your Tailscale admin console, enable MagicDNS and
   [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates).
   Choose a server name without sensitive information. The DNS name will
   appear in public certificate logs.
3. Copy the full DNS name from the server's entry in the device list. On
   the server, run `tailscale serve status` and choose a free HTTPS port.
   Replace `nas.example.ts.net` and `8443` below with your own name and port.

**Set the address in Cents.** In your installation directory on the server
(`~/cents-finance` for the SSH installer), create `compose.override.yml`
alongside `compose.yml`. If you already have an override, merge these settings
into it. In a Docker dashboard, add the four variables to the existing
`app` service's `environment` block.

```yaml
services:
  app:
    environment:
      APP_SETUP_ENABLED: "false"
      APP_ALLOWED_HOSTS: nas.example.ts.net
      APP_ORIGIN: https://nas.example.ts.net:8443
      APP_SECURE_COOKIES: "true"
```

`APP_ALLOWED_HOSTS` takes just the hostname. `APP_ORIGIN` includes `https://`
and the port, with no trailing slash. Keep the same project name, worker
setting, both volumes and the `127.0.0.1` binding.

**Turn on access.** Run these commands in the installation directory on
the server. In a dashboard, redeploy the same stack in place of the first
command. Replace `8080` if you chose a different `CENTS_PORT`.

```sh
docker compose up -d --wait
tailscale serve --bg --https=8443 http://127.0.0.1:8080
tailscale serve status
```

**Try it on your phone.** With Tailscale connected, open the full HTTPS URL
printed by Serve, including the port (`https://nas.example.ts.net:8443`).
Sign in with your Cents account. Turn off Wi-Fi briefly to check mobile data.
You can close the SSH tunnel. Use this same address on your computer with
Tailscale connected.

In Safari on iPhone, use Share → Add to Home Screen. In Chrome on Android,
open the menu → Add to Home screen → Install. You still need a running
server and a Tailscale connection.

### Other options

- **Home Wi-Fi only**. Use an HTTPS reverse proxy on the server, a local
  DNS name your phone can resolve and a certificate it trusts. Limit access
  to your home network.
- **Your own VPN**. Connect your phone to the VPN. Make sure both the DNS
  name and the HTTPS proxy above are reachable over the VPN.
- **Your own domain**. Set up [Caddy, Nginx or Traefik](../docs/operations.md#https-and-phones)
  with your HTTPS address. A public proxy lets anyone reach the sign-in
  screen. Restrict who can connect.

For each option, set `APP_ALLOWED_HOSTS` and `APP_ORIGIN` to match the
hostname and address you use. Keep secure cookies enabled, setup disabled
and the Docker port bound to `127.0.0.1`.

### Troubleshooting

- **Can't connect?** Check `docker compose ps` in the installation directory
  and `tailscale serve status`. Confirm both devices are connected and the
  tailnet allows access to your HTTPS port.
- **Wrong service?** Include `:8443` if you chose that port. The browser
  defaults to `443` when you leave it out.
- **Certificate error?** Check MagicDNS and HTTPS certificates. Use the
  full DNS name. An IP address or short hostname won't match.
- **Sign-in loop?** Check the hostname, port and `APP_ORIGIN`. Apply changes
  with `docker compose up -d --wait` and use the HTTPS address.
- **Removing access?** If you dedicated `8443` to Cents, run
  `tailscale serve --https=8443 off` and check `tailscale serve status`.
  Keep both volumes. Never run `docker compose down -v` to fix access.

## Keep your data

Keep the same stack name and both volumes when updating. [Back them up separately and
test recovery](../docs/operations.md#backup-and-recovery) before upgrading.
In a dashboard, use its actual project name and YAML file for the backup
commands. Losing the key volume also makes your encrypted backups unreadable.
