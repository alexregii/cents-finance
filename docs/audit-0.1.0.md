# Cents 0.1.0 release review

This engineering review covers the first stable Docker release. It combines
source review, independent AI-assisted reviews by Codex and Neón, automated
tests and a recovery rehearsal. Its scope is the code in this repository.
It provides no independent security certification or guarantee against data loss.

## What was checked

| Area | Verification and changes |
| --- | --- |
| First use | Tested the English and Spanish owner wizard, optional first account, local time zone, decimal input, setup code, duplicate attempts and restart. Setup checks the existing ledger inside a transaction. |
| Access | Exercised anonymous reads, CSRF, session renewal, sign-out, account changes and passkey registration, login and deletion. Chromium tests with a virtual authenticator covered direct passkey sign-in, older keys with a username, and reopening a browser with a 30-day cookie. Deleting a passkey closes other sessions. Re-encoding the same password preserves passkeys. |
| Financial records | Checked transfers, refunds, CSV overlap, category rules, reconciliation and report dates. Both starter CSV pairs produce six unique transactions and a balance of €962.56. A request to export a single account cannot silently export the entire ledger. |
| Recovery | Migrated a copy in isolation. Compared every non-session table and decoded archive, checked SQLite integrity and foreign keys, restored a new encrypted backup with its original key and ran the financial drift check on both copies. |
| Browser | Checked the phone and desktop layouts in Chromium and WebKit, including decimal entry with a comma or a point. Covered navigation, focus, reduced motion, narrow screens and the loss of connectivity. Automated accessibility checks covered nine onboarding, authentication, settings and bank setup states. |
| Optional integrations | Checked personal bank certificate generation, callback routing, MCP grant limits and a read-only demo behind a separate gateway. The browser never receives the bank private key. |
| Distribution | Compared the Compose and NAS definitions. The installer checks the downloaded file against its SHA-256. The release workflow tests the pinned native images before promotion. |

