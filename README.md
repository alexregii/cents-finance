<div align="center">
  <img src="frontend-react/public/brand/logo.svg" width="72" alt="">
  <h1>Cents</h1>
  <p><strong>Your money on your phone. Your data on your server.</strong></p>
  <p>Self-hosted personal finance by <a href="https://github.com/alexregii">Alejandro Regidor Orellana</a></p>
  <a href="https://github.com/alexregii/cents-finance/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/alexregii/cents-finance/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/alexregii/cents-finance/actions/workflows/release.yml?query=branch%3Av0.1.0"><img alt="Container" src="https://github.com/alexregii/cents-finance/actions/workflows/release.yml/badge.svg?branch=v0.1.0"></a>
  <a href="https://github.com/alexregii/cents-finance/releases/tag/v0.1.0"><img alt="v0.1.0" src="https://img.shields.io/badge/release-0.1.0-156256"></a>
  <a href="https://github.com/alexregii/cents-finance/pkgs/container/cents-finance"><img alt="GHCR" src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-304D5A"></a>
  <a href="LICENSE"><img alt="AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0-103B43"></a>
  <p><a href="README.es.md">Español</a> · <strong><a href="https://cents.regiatlas.com/">Live demo</a></strong> · <a href="deploy/README.md">Server or NAS</a> · <a href="deploy/README.md#from-your-phone">Phone guide</a> · <a href="docs/operations.md">Backups</a> · <a href="CONTRIBUTING.md">Contribute</a></p>
</div>

![Cents overview on a phone and spending statistics on desktop](docs/images/overview.png)

What if rent is due before payday? Open Cents on your phone, choose an
account and compare the next 30 days with and without your paycheck.
Tap a day to see which bills affect your balance.

[**Install Cents**](#keep-your-own-ledger) · [Use an agent](#install-with-a-coding-agent) · [Watch the 30-second forecast demo](https://raw.githubusercontent.com/alexregii/cents-finance/main/docs/images/Cents.mp4)

## Try it

[Open the demo on your phone](https://cents.regiatlas.com/) to explore a year of
transactions without signing up. The public demo is read-only and resets daily.
Please keep personal data out of it.

<details>
<summary>Try editing transactions locally with Docker</summary>

To add an expense or edit transactions, run the demo locally.
You need Docker with Compose v2.12+ and Linux containers (AMD64 or ARM64).
In an empty directory, download [the demo file](docker-compose.demo.yml)
and start the container.

```sh
curl -fLO https://github.com/alexregii/cents-finance/releases/download/v0.1.0/docker-compose.demo.yml
docker compose -f docker-compose.demo.yml up -d --wait
```

Open [the demo](http://localhost:8081) and select **Enter demo**.
It resets on restart. Never import real statements. To stop it, run
`docker compose -f docker-compose.demo.yml down`.

</details>

## On your phone

On your phone, `localhost` points to the phone itself. Create the owner
account on your computer first, then choose how to reach your server.

- **At home and away** · [Set up Tailscale Serve](deploy/README.md#from-your-phone)
  for a private HTTPS address on Wi-Fi and mobile data. Leave your router ports closed.
- **Already have a network set up?** Use an HTTPS proxy on your home Wi-Fi,
  your own VPN or a domain you control. [Compare options](deploy/README.md#other-options).

Open the HTTPS address on your phone and sign in. In Safari on iPhone, use
Share → Add to Home Screen. In Chrome on Android, open the menu → Add to
Home screen → Install. Keep the server reachable. Where supported, press and
hold the icon to add an expense, review the bank queue or open statistics.

Here’s how a €2.80 coffee shows up in your recent transactions. Try it in
the local demo or on your own server.

<p align="center"><img src="docs/images/tour.gif" width="290" alt="Adding a coffee on a phone and checking the latest transactions"></p>

<details>
<summary>Statistics in dark mode</summary>

![Statistics in dark mode](docs/images/basalt.png)

</details>

## Keep your own ledger

**[Install on a server or NAS](deploy/README.md)** · SSH installer, Docker
dashboard template and **[private access from your phone](deploy/README.md#from-your-phone)**.

To install on this computer, download [the installation file](compose.yml) into a new directory.
If you cloned this repository, run just the second command from its root.

```sh
curl -fLO https://github.com/alexregii/cents-finance/releases/download/v0.1.0/compose.yml
docker compose up -d --wait
```

Open [localhost:8080](http://localhost:8080). Confirm the time zone, add a
first account or skip it, then create the owner login. Try the
[sample CSV](docs/banking.md#csv-first) and review the rows before importing.

**Back up both volumes.** `cents` holds the encrypted ledger, attachments and
backups. `cents_keys` holds the only copy of the storage key until you
[save it separately](docs/operations.md#backup-and-recovery). A password
cannot replace that key. Avoid `docker compose down -v` on a personal ledger.

### Install with a coding agent

Paste this into an agent with terminal and Docker access.
You can [review the instructions](AGENTS.md) first.

```text
Install Cents using https://raw.githubusercontent.com/alexregii/cents-finance/main/AGENTS.md
If I haven't specified a destination, ask whether to use this computer or a server over SSH.
Verify the installation and give me the link to create my account.
```

The agent verifies the downloads and stops if it finds an existing
installation. Set your password in the browser. Keep it out of chat.

To build from source, see [local development](CONTRIBUTING.md#local-development).

## What stays on your server?

Cents is designed for **one owner and one euro ledger**. You can track EUR
accounts from any country. Cents does not convert currencies.

Version 0.1.0 offers English and Spanish. A build from this branch also offers
French and German. Your setup language determines the names of the ten starter
categories and the CSV profile. You can rename them. Changing the interface
language later leaves your records and the ledger time zone alone.

- **Sign in** with your password or a [passkey](docs/operations.md#passkeys).
  With a discoverable passkey, leave the username blank. On your own device,
  you can stay signed in for 30 days with either sign-in method.
  Automatic encryption protects a detached data volume. Anyone with full access
  to your Docker host can reach the key too.
- **Enter transactions manually or [import a CSV](docs/banking.md#csv-first)**.
  Use a custom profile to match your statement.
- **Sync euro accounts** through your own
  [Enable Banking application](docs/banking.md#optional-enable-banking).
  Pick your bank’s country from those enabled for your application.
  Cents requests the longest period the bank allows when you connect or renew.
  [Review three transactions on your phone · 17s](https://raw.githubusercontent.com/alexregii/cents-finance/main/docs/images/bank-EN.mp4)
- **Share monthly totals** through [MCP](integrations/mcp/README.md) only if
  you choose to. Use a summary file or grant temporary read-only access.
  An AI provider may keep the answers. Cents needs no AI service to run.

[Release checks and limitations](docs/audit-0.1.0.md) ·
[Upgrade an existing installation](docs/operations.md#updates)

## Build with us

[Roadmap](docs/roadmap.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) ·
[Changes](CHANGELOG.md) · [Security](SECURITY.md) ·
[Discussions](https://github.com/alexregii/cents-finance/discussions)

Copyright (C) 2026 Alejandro Regidor Orellana.
[AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
