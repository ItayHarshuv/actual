# Israeli bank importer

This private worker imports Bank Hapoalim current-account and Visa CAL card
transactions into Actual. It is designed to run as a second Railway service
beside the Actual server.

It uses browser automation, not an official bank API. Bank-site changes,
password changes, and authentication challenges can interrupt synchronization.
Review its logs and keep the Railway volume private.

## Railway service

1. Create another service in the same Railway project from this repository.
2. Set its Dockerfile path to `Dockerfile.importer.railway`.
3. Attach a persistent volume mounted at `/data`.
4. Generate a public domain only when Hapoalim SMS approval is needed.
5. Add `ISRAELI_BANK_IMPORTER_CONFIG` as a secret variable. You may set
   `SCHEDULE`, `TZ`, `DRY_RUN`, and `OTP_SUBMISSION_TOKEN` separately.

The worker runs once at startup. If `SCHEDULE` is configured, it remains active
and runs on that cron schedule. A reasonable starting value is `0 */6 * * *`.
The default timezone is `Asia/Jerusalem`.

## Sync banks on demand

To show **Sync banks now** on Actual's **Bank Sync** page:

1. Set the same `BANK_IMPORTER_SYNC_TOKEN` secret on the Actual server and the
   importer worker. Generate it with `openssl rand -hex 32`.
