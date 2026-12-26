# Hosted tour

The [public tour](https://cents.regiatlas.com/) has a disposable ledger. To try
editing, use the [local demo](../../README.md#try-it) instead. A personal
installation never needs these scripts.

The tour uses two isolated services.

1. An unexposed Cents container named `app` runs with `DEMO_MODE=true`,
   `APP_SETUP_ENABLED=false`, `APP_INTERNAL_WORKERS=false`,
   `APP_ALLOWED_HOSTS=app` and `APP_ORIGIN=http://app:8080`. Its filesystem is
   read-only except for a temporary `/tmp`. It has no persistent volumes, bank
   credentials or personal data. Only the gateway can reach it.
2. Node 24 runs [gateway.mjs](gateway.mjs) beside [public.js](public.js).
   A TLS proxy publishes the gateway's port 8080. The gateway checks that the
   upstream identifies itself as a demo before signing in. The session cookie stays
   on the gateway. It serves a fixed set of assets and reads. Search is the only
   accepted POST and becomes a bounded read upstream.

Build the [gateway image](Dockerfile) from the repository root. This is
only for the hosted read-only tour. The image contains the Node runtime
and two scripts. It needs no package manager, host mounts or API keys.

```sh
docker build -t cents-tour-gateway:0.1.0 deploy/demo
```

Keep the gateway on a private network with the demo app, and attach
only the gateway to the TLS proxy's network. Use a read-only filesystem,
drop all capabilities and keep the default non-root user. Rebuild and
recreate the gateway when updating the scripts or the runtime.

The [browser script](public.js) links to source and disables file selection.
Its banner and blocked-write messages follow the app language. The gateway
serves the English, Spanish, French and German manifests and enforces read-only
access independently. Direct rejections use the first language in `Accept-Language`
and fall back to English. The gateway sends no visitor cookies or credentials to Cents.
The gateway and disposable app restart together daily to refresh the examples.

On the hosted tour, the browser checks sample categories against the original
identifiers, hierarchy and names before translating them for display and
search. It also checks the initial CSV profile format. A saved language
switch reloads the same route to refresh previous views. With storage blocked,
existing views can keep their previous labels until their next read.
Personal installations and the editable local demo keep their stored labels.

Run `node --test deploy/demo/gateway.test.mjs` with the repository's Node version.
The local test checks the session and bootstrap responses, cookie isolation,
manifest access, read-only notices and the labels from the
[sample catalog](../../backend-rust/src/seed_defaults.rs) without contacting
the public demo.

To check a deployment, open the seven views in all four languages on mobile and desktop.
Check that search works, exports are unavailable and the browser receives no session
cookie. Keep request bodies, search queries and financial information out of proxy logs.
Do not connect this gateway to a personal instance.
