# BillsToCalendar

A Google Apps Script that scans your Gmail every hour for bills and puts each one on a dedicated Google Calendar on its due date. It marks bills as paid when the payment confirmation arrives, and colours them by urgency. A small web endpoint also lets [Home Assistant](https://www.home-assistant.io/), or anything else, mark a bill paid or snooze it.

The calendar is the single source of truth. Your phone's calendar app becomes the bill tracker, and Home Assistant (optional) is just a view and notifier on top.

It's built around Australian bills: BPAY biller codes, `$` amounts, and day-first dates (`DD/MM/YYYY`, never `MM/DD`).

## What it does

**Finds bills.** Each run searches recent mail with a broad Gmail query, then judges every candidate on its content:

- **Excluded outright:** payment receipts and confirmations, and anything showing a zero balance. Receipts often still carry a BPAY block and a "Date due".
- **Scored on signals:** a BPAY biller code (+3), a due date (+2), an amount due (+2), a known biller from your registry (+1), bill-like wording (+1), direct-debit wording (+1), and "invoice / bill / renewal / rego" in the subject (+1). A score of 4 or more counts as a bill.
- **PDF bills:** when the date or amount is only in an attached PDF, the PDF is converted to text through Google Drive (OCR). The temporary copy is deleted straight away.
- **Forwarded bills:** for a bill someone forwarded to you, the original biller is recovered from the forward wrapper.
- **Loyalty and rewards emails** (Flybuys, Everyday Rewards, Velocity and similar) are never treated as bills.

**Leans towards including a bill rather than missing one.** A probable bill that can't be dated is never silently dropped. If it has a PDF, a BPAY block or a labelled amount due, the thread gets a `Bills/Needs review` label and is retried on later runs. Anything else that's skipped is written to the log, so nothing disappears unseen.

**Writes calendar events.** Each bill becomes an all-day event on its due date, titled like `Example Energy — A-1234567 $227.06`. The colour shows urgency:

| Colour | Meaning |
|---|---|
| Tomato (red) | Overdue |
| Banana (amber) | Due within `DUE_SOON_DAYS` (default 3) |
| Graphite (grey) | Upcoming |
| Basil (green) | Paid (title gets a ✅) |

Bills paid by direct debit are marked informational: the title is prefixed with `~` and they're never notified. This comes from your `DIRECT_DEBIT_BILLERS` list, or from wording in the email that commits to an automatic debit. Re-scanning is idempotent: each event is keyed to its Gmail message, so it's updated in place rather than duplicated.

**Marks bills paid automatically.** Payment confirmation emails are matched back to the unpaid event on biller + amount + reference, then biller + amount, then biller + reference. The earliest due date wins ties. The event is marked paid in place and keeps its original due date. A confirmation with no amount only counts if it's from a known biller, includes the reference, and uses strong confirmation wording.

**Adopts bills you enter by hand.** Any event you add to the bills calendar *after* setup is adopted as a bill. The title is parsed for an amount:

| Title | Result |
|---|---|
| `Council rates $250.00` | biller "Council rates", amount 250 |
| `Car rego due ~$450` | amount 450, flagged as approximate |
| `Vet` | adopted with no amount |
| `~Friend borrowed $200` | informational only (leading `~`), never notified |

Events created *before* setup are never touched. Recurring events are skipped.

**Keeps state in two places.** Every event the script owns stores its data in the event's private extended properties *and* in a `BILLSMETA` block in the description. The second copy exists because Home Assistant's `calendar.get_events` only returns the title, description and dates.

## Setup

1. **Use a dedicated calendar.** In Google Calendar, create a new calendar just for bills. Copy its ID from **Settings → (the calendar) → Integrate calendar → Calendar ID**.
2. **Create the project.** Go to [script.google.com](https://script.google.com) → **New project**, and replace `Code.gs` with this repo's `Code.gs`.
3. **Add the manifest.** In **Project Settings** (⚙️), tick **Show "appsscript.json" manifest file in editor**, then replace `appsscript.json` with this repo's version. It switches on the advanced **Calendar** and **Drive** services and lists the permissions the script needs. Set `timeZone` to your own [time zone](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones).
4. **Fill in your settings.** At the top of `Code.gs`, edit `CONFIG` and the `BILLERS` registry (see [Configuration](#configuration)). Every example value shipped in this repo is fake.
5. **Authorise and initialise.** Select `setup` in the function dropdown and click **Run**. Because it's your own unverified script, Google shows a "Google hasn't verified this app" screen. Click **Advanced → Go to (project name)** and allow it. `setup`:
   - generates a random shared token for the web endpoint and stores it in Script Properties (`SHARED_TOKEN`)
   - records the install time (`INSTALL_TS`), so only events created after this point are ever adopted
   - creates the Gmail labels

   The token is printed to the execution log so you can copy it into Home Assistant. Treat it like a password.
6. **Add the hourly trigger.** Open **Triggers** (⏰) → **Add Trigger** → function `runHourly`, event source **Time-driven**, type **Hour timer**, **Every hour**.
7. **Backfill (optional).** Run `runBackfill` once to pick up bills from the last 180 days (`BACKFILL_DAYS`). It's safe to re-run.
8. **Deploy the web endpoint (optional, for Home Assistant).** Click **Deploy → New deployment → Web app**, with **Execute as: Me** and **Who has access: Anyone**. Access has to be "Anyone" so Home Assistant can POST without a Google login. The shared token in the request body is what authenticates the caller. Copy the `/exec` URL.

   A web app deployment is a frozen version. If you change the code later, use **Deploy → Manage deployments → Edit → New version** for the endpoint to pick up the change.

### Permissions it asks for

| Scope | Why |
|---|---|
| Gmail (modify) | Search for bills and add or remove its labels |
| Calendar | Create and update the bill events |
| Drive + Documents | Turn PDF attachments into text (temporary Google Doc, deleted straight away) |
| External requests | Listed in the manifest, but not used by the current code. You can remove it if you like. |
| Script triggers | Run on the hourly timer |

## Configuration

### `CONFIG` (top of `Code.gs`)

| Setting | Example | What it's for |
|---|---|---|
| `CALENDAR_ID` | `'your-bills-calendar-id@group.calendar.google.com'` | The dedicated bills calendar. |
| `TZ` | `'Australia/Sydney'` | Your time zone. Keep it the same as `timeZone` in `appsscript.json`. |
| `DIRECT_DEBIT_BILLERS` | `['example health fund', 'example internet']` | Lower-case fragments of biller names you pay by direct debit. Their bills are informational and never notified. |
| `LABEL_DONE` / `LABEL_REVIEW` / `LABEL_PAID` | `'Bills/Processed'`, `'Bills/Needs review'`, `'Bills/Paid'` | Gmail labels the script uses. |
| `LOOKBACK_DAYS` | `3` | How far back each hourly run looks. |
| `BACKFILL_DAYS` | `180` | How far back `runBackfill` looks. |
| `DUE_SOON_DAYS` | `3` | When an upcoming bill turns amber. |
| `COLOR` | `{ overdue: '11', dueSoon: '5', upcoming: '8', paid: '10' }` | Google Calendar colour IDs per state. |
| `INFORMATIONAL_PREFIX`, `MARK_PAID`, `MARK_INFO` | `'~'`, `'✅ '`, `'~ '` | Title markers. |
| `MAX_THREADS` | `150` | Maximum threads examined per search. |

### `BILLERS` registry

Optional, but it makes titles and payment matching better. Each entry looks like this:

```js
{ name: 'Example Energy', from: ['example-energy.com.au'],
  refPatterns: [/Account\s*number[:\s]*([A-Z]-[A-Z0-9]{6,})/i],
  bodyHasDueDate: false }
```

- `name`: shown in the event title, and used to match payment confirmations.
- `from`: the sending domain(s). Subdomains match too, and matching is on whole domain parts, so `notmybank.com.au` never matches `mybank.com.au`.
- `refPatterns`: regexes whose first capture group is your account, customer or policy number. The first match wins.
- `bodyHasDueDate: false`: for billers that only put the due date in the PDF. The PDF is read before scoring.

The registry only boosts confidence. It's never required: an unknown sender with a BPAY block and a due date is still picked up as a bill.

### Script Properties

| Property | Set by | What it's for |
|---|---|---|
| `SHARED_TOKEN` | `setup` | Shared secret for the web endpoint. |
| `INSTALL_TS` | `setup` | Install time. Only events created after it are adopted. |

## Web endpoint

`POST` JSON to the web app's `/exec` URL:

```json
{ "token": "<SHARED_TOKEN>", "action": "markPaid", "eventId": "<calendar event id>" }
{ "token": "<SHARED_TOKEN>", "action": "snooze",   "eventId": "<calendar event id>", "days": 3 }
{ "token": "<SHARED_TOKEN>", "action": "ping" }
```

- Identify the bill by `eventId`, which is in the `evid=` line of the event's `BILLSMETA` block, or by Gmail `msgId`.
- `eventId` can be sent as `<eventId>@<YYYY-MM-DD>` (the due date a notification was showing). Snoozing is then anchored to that date, so pressing the same notification button twice only moves the bill once.
- Responses look like `{ "ok": true, ... }` or `{ "ok": false, "error": "unauthorised" | "event_not_found" | "bad_json" | "unknown_action" | ... }`.

The Home Assistant side is in [`home-assistant/`](home-assistant/): a ready-made package with the bills sensor, morning due/overdue notifications, and the **Mark paid** / **Snooze** buttons wired to this endpoint.

## Functions you can run from the editor

| Function | What it does |
|---|---|
| `setup()` | One-off initialisation (token, install time, labels). |
| `runHourly()` | The real job: find bills, match confirmations, adopt manual events, refresh colours. The trigger calls this. |
| `runBackfill()` | Re-scans the last `BACKFILL_DAYS` days. Idempotent. |

## About this project

Built with AI assistance from [Claude](https://claude.ai) (Anthropic). Review the code, and check what it does against your own mailbox, before relying on it to tell you when bills are due.

## License

[MIT](LICENSE) © Tammo32
