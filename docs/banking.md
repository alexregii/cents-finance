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
