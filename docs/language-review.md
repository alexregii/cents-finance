# Language and device checks

The development build offers Spanish, English, French and German. The phone
and reading checks below require a person. Keep them separate from Playwright
results, even on a browser that simulates a phone or a passkey.

## What the words mean

| Español | English | Français | Deutsch |
|---|---|---|---|
| Saldo inicial | Opening balance | Solde initial | Anfangsbestand |
| Saldo de cierre | Closing balance | Solde de clôture | Endsaldo |
| Tipo de saldo | Balance type | Type de solde | Saldoart |
| Conciliación | Reconciliation | Rapprochement | Abgleich |
| Importe | Amount | Montant | Betrag |
| Concepto | Description | Libellé | Buchungstext |
| Ingreso | Income | Revenu | Einnahme |
| Gasto | Expense | Dépense | Ausgabe |
| Traspaso | Transfer between own accounts | Virement interne | Umbuchung |
| Reembolso | Refund | Remboursement | Erstattung |
| Posible duplicado | Possible duplicate | Doublon possible | Mögliches Duplikat |
| Objetivo de ahorro | Savings goal | Objectif d’épargne | Sparziel |

Ask a native speaker to review complete screens and read the actions back in
their own words. Include an uncategorized payment, a repeated debit with a
different balance immediately after it, a failed search, a refund, a transfer
with a fee and a monthly contribution toward an annual target. Check singular,
plural and zero counts, including the text a screen reader announces.

## Phone and desktop

Use an isolated test installation on private HTTPS with invented data.
Record the commit, OS, browser, language, viewport, text size, result and a
short reproduction. Keep account names, URLs, credentials and passkey IDs
out of reports. Repeat on Safari on iPhone, Chrome on Android and desktop.

1. Start a blank ledger. Check the detected language, choose a different one
   and set the time zone. Paste `1 234,56` in French or `-1.234,56` in German.
   Reload the summary and verify the sign and every cent.
2. Rename a category. Change language and restart twice. The account,
   category, CSV profile and ledger day should remain unchanged. The language
   controls, dates and accessible labels should follow the new selection.
3. Install on the home screen and open each shortcut. Enlarge text. Check
   focus, reachability above the keyboard and overflow at narrow widths.
   Include 360 px and 390 px in the browser checks.
4. Register a passkey, sign out, cancel the next prompt and use the password.
   Sign out again, use the passkey and check that another open tab locks
   on logout. Use a disposable device profile or remove the test passkey.
5. On a simulated bank return check the distinction between an authorization,
   a queued sync and a completed sync. Try an empty return, a partial result
   and a lost setup response. Use fictional [CSV samples](banking.md#csv-first)
   to check manual import and recovery. Record real bank consent separately
   only in an explicitly authorized test.
6. With a saved entry on 31 December, switch to a device zone already in
   January. Check the suggested day, monthly report and reconciliation.
   Test the privacy switch on previews. Check backups by restoring to a
   separate test installation.
7. Give an expense a matching rule and explain the proposed category in
   your own words. Dismiss the suggestion and verify the row stays pending.
   Reload, accept once and undo. Repeat from the history in Settings after
   changing the category. Check the message and the later edit. With privacy
   enabled, check both the visible text and the screen reader output for
   amounts or limits.
8. Preview an [example statement](../examples/csv/eu). Read the dates,
   currency, charges and credits aloud. Check that the first three rows
   are a sample and that saving a batch and booking its entries are separate
   decisions. Confirm the final balance in the summary after reloading.

## First use with ten people

Prepare Docker and SSH access to an empty, isolated environment for each
person. Obtain consent first. Start the clock when the participant receives
the setup instructions. Stop when they reach the first summary. Record help
requests and elapsed time separately. Count only unassisted completions under
five minutes toward the proposed target of eight people out of ten.

After timing, ask each person to import the fictional statement, find the
balance, and explain how an expense differs from a transfer between their own
accounts. Keep one anonymous row per person using the outline below. Record
the step where someone got stuck instead of any data they entered.

| Participant | Language | Device | Seconds to summary | Help | Import | Balance | Transfer | Sticking point |
|---|---|---|---:|---|---|---|---|---|
| 01 | | | | | | | | |

Report the number tested, the number who met the target and the most
frequent points of confusion. Leave the result unmeasured until sessions
have actually taken place.
