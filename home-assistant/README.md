# BillsToCalendar: Home Assistant side

Optional. The calendar works on its own. This adds three things on top:

- a `sensor.bills_tracker` that parses every bill event on the calendar
- morning phone notifications for bills due soon or overdue
- **Mark paid** and **Snooze 3 days** buttons on those notifications, which write back to the calendar through the Apps Script web endpoint

Everything is in one [package](https://www.home-assistant.io/docs/configuration/packages/) file, `bills_package.yaml`.

## What's in the package

| Piece | What it does |
|---|---|
| `sensor.bills_tracker` | Hourly (and on demand) reads the bills calendar from 30 days back to 90 days ahead, and parses each event's `BILLSMETA` block. **State** = bills needing attention (unpaid, not informational, due within 7 days or overdue). **Attributes:** `bills`, `unpaid`, `overdue`, `due_soon`, `upcoming`, `informational`, `recently_paid`, the counts, `total_outstanding`, `next_due_days` and `months`, all ready for dashboard cards. |
| **Bills - Daily Due Date Evaluation** (automation) | At 07:40 each day: bills due in 1–3 days get a quiet notification, bills due today a high-priority one, and overdue bills a persistent notification that repeats daily until paid. One automation covers every bill, so there's nothing to cancel when a bill is paid early, snoozed or deleted. Informational bills (direct debits) are never notified. Fire the event `bills_evaluate_now` to run it immediately. |
| **Bills - Handle Notification Actions** (automation) | Handles the **Mark paid** and **Snooze 3 days** buttons. It POSTs to the web endpoint and, on success, clears the notification and refreshes the sensor. On any failure it leaves the notification in place so you can retry, and tells you why. Success means HTTP 200 **and** `ok: true`, because the script answers HTTP 200 even for errors. |
| `rest_command.bills_mark_paid` / `bills_snooze` | The two POSTs. The URL and the payloads (which carry the token) come from `secrets.yaml`. |

Each notification also has an **Open email** button, which goes to the Gmail thread for Gmail-sourced bills, or **View bills** for bills you entered by hand.

Dashboards aren't included. Build cards from the `sensor.bills_tracker` attributes to suit your own setup.

## Setup

1. **Deploy the web endpoint** (step 8 in the main README) and copy its `/exec` URL. Copy the `SHARED_TOKEN` from the log of `setup()`.
2. **Add your bills calendar to Home Assistant** using the [Google Calendar integration](https://www.home-assistant.io/integrations/google/), and note its entity ID.
3. **Turn on packages** if you haven't already. In `configuration.yaml`:
   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```
4. **Copy `bills_package.yaml`** into your `packages/` folder, then replace:
   - `calendar.bills` with your bills calendar's entity ID (4 places)
   - `notify.mobile_app_your_phone` with your phone's notify service (4 places). Actionable notifications need the [Companion app](https://companion.home-assistant.io/docs/notifications/actionable-notifications/). The colours, channels and persistence used are Android features.
   - `/lovelace/0` with the dashboard the **View bills** button should open
5. **Add the three secrets** to `secrets.yaml`, as in `secrets.example.yaml`.
6. **Restart Home Assistant** (Developer tools → YAML → Check configuration first).
7. **Test it.** Fire the event `bills_evaluate_now` (Developer tools → Events). If anything is due within 3 days or overdue, you'll get a notification. Press **Mark paid** and the calendar event should turn green with a ✅.

## Notes

- Home Assistant's Google Calendar integration keeps a local copy that can lag behind by up to ~15 minutes. After a button press, the handler forces a sync, refreshes, waits, and does it all a second time.
- If you change the web endpoint's code, publish a **new version** of the deployment (Deploy → Manage deployments → Edit → New version). Otherwise the `/exec` URL keeps running the old code.
