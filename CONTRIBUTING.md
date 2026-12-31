# Contributing to Cents

Use synthetic data only. Read the [security policy](SECURITY.md) before
reporting a problem and follow our [code of conduct](CODE_OF_CONDUCT.md).
For changes to financial semantics or stored data, open a discussion first.
Explain how existing records will be preserved and how the change can be undone.

## Local development

Build in a separate Compose project with its own data and key volumes.
Reserve port 8080 for this checkout or set `CENTS_PORT` to a free port.

```sh
docker compose --env-file /dev/null -p cents-dev -f compose.yml -f compose.build.yml up --build -d
python3 scripts/smoke.py cents-finance:local
```

To stop this instance, run `docker compose -p cents-dev -f compose.yml down`.
The smoke test creates its own temporary volumes and containers. To work on
React, use the Node version in [.node-version](.node-version). With the
container running on port 8080, open the Vite URL printed by the last command.

```sh
cd frontend-react
npm ci --ignore-scripts
VITE_API_TARGET=http://127.0.0.1:8080 npm run dev
```

UI Lab is discontinued. Exercise components in the app and cover them with
component tests and Playwright scenarios for the relevant screen.

Keep network requests, financial rules, permissions, routing and state in the
feature or domain layer. Pass prepared props to reusable UI, which must remain
independent of application services.

## Mobile demo check

With frontend dependencies installed, start the disposable demo and exercise
the English, Spanish, French and German UI on Chromium and WebKit. Run from the repository root.

```sh
docker build -t cents-finance:local .
CENTS_IMAGE=cents-finance:local docker compose -f docker-compose.demo.yml up -d --wait
(cd frontend-react && npx playwright install chromium webkit && node scripts/check-mobile-demo.mjs)
docker compose -f docker-compose.demo.yml down
```

This checks navigation, manifest shortcuts, failed requests and horizontal
overflow at 360, 375, 390 and 430 pixels. Check installation, the software keyboard
and touch targets separately on physical phones.

## Before pushing a branch

The branch is public as soon as you push. Check the index from the repository
root, including ignored files added with `git add -f`. This command should
print nothing. CI applies the same check before the Gitleaks history scan.

```sh
git -c core.ignoreCase=true ls-files --cached --ignored --exclude-from=.gitignore
```

Keep environment files, private keys, ledgers, backups and crash dumps local.
Use fictional values in `.env.example`. Review every outgoing commit, since
deleting a file in a later commit leaves its contents in history. If a
credential was published, revoke it and follow the [security policy](SECURITY.md).

## Before opening a pull request

Run the checks for the layers you touch from the repository root.
Rust uses the pinned [toolchain](rust-toolchain.toml) and needs a C compiler, pkg-config and OpenSSL development headers for SQLCipher
and WebAuthn. Keep the deployed app and all development stacks on separate volumes.

```sh
(cd backend-rust && cargo fmt --all -- --check && cargo clippy --locked --workspace --all-targets -- -D warnings)
(cd backend-rust && cargo test --locked -p bank-sync && cargo test --workspace --locked)
(cd frontend-react && npm run check:architecture && npm run test:css-parser && npm test && npm run build)
```

For financial calculations, see [ledger verification](docs/ledger-verification.md)
for the extended refund cases and the optional Kani checks.

Run `sh scripts/check-installers.sh` for distribution changes. For the optional
connector, follow its [setup and test instructions](integrations/mcp/README.md).
On Linux after `npm ci --ignore-scripts` and fetching the Rust dependencies, regenerate license
notices with `python3 scripts/dependency-notices.py`. This uses the standard
Apache and MPL texts in `/usr/share/common-licenses`.

Include the reason, the smallest reproduction and the checks you ran.
Test a money change at cent precision, including a refund and both sides of
a transfer. For interface changes check a narrow phone and desktop in all four
languages. For a new CSV format, add a fictional sample with a decimal,
quoted text, a duplicate and a date boundary. Document expected amounts,
delimiter and date order. Never contribute a redacted real statement.

Keep translation keys in sync. Preserve placeholders, accessible labels and
shortcut intent. User-created category names, notes and merchant names are data.
Leave them unchanged. New translations should include a native speaker review.
Use the [language and device checklist](docs/language-review.md) to record
which flows someone has checked on a physical phone.

Contributions are distributed under [AGPL-3.0-only](LICENSE).

## Browser checks and releases

On Linux, build the test server and seed tools from the root, then install
the browsers in the frontend directory. The bank setup test uses the
`openssl` command to generate a temporary local HTTPS certificate. The test
runner creates disposable databases. Use a fresh checkout with no personal
server credentials.

```sh
(cd backend-rust && cargo build --locked --release -p backend-rust -p backend-rust-server -p ledger-sqlite-migrations)
cd frontend-react
npx playwright install chromium webkit
npm run test:e2e:chromium
npm run test:e2e:webkit
E2E_AUTH_MODE=1 npm run test:e2e:chromium -- e2e/*auth.spec.ts
E2E_AUTH_MODE=1 npm run test:e2e:webkit -- e2e/*auth.spec.ts
npm run test:e2e:charts
```

A browser network interface is needed to exercise online and offline events.
On Linux the app suite fails if a new or changed `core` or `core.<pid>` file
appears in `frontend-react`, even after Playwright closes a context. Systems
that route dumps elsewhere need a separate check of the system crash log.
Keep dumps private. To repeat the Settings scenarios, run
`npm run test:e2e:webkit -- e2e/ui-system-global-closure.spec.ts -g "Ajustes y Automatizaciones" --repeat-each=3`
from the frontend directory.

Always review snapshot differences at phone and desktop sizes before changing
reference images. Maintainers can follow the [release checklist](docs/releasing.md).

## Cents artwork

Use the [light-background wordmark](docs/brand/cents-light.svg) or the
[dark-background wordmark](docs/brand/cents-dark.svg) for a cover or video.
Leave a quarter of the symbol’s width clear on every side. Below 112 px wide,
use the [symbol](frontend-react/public/brand/logo.svg) on its own.

The back card is navy `#02284F` on light surfaces and white on dark surfaces.
The middle card is turquoise `#18AFC0` and the front card is blue `#0689FF`.
The [favicon](frontend-react/public/brand/favicon.svg) has wider gaps for small tabs.

After changing the SVG sources, run `node scripts/render-brand-icons.mjs` from
`frontend-react` with Playwright Chromium installed. Keep the opaque background
and check the circular crop on home screens. Update the asset query strings
together in the app, all four manifests, HTML, service worker and cache test.