2. Set `BANK_IMPORTER_URL` on the Actual server to the worker's private address,
   for example `http://bank-importer.railway.internal:3000`. Use the worker's
   `PORT` or its default of `3000`. See
   [Railway private networking](https://docs.railway.com/networking/private-networking).
3. Deploy both services with these changes and open the budget configured in
   the worker's `actual.syncId`.

The button runs the configured imports immediately or shows the current run if
one is already active. Scheduled imports continue on the configured schedule.
If Hapoalim requests an SMS code, use the OTP submission steps below.

## Secret configuration

The value of `ISRAELI_BANK_IMPORTER_CONFIG` is JSON:

```json
{
  "actual": {
    "serverURL": "https://your-actual-server.up.railway.app",
    "password": "actual-server-password",
    "syncId": "actual-budget-sync-id",
    "budgetPassword": "optional-budget-encryption-password"
  },
  "banks": [
    {
      "companyId": "hapoalim",
      "credentials": {
        "userCode": "bank-user-code",
        "password": "bank-password"
      },
      "targets": [
        {
          "actualAccountId": "actual-account-id",
          "sourceAccountNumbers": "all"
        }
      ]
    },
    {
      "companyId": "visaCal",
      "credentials": {
        "username": "cal-username",
        "password": "cal-password"
      },
      "targets": [
        {
          "actualAccountId": "actual-card-account-id",
          "sourceAccountNumbers": ["1234"]
        }
      ]
    }
  ],
  "importFromDate": "2026-11-05",
  "pendingGraceDays": 7,
  "dryRun": true
}
```

`importFromDate` is optional. Set it to the first date you want imported, as
`YYYY-MM-DD`. The worker asks the bank for transactions from that date and
skips anything older, including on later redeploys. Omit it to keep the default
window of about two years. Changing this value does not delete transactions
already stored in Actual.

`sourceAccountNumbers` contains Hapoalim account identifiers or CAL card last
four digits returned by the scraper. Use `"all"` for an initial dry run; the
worker logs unmapped source identifiers without printing credentials.

Use `sessionToken` instead of `password` in the `actual` object when the Actual
server is configured for token authentication.

## Safe rollout

1. Start with `"dryRun": true` and confirm both institutions and mappings in
   Railway logs.
2. Change it to `false` and run once with no `SCHEDULE`.
3. Check imported payees, rules, pending entries, and foreign-currency values in
   Actual.
4. Add `SCHEDULE=0 */6 * * *` after the first import looks correct.

Never commit the JSON configuration or paste credentials into source files.
Railway secret variables are exposed to the worker process, while `/data`
contains its downloaded Actual data, Chromium profile, and pending state.

## Transaction behavior

- Completed transactions are cleared and deduplicated with stable import IDs.
- Transactions dated before `importFromDate` are ignored. Completed transactions
  already in Actual remain until you delete them.
- Pending Hapoalim and CAL transactions are uncleared.
- When settlement can be matched, the pending row is updated in place.
- A pending row absent from the source for seven days is removed unless it was
  manually cleared or reconciled.
- USD and EUR purchases use Actual's foreign amount/currency columns and an
  estimated ILS amount while pending.
- Other currencies keep the provisional/final ILS amount in the normal Amount
  column and append the original amount and ISO currency to Notes.
- Actual transaction rules run when a transaction is first imported.

The pending ILS value is an estimate because CAL does not expose a final
conversion until settlement. Settlement replaces it with CAL's final amount.

## Authentication maintenance

The browser profile is persisted under `/data/chrome-data`. Hapoalim may send
an SMS when it does not recognize that browser. To handle this:

1. Generate a strong secret, for example with `openssl rand -hex 32`, and set it
   as the Railway variable `OTP_SUBMISSION_TOKEN`.
2. Generate a Railway public domain for the importer service.
3. When the log contains `"event":"hapoalim_otp_required"`, submit the SMS code:

```sh
curl -X POST https://your-importer.up.railway.app/otp \
  -H "Authorization: Bearer YOUR_OTP_SUBMISSION_TOKEN" \
  -d "code=123456"
```

The endpoint accepts a code only while Hapoalim is waiting for one and never
logs or stores it. It waits for five minutes. The successful browser profile is
kept on the Railway volume, so Hapoalim may skip SMS approval on later runs.

`GET /health` reports whether the importer is currently waiting for a code.
Keep the public domain and submission token private. Password changes require
updating the Railway secret and redeploying.

## N26 with an ILS budget

N26 is an optional source in this worker. Use a dedicated Actual account with
EUR as its account currency and ILS as the budget currency. If backfilling an
existing N26 account, seed Actual with the EUR statement balance immediately
before the first import date. Check that the opening entry has its original EUR
amount and the ILS value for that date.

### Authorize and probe

1. Create a [restricted Enable Banking production application](https://enablebanking.com/docs/api/control-panel/)
   and link your own N26 account. Register an HTTPS redirect URL you control.
   The setup command reads the callback URL from your local terminal.
2. Build the API and importer from the repository root.

   ```sh
   yarn workspace @actual-app/api build
   yarn workspace @actual-app/israeli-bank-importer build
   ```

3. In a private terminal session, set `N26_ENABLE_BANKING_APP_ID` and
   `N26_ENABLE_BANKING_PRIVATE_KEY`. The latter is the full PEM key, including
   its line breaks. Run the setup command with your N26 country code and the
   exact registered HTTPS redirect URL.

   ```sh
   node packages/israeli-bank-importer/dist/index.cjs --authorize-n26 COUNTRY REGISTERED_HTTPS_REDIRECT_URL
   ```

   Open the authorization link, approve access in N26, and paste the final
   redirect URL into the terminal prompt. Use the account UID printed beside
   the matching account. Keep the key and callback URL private.

4. Set `N26_IMPORTER_CONFIG` in the same terminal.

   ```json
   {
     "accountUid": "enable-banking-account-uid",
     "actualAccountId": "actual-n26-account-id",
     "importFromDate": "2026-11-01",
     "dryRun": true
   }
   ```

   Run the probe. It checks that the linked account exposes an EUR balance
   and that booked transactions have stable IDs. It uses the same background
   requests as the scheduled worker and does not open the Actual budget.

   ```sh
   node packages/israeli-bank-importer/dist/index.cjs --probe-n26
   ```

### Run and reconcile

Set the three N26 variables on the importer service after the probe succeeds.
The existing Actual and Israeli bank settings still supply the budget and
Hapoalim/CAL connections. N26 defaults to dry run. For a local N26-only run,
supply the existing `actual` settings in `ISRAELI_BANK_IMPORTER_CONFIG` with
`"banks": []`, use a private local `IMPORTER_STORAGE_DIR`, and omit the schedule.

In `n26_import_result`, check the fetched, eligible, and deferred counts.
When ready for the first live import, set `dryRun` to `false` in the N26
configuration and run once. Match Actual's EUR balance to the N26 statement,
check the converted ILS amounts, and rerun the same import to verify zero
additions. Then use the existing cron schedule. If N26 consent expires, repeat
authorization and update the account UID while keeping the same Actual account
and import start date.

Booked debits, credits, and refunds preserve their signed EUR cents. The ILS
amount uses the Bank of Israel representative rate on the booking date or the
most recent published date before it. Missing rates defer the affected rows for
retry. Actual's foreign-account revaluation handles subsequent rate changes.

For confirmed Hapoalim–N26 transfers, review both imported entries. Use the
actual ILS principal for both sides, keeping the N26 entry's original EUR
amount. Record separately charged fees separately. In All Accounts, select the
two opposite ILS entries and choose **Make transfer** to link the existing rows.

### CSV fallback

Export English account activity from [N26 on the web](https://support.n26.com/en-eu/account-and-personal-details/bank-statements-and-confirmations/how-to-get-bank-statement-n26).
Use `"csvFile": "/absolute/path/to/n26.csv"` in place of `accountUid`. The path
must be readable by the worker. Use a one-shot local run, export whole days,
and keep the CSV private. The importer uses the EUR amount column and the same
conversion and dry-run settings. When switching between CSV and Enable Banking,
choose a cutover date after the last imported day from the other source.
