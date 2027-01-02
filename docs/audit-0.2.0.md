# Cents 0.2.0 release checks

This release combines the calendar, transaction review, encrypted backup
downloads and desktop navigation changes. The [changelog](../CHANGELOG.md)
lists the changes since [0.1.0](audit-0.1.0.md).

## Application checks

- Use synthetic accounts, purchases, transfers and refunds. Compare the
  transaction list, monthly reports and corrections after a full refund.
  Run the [extended ledger checks](ledger-verification.md).
- Open a payment, follow its transactions and go back. Check keyboard focus
  on the link and on the original agenda entry after closing. Repeat from
  a monthly expense table and from the dashboard's budget alerts.
- Check narrow and desktop layouts in English, Spanish, French and German.
  Browser tests cover Chromium and WebKit. Emulation cannot verify a physical
  phone's safe areas or an installed app's update prompt.
- Exercise server backups and downloads separately. Check that unauthenticated
  and demo requests cannot download a backup. Restore a newly downloaded
  archive in empty volumes with a separate copy of the original key.
  See [recovery instructions](operations.md#recover-a-downloaded-backup).

## Distribution and upgrades

The [container workflow](../.github/workflows/release.yml) checks the source
fingerprint and tests both native Linux images. The release tag promotes the
tested index. Check each release download against SHA256SUMS before use.

Follow [the update procedure](operations.md#updates) and take an offline
snapshot first. Keep the previous image, ledger and key together for rollback.
Updating may install indexes and queue a recalculation of older statistics.
An old client may need to reload before it can save a change.

The checks use disposable data. They do not verify a specific bank account,
a user's backup or the security of an operator's host.
