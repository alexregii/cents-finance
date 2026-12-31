# Importing transactions

[Guía en español](banking.es.md)

Bank sync is optional. Track **euro accounts from any country** by entering
transactions manually or importing CSV statements. Cents uses one EUR ledger
and does not convert currencies.

## CSV first

Create an account. Upload [the sample CSV](../examples/csv/01-january.csv)
using the generic import profile. Select the destination account and review
the rows before confirming. The first example contains four records.
[The second sample](../examples/csv/02-february-overlap.csv) overlaps
with the first. Look for the repeated grocery payment of €53.20 before
confirming. If you skip that duplicate, the six unique rows add €962.56.
Use the [Spanish samples](banking.es.md#empezar-con-un-csv) if you created
the starter categories in Spanish.

For files with categories, Cents matches the transaction kind, parent and
name. It ignores case and extra spaces but keeps accents. If two active
categories match, the row stays in Review. Use the IDs and transaction
counts to choose one or skip the row. Rules and bulk confirmation leave
that choice to you.

The examples below show the same amount in two formats. Use quotation marks for a value
containing the column separator.

```csv
date,description,amount
2026-03-04,Payroll,"1,234.56"
```

```csv
date;description;amount
2026-03-04;Payroll;1.234,56
```

### Preview a European statement in a development build

Choose **Detect European format**, select a euro account and a UTF-8 CSV
with semicolons, then choose **Preview CSV**. Your Cents server checks
the whole file and shows up to three rows. This step saves no import batch.
The headers determine the format independently of the interface language.

| Fictional examples | Date and description | Signed amount | Debit and credit instead |
|---|---|---|---|
| Spanish [December](../examples/csv/eu/es-v1-01.csv) · [January](../examples/csv/eu/es-v1-02.csv) | `Fecha` DD/MM/YYYY · `Concepto` | `Importe` | `Cargo` · `Abono` |
| French [December](../examples/csv/eu/fr-v1-01.csv) · [January](../examples/csv/eu/fr-v1-02.csv) | `Date` DD/MM/YYYY · `Libellé` | `Montant` | `Débit` · `Crédit` |
| German [December](../examples/csv/eu/de-v1-01.csv) · [January](../examples/csv/eu/de-v1-02.csv) | `Buchungstag` DD.MM.YYYY · `Verwendungszweck` | `Betrag` | `Soll` · `Haben` |

Use one pair per empty account. Check day before month, the sign of each
amount and the currency of the entire file. Write `1230,00` for €1,230 or
`1,23` for €1.23. A single separator followed by three digits, such as
`1.230`, is ambiguous. With two amount columns, enter one positive value
and leave the other side empty or zero. Use the amount **after fees**.
The fee column prompts a check and Cents never subtracts the fee again.

Confirm the file and choose **Send for review**. This creates a pending
batch. If the connection drops, check the batches in Review before uploading
again. The server may have saved the batch even if the receipt was lost.
Check the rows there before adding them to the ledger. December adds
€1,188.98. Skip the repeated €7.62 refund of 31 December in the second file.
January deducts €41.80 including the €0.80 fee, then €12.45. **Five distinct
transactions leave €1,134.73.** Sending January again should offer only
possible duplicates. These samples describe formats without claiming support
for a particular bank.

Use **Adjust header and columns** to skip title lines and choose the
separator, transaction date, description, currency and sign. The value
date is for reference. The transaction date determines the ledger entry.
These choices apply only to this file. You can also use **Preview CSV**
with a saved profile or keep the direct upload to Review for familiar files.

Row numbers indicate the first physical line of each record. Fix every
blocked row before confirming. Totals include all rows beyond the sample,
including possible duplicates that will need review. The file net is the
sum of credits less debits.

For a complete period without overlaps or pending transactions, you can
check the statement balances. An opening balance of €25, €30 in debits and
€5 in credits gives a closing balance of €0. The browser checks this sum
locally. Neither balance is stored or applied to your account.

### Match your statement

In **Settings → Import → CSV profiles**, copy the column names exactly as
they appear in your file. Both examples use a semicolon (`;`) as the delimiter
and a single amount column with negative values for expenses. Leave the category
and subcategory fields blank if your file omits them.

| Example | Date | Date format | Description | Signed amount |
| --- | --- | --- | --- | --- |
| French | `Date` | `%d/%m/%Y` | `Libellé` | `Montant` |
| German | `Buchungstag` | `%d.%m.%Y` | `Verwendungszweck` | `Betrag` |

Check the preview before confirming. `05/03/2026;Boulangerie;-3,25` is a €3.25
expense on 5 March. `07.03.2026;Überweisung;1.234,56` is a €1,234.56 deposit
on 7 March.

## Category suggestions

In a development build, an uncategorized bank or CSV expense can show a
proposed category, the rule it matches and which accounts the rule covers.
For example, a rule for “Sun Pharmacy” on your everyday account could
suggest **Health** when a purchase matches.

- **Accept category** changes just that row. The entry stays pending until
  you confirm the import separately.
- **Change category** opens the picker for a different choice.
- **Dismiss suggestion** hides it for the current review without changing the
  ledger. It may appear again after you reload.
- **Undo** restores the previous category. After a reload, open the rule
  history in Settings and choose **Undo application**. If the row has changed
  since then, check the partial result before continuing.

Cents checks the rule again when you accept. If the suggestion has changed,
refresh Review and check the entry. Warnings, conflicting categories and
incoming payments that could be refunds prevent a suggestion. Bulk confirmation
does not accept these proposals. To reuse a choice, open the row details.
If you see **Create rule from this description**, check the account, type and
description before saving. Keep the account selected to limit the rule to
that account.

If an exact rule already matches, you can open it to check which accounts
it covers. The editor shows the saved conditions. To change the rule, choose
a category in the editor and save. Choosing a different category on the row
only changes that entry. In bank review, **Create or update a rule for all
accounts** matches the same description and transaction type. Existing
filters are preserved. Check **Apply to** in the editor before
saving. Use **Test** to see which transactions match.

## Optional Enable Banking

In **Accounts → Connect bank**, check **Bank country**. Cents suggests your
browser region when available, then Spain if enabled, then the first available
country code. You can change the country before choosing a bank. For long lists,
type part of the name in **Find a bank**. You can omit accents.

- If your bank operates in multiple countries, select the directory where you
  linked the account. For example, choose France for an account linked through
  the French directory even if you use Cents in English.
- If a country is missing, check your application in the Enable Banking panel.
  It must be active and have account information access (`AIS`) and the desired
  country enabled. Reload the page after changing permissions.
- If a bank is missing, check [provider coverage](https://enablebanking.com/knowledge-base).
  Cents only lists personal connections. You can still import euro statements by CSV.

Cents checks the [bank’s consent limit](https://enablebanking.com/docs/api/reference)
when you connect or renew and requests the longest period the bank allows.
The bank confirms the actual expiry. Existing authorizations keep their current
expiry until renewal. Renewal keeps the original bank and country. Cents only
links accounts reported in EUR. If there are none, it does not create a connection.

### Returning to Accounts in a development build

- **Choose a destination.** If you have an active, unlinked account, choose
  where each euro account goes or create a new account. Cents keeps the
  opening balance and waits for confirmation before downloading anything.
  If there are no eligible accounts, Cents creates new ones automatically.
  Accounts the bank reports with identical labels and endings can only go
  into new accounts. Renewals keep existing links.
- **Cancel.** You can resume the choice in Accounts for ten minutes. On
  cancellation or expiry, Cents discards the choice and asks the bank to
  revoke the permission. If the app restarts while you are choosing or the
  bank does not confirm revocation, check permissions at the bank before
  retrying. Upgrading Cents leaves previous links in place.
- **Setup interrupted.** Reopen **Set up Enable Banking** to download the
  same public certificate and continue registration. Enter the password again
  when prompted. If the last step lost its response, check the connection first.
- **Account missing.** The count covers only accounts the bank returned.
  Cents distinguishes known non-euro accounts from incomplete details. If
  the bank omitted an account, check the accounts you authorized with it.
  You can also import a statement in euros.
- **Sync queued.** The connection is saved. Check its status in Accounts
  before looking for transactions to review. If the queue failed, use
  **Retry sync**. With multiple connections, select the right bank first.
- **Renewal changed.** Check the current connection and its expiry. A stale
  renewal, a repeated account or an incomplete replacement must leave the
  previous links intact. Start a new renewal from the existing connection
  if it still needs one.

In account details, the latest attempt covers the whole connection. The
last transaction check belongs to one account and can advance even on
a quiet day. The latest bank entry is the most recent booking date sent by
the bank, including pending entries. A successful download can lack a new
balance. Cents labels a previous observation and compares verified closes only.

If the next recurring entry is due within seven days and its account needs
attention, the dashboard links to that account. Opening it does not start
another download. Other accounts that need attention appear under **More details**.

### Register your application

The guided flow in the Docker image uses
[restricted personal access](https://enablebanking.com/docs/api/linked-accounts/)
for individual, non-commercial use with your own EUR accounts. Each owner
registers their own application and accepts the provider's
[terms](https://enablebanking.com/terms/). Do not offer your registered
application as a public banking service. Check Enable Banking's terms and
current bank coverage before registering.

1. Open Cents as the owner at the [configured HTTPS origin](operations.md#https-and-phones).
   In **Accounts → Set up Enable Banking**, select **Create certificate**.
2. Download the public certificate and copy the redirect URL. Open the
   [provider panel](https://enablebanking.com/cp/applications), register for Production
   and account information (AIS), upload the certificate and paste the complete URL.
3. Choose **Activate by linking accounts** in the panel. Link each account, then copy
   your application ID. You can reopen the wizard to retrieve the same certificate.
4. In Cents, select **I’ve registered my application**. Enter the ID and confirm your
   Cents password. Cents checks this locally and signs a request to the provider.
   After verification, choose your bank country and bank and authorise access in the bank’s own flow.
   Never paste bank credentials or a provider dashboard token into Cents.

The private key, certificate and registration live under `/app/state/banking`.
Keep the directory private (UID 10001, mode 700, key mode 600). A full volume
snapshot includes these files. In-app ZIPs exclude them. The personal application is bound
to the owner who activated it. Adding another active user pauses personal bank
access and new sync jobs until the original owner is the only active user again.

When changing the domain or HTTPS port, update `APP_ORIGIN` and your proxy.
Open **Accounts → Set up Enable Banking**, copy the new redirect URL and update
your existing application in the provider panel. Select **I’ve updated the address**
and confirm the same application ID and your Cents password. Cents keeps the
certificate and private key and resumes sync after verification.

If the private key is lost or compromised, revoke access at the bank and provider
before registering again. External credentials take precedence over this wizard.

### Manual configuration

Cents does not supply a bank connection or a shared API key. Check your
provider's terms and bank coverage. Register an application with
[Enable Banking](https://enablebanking.com/docs/faq/) and set the HTTPS
redirect URL to the exact callback path below, including the final slash.
For restricted use, follow the provider's [own-account linking instructions](https://enablebanking.com/docs/api/linked-accounts).
Authorise the linked accounts again from Cents when connecting.

Add the following to the [HTTPS override](operations.md). Merge the environment
keys into the existing map. Keep the private key outside this checkout and
readable only by the relevant operator and container UID 10001.

```yaml
services:
  app:
    environment:
      ENABLE_BANKING_APP_ID: your-application-id
      ENABLE_BANKING_PRIVATE_KEY_PATH: /run/secrets/bank.pem
      ENABLE_BANKING_REDIRECT_URL: https://money.example.org/bancos/enable-banking/callback/
      ENABLE_BANKING_RETURN_ORIGIN: https://money.example.org
    volumes:
      - /path/outside/repository/bank.pem:/run/secrets/bank.pem:ro
```

Recreate the service, open Accounts, connect the bank and review the
destination of each account. Renew consent when prompted by your bank.
The scheduled worker checks the daily sync slot. If a provider rate-limits
a request, wait before retrying. Never paste the callback URL or API logs
into an issue. Removing configuration does not revoke a bank's consent.