For the storage boundary see [Security](../SECURITY.md) and
[backup and recovery](operations.md#backup-and-recovery). The implementation
uses the [SQLCipher API](https://www.zetetic.net/sqlcipher/sqlcipher-api/)
and follows the key separation principle in the
[OWASP storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).
The host can read both volumes. Protect the host, save a separate recovery
key and treat exports as confidential.

## Checks on the release candidate

The Rust workspace passed 519 tests. The slow checkpoint recovery test ran
separately and passed. The bank worker also passed its 81 tests with its
own dependency features. Frontend checks passed 804 application tests and
29 component lab tests. The optional MCP adapter passed six tests. These
suites overlap, so their counts should be read separately.

A simulated banking provider exercised a 180-day initial authorization and
a one-hour renewal, country validation, HTTPS redirects and unavailable banks.
Mobile and desktop browser tests covered switching countries and searching
the directory. These tests did not grant access to any real accounts.

For a crash recovery check, a second reader held an open snapshot while the
app created an owner, a transaction and a receipt in a disposable ledger.
Both processes were stopped abruptly with committed changes still in the WAL.
The server refused a different storage key. With the original key it rebuilt
the missing shared-memory index, recovered the balance and returned the same
receipt bytes. Restoring a new ZIP into an empty volume produced the same
result. This exercise used synthetic data on Linux AMD64.

The hosted tour now filters the CSRF field from both the login state and the
initial dashboard response. A [regression test](../deploy/demo/gateway.test.mjs)
checks both responses, the cookies sent to the demo app and the rejection
of writes and exports.

## Dependencies

The release review covered 344 Rust packages, 232 npm packages and 28 Python
packages for the optional MCP adapter. It included transitive dependencies.
The old ZIP and JWT dependencies were replaced, the random number and date
libraries were updated, and the frontend dependency tree was refreshed.
The monthly chart renders as SVG. Removing an unused chart library and a
second line renderer leaves one code path for keyboard navigation, gaps and
partial months. The optional AG Charts engine handles the category donut.
The npm audit returned zero findings. Trivy reported no known vulnerabilities
in the 33 Alpine packages of each tested Linux AMD64 and ARM64 image.
These results are a snapshot of the advisory databases at the time of review.

The [release downloads](https://github.com/alexregii/cents-finance/releases/tag/v0.1.0)
include a CycloneDX software bill of materials, `cents-0.1.0.cdx.json`,
for the source manifests, including development packages. The two
`cents-linux-*.cdx.json` files inventory packages in the runtime images.
Use the source report for Rust dependencies compiled into the binaries.

OSV reported two maintenance notices on the resolved versions.
[chrono 0.4.46](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)
and [chrono-tz 0.10.4](https://rustsec.org/advisories/RUSTSEC-2026-0555.html)
are marked unmaintained. Replacing the calendar stack affects month boundaries,
recurring entries, provider timestamps and compatibility with existing ledgers.
Track maintenance and time zone data updates. Any replacement should repeat
the date, daylight-saving, export and migration tests before rollout.

The hosted tour also has its own [gateway image](../deploy/demo/Dockerfile).
Its earlier general-purpose Node image included npm and outdated Alpine
packages. The new image copies only the Node executable and license, updates
Alpine packages and includes the two tour scripts. Scan this image separately
when updating the tour. An OS package scan does not cover every library
compiled into a binary.

## Complexity

Lizard 1.26.2 measured cyclomatic complexity in production source directories,
excluding separate tests, fixtures and the component lab. Inline Rust tests
can still be counted. The 95th percentile was 21 for Rust, 9 for TypeScript
and 11 for TSX. These measurements flag code to review and are sensitive to
language syntax, including Rust error propagation.

The storage entry point was split into preflight, key handling, database
preparation and file conversion. Its score dropped from 63 to 27. The
registration and login ceremonies now have separate start and finish paths.
Bank activation runs separately from key preparation. The largest existing
areas remain [the review screen](../frontend-react/src/features/review/ReviewView.tsx)
and [bank review actions](../backend-rust/src/server/review/bank.rs). Preserve
their bulk-selection, partial-success and transfer tests when changing them.

## Repeat the checks

Use a clean checkout and disposable test volumes. Build the image and run
the smoke test from the same revision. To reproduce the original run, use
the v0.1.0 tag for both. The current smoke test also checks write receipts
which the first release did not implement. Start with the
[contributor commands](../CONTRIBUTING.md) and the [MCP tests](../integrations/mcp/README.md).
The following commands require OSV-Scanner V2, Trivy and Gitleaks in addition
to the development tools. Review the maintenance notices when interpreting
the OSV exit status.

```sh
(cd backend-rust && cargo test --locked -p backend-rust --test cli -- --ignored)
(cd frontend-react && npm audit && npm run test:css-parser)
osv-scanner scan source --lockfile backend-rust/Cargo.lock \
  --lockfile frontend-react/package-lock.json --lockfile integrations/mcp/requirements.txt
gitleaks git --redact .
sh scripts/check-installers.sh
image=cents-finance:local
docker build -t "$image" .
trivy image --scanners vuln "$image"
python3 scripts/smoke.py "$image"
```

The [smoke test](../scripts/smoke.py) uses a new project with disposable
containers and volumes. It exercises setup, persistence, refusal to run a
persistent ledger without its key volume, backup verification, CSV imports
and demo isolation. See the [release checklist](releasing.md) for native builds.

## Coverage limits

- WebAuthn was exercised with a virtual authenticator over HTTPS. Physical
  biometrics, device sync and every mobile operating system remain outside
  this test.
- The checks did not initiate consent at a live bank. Bank availability and
  approval depend on the provider and institution.
- The hosted tour has a different access model from a personal server.
  Its [gateway](../deploy/demo/README.md) only belongs in front of demo data.
- Accessibility automation does not replace keyboard and screen reader
  testing. The comparative CSS suite needs an explicit reference build.
- The release supports one owner, euro amounts and English or Spanish.
  The storage key is independent of the password. Keep a separate copy before
  changing anything on the host.
