/**
 * BillsToCalendar — Gmail → Google Calendar bill tracker
 * =====================================================
 * Calendar is the single source of truth. Home Assistant is view + notifier only.
 *
 * SETUP (see README.md for the full walkthrough)
 * ----------------------------------------------
 * 0. Fill in the "Your settings" part of CONFIG and the BILLERS registry below.
 * 1. script.google.com → New project → paste this file.
 * 2. Services (+) → add "Google Calendar API"  (identifier: Calendar, v3)
 *                 → add "Google Drive API"     (identifier: Drive,    v3)
 *    The ADVANCED Calendar service is mandatory: CalendarApp cannot write
 *    extendedProperties or colorId.
 * 3. Project Settings → tick "Show appsscript.json" and confirm oauthScopes
 *    (see the block at the bottom of this file for the exact list).
 * 4. Run setup_() once from the editor. It will:
 *      - mint and store a shared token (printed to the log — copy it into HA)
 *      - stamp the adoption install timestamp (forward-only guard)
 *      - create the Gmail labels
 *    Then read the log and copy BILLS_TOKEN into HA's secrets.yaml.
 * 5. Triggers → add a time-driven trigger: hourly → run `runHourly`.
 * 6. Deploy → New deployment → Web app
 *      Execute as: Me
 *      Who has access: Anyone
 *    (Access must be "Anyone" so HA can POST without a Google login; the
 *     shared token in the body is what actually authenticates the caller.)
 *    Copy the /exec URL into HA's secrets.yaml as bills_endpoint.
 *
 * STATE MODEL
 * -----------
 * Every event this script owns carries BOTH:
 *   (a) extendedProperties.private  — the real, structured record
 *   (b) a BILLSMETA block in the description + a marker in the summary
 * (b) exists because HA's calendar.get_events returns ONLY summary,
 * description and dates. Without the description block HA cannot tell a paid
 * bill from an unpaid one. (a) and (b) are written together, always.
 */

/* ============================== CONFIG ============================== */

var CONFIG = {
  // ---------- Your settings (the example values below are fake — replace them) ----------
  // The calendar bills are written to. Use a dedicated calendar: every event on it
  // created after setup is treated as a bill. Find the ID in Google Calendar →
  // Settings → (your calendar) → Integrate calendar → Calendar ID.
  CALENDAR_ID: 'your-bills-calendar-id@group.calendar.google.com',
  // Your time zone (IANA name). Keep it the same as "timeZone" in appsscript.json.
  TZ: 'Australia/Sydney',

  // Gmail labels
  LABEL_DONE:   'Bills/Processed',
  LABEL_REVIEW: 'Bills/Needs review',
  LABEL_PAID:   'Bills/Paid',

  // How far back to look on each run. Keep small; the hourly trigger means
  // 3 days is plenty of slack for an outage, and idempotency makes re-scans free.
  LOOKBACK_DAYS: 3,

  // Only used by the one-off backfill helper
  BACKFILL_DAYS: 180,

  // Colour by state. Google Calendar colorIds (event-level):
  //   11 Tomato (red) | 5 Banana (amber) | 8 Graphite (grey) | 10 Basil (green)
  COLOR: { overdue: '11', dueSoon: '5', upcoming: '8', paid: '10' },
  DUE_SOON_DAYS: 3,

  // Informational-only billers: tracked and displayed, never notified.
  // Matched case-insensitively against the resolved biller name (lower-case
  // fragments are fine). List the billers you pay by direct debit, e.g.
  // ['example health fund', 'example internet'].
  DIRECT_DEBIT_BILLERS: ['example health fund', 'example internet'],

  // A leading "~" in a manually-entered event title means informational-only.
  INFORMATIONAL_PREFIX: '~',

  // Visible summary markers
  MARK_PAID: '✅ ',   // white heavy check mark
  MARK_INFO: '~ ',   // tilde + space

  MAX_THREADS: 150,
  OCR_TEMP_FOLDER: 'BillsToCalendar OCR temp'
};

var META_BEGIN = '--- BILLSMETA v1 ---';
var META_END   = '--- END BILLSMETA ---';

/* ========================= BILLER REGISTRY ========================= */
/**
 * The registry is a CONFIDENCE BOOST and a reference-extraction hint.
 * It is never the gate: an unknown sender with a BPAY block and a due date
 * is still classified as a bill. Equally, a known sender whose mail looks
 * like a receipt is still rejected.
 *
 * refPatterns: ordered; first match wins. Used for the event title and for
 * matching payment confirmations back to the bill.
 * bodyHasDueDate:false  => go straight to the PDF (saves an OCR-less pass).
 */
// ---------- Your billers (examples below are fake — replace with your own) ----------
// name:           shown in the event title and used to match payment confirmations
// from:           sending domain(s); subdomains match too (mail.example.com.au)
// refPatterns:    regexes whose first group is your account / customer / policy number
// bodyHasDueDate: false if the email body never has the due date (it's only in the PDF)
// An empty list works too: the registry only boosts confidence, it never gates.
var BILLERS = [
  { name: 'Example Energy',    from: ['example-energy.com.au'],
    refPatterns: [/Account\s*number[:\s]*([A-Z]-[A-Z0-9]{6,})/i],
    bodyHasDueDate: false },
  { name: 'Example Internet',  from: ['example-internet.com.au'],
    refPatterns: [/customer\s*number[:\s]*(\d{5,})/i, /Bill\s*number[:\s]*(\d{5,})/i],
    bodyHasDueDate: true },
  { name: 'Example Insurance', from: ['example-insurance.com.au'],
    refPatterns: [/Policy\s*(?:number|no\.?)[:\s]*([A-Z0-9\-]{6,})/i],
    bodyHasDueDate: true }
];

/* ====================== CLASSIFIER VOCABULARY ====================== */

// Hard exclusions. If any of these matches, the message is NOT a bill,
// regardless of how many bill-ish signals it also carries. Receipts very
// often carry a full BPAY / bank-deposit block and a "Date Due" line.
var RE_CONFIRMATION = new RegExp([
  'receipt for your payment',
  'thanks?\\s+(?:you\\s+)?for your payment',
  'thanks for your bill payment',
  'payment (?:has been )?received',
  "we(?:'ve| have) received your (?:latest )?payment",
  'payment (?:confirmation|successful|complete)',
  'confirmation of payment',
  'your payment to',
  'this is not a tax invoice',
  'no payment (?:is )?required',
  'amount paid',
  'total amount paid',
  'order payment history',
  'renewal for the vehicle \\S+ has been successful',
  'payment receipt (?:is )?attached'
].join('|'), 'i');

// Phrases strong enough to mark a bill paid on biller + reference alone, when
// the amount is only in an attached PDF (e.g. vehicle rego renewal receipts).
// Deliberately excludes weak phrases like 'this is not a tax invoice'.
var RE_CONFIRMATION_STRONG = new RegExp([
  'receipt for your payment',
  'payment (?:has been )?received',
  "we(?:'ve| have) received your (?:latest )?payment",
  'payment (?:confirmation|successful|complete)',
  'renewal for the vehicle \\S+ has been successful',
  'payment receipt (?:is )?attached'
].join('|'), 'i');

// A zero balance outranks everything. Catches paid tax invoices whose
// "Date Due" and bank details are still printed on the page.
var RE_ZERO_BALANCE = /(?:balance\s*due|amount\s*(?:now\s*)?(?:due|owing)|total\s*due|outstanding)\s*[:|\s]*\$?\s*0(?:\.00)?\b/i;

// Primary signal: a BPAY biller code + reference block.
var RE_BPAY_CODE = /biller\s*code\s*[:|\s]*(\d{4,8})/i;
var RE_BPAY_REF  = /\bref(?:erence)?(?:\s*(?:number|no\.?))?\s*[:|\s]*([0-9][0-9 ]{5,})/i;

// Secondary: an explicit due-date label. Deliberately does NOT match
// "Balance @ 22 September 2026" (a pre-paid account balance) or "expires at ... on <date>".
// Ordered most-specific first. Scanned globally by findDueDate_(), which
// keeps the first candidate that actually parses as a date -- so a leading
// "Amount due $292.40" no longer shadows the real "Date due: 28 November".
// Deliberately does NOT match "Balance @ <date>" (a pre-paid toll-tag style
// account) or "expires ... on <date>" (an insurance expiry, not a payment date).
var RE_DUE_SCAN = new RegExp(
  '(?:' +
    'date\\s*due' +
    '|due\\s*date' +
    '|payment\\s*due(?:\\s*(?:by|on))?' +
    '|pay(?:ment)?\\s*by' +
    '|to\\s*be\\s*paid\\s*by' +
    '|scheduled\\s*(?:on|for)' +
    '|(?:will\\s+be|to\\s+be)\\s+(?:paid|debited|deducted|charged|processed)' +
      '[^.]{0,80}?\\s+on' +
    '|(?:instal?lment|payment)\\s+due(?:\\s+(?:by|on))?' +
    '|due(?:\\s+(?:by|on))?' +
  ')' +
  '\\s*[:|\\s]*([^\\n|]{4,40})', 'gi');

/**
 * Every due-date candidate in the text; the first one that parses wins.
 *
 * On a FAILED parse the scan restarts one character past the trigger, not past
 * the capture. Otherwise a weak early trigger eats the text containing a
 * stronger later one -- the bare "due" in "The amount due will be paid by
 * direct debit ... on 20 Oct 2026" swallowed the "will be paid ... on" trigger
 * and the date was lost.
 */
function findDueDate_(text) {
  if (!text) return null;
  var re = new RegExp(RE_DUE_SCAN.source, 'gi');
  var m, guard = 0;
  while ((m = re.exec(text)) !== null && guard++ < 2000) {
    var d = parseAuDate_(m[1]);
    if (d) return d;
    re.lastIndex = m.index + 1;
  }
  return null;
}

// Amount, preferring the "total/amount due" label over any loose dollar figure.
var RE_AMOUNT_LABELLED = /(?:total\s*due|amount\s*due|amount\s*payable|total\s*payable|new\s*charges|total\s*amount\s*due|balance\s*due)\s*[:|\s]*\$\s*([0-9][0-9,]*\.?[0-9]{0,2})/i;
var RE_AMOUNT_ANY      = /\$\s*([0-9][0-9,]*\.[0-9]{2})/;

var RE_BILLISH = /\b(bill|invoice|tax invoice|statement|renewal|premium|rego|registration|rates|amount due|total due|amount payable)\b/i;

var RE_DIRECT_DEBIT = /(direct\s*debit|will be (?:paid|deducted|debited)|automatically (?:deducted|debited|charged)|ensure your bank account has enough funds|no action (?:is )?required)/i;

// Stricter: only wording that COMMITS to money leaving automatically decides
// "informational". RE_DIRECT_DEBIT above stays a +1 scoring hint only -- a bare
// "Direct Debit makes bill payments easier" promo banner (seen on a real
// utility bill) must not silence a bill you pay yourself.
var RE_DD_COMMITTED = /(will be (?:paid|deducted|debited|charged|taken)\b[^.]{0,60}?\b(?:by|via|using|through) direct\s*debit|(?:will be|is being|has been scheduled to be) (?:automatically )?(?:deducted|debited|charged) (?:from|to) your|automatically (?:deducted|debited|charged)|ensure your bank account has enough funds|direct\s*debit (?:is |has been )?scheduled|scheduled (?:direct\s*debit|repayment|payment)\b)/i;

var RE_FWD_FROM = /^\s*(?:[>\s]*)From:\s*(?:"?([^"<\n]*?)"?\s*)?<?([^\s<>@]+@[^\s<>]+?)>?\s*$/im;

/* ============================== ENTRY POINTS ============================== */

function runHourly() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) { log_('Another run holds the lock; skipping.'); return; }
  try {
    var stats = { bills: 0, review: 0, skipped: 0, paid: 0, adopted: 0, recoloured: 0 };
    scanForBills_(CONFIG.LOOKBACK_DAYS, stats);
    scanForConfirmations_(CONFIG.LOOKBACK_DAYS, stats);
    adoptManualEvents_(stats);
    refreshColours_(stats);
    log_('runHourly done: ' + JSON.stringify(stats));
  } finally {
    lock.releaseLock();
  }
}

/** One-off: re-scan the last 180 days. Safe to re-run; inserts are idempotent. */
function runBackfill() {
  var stats = { bills: 0, review: 0, skipped: 0, paid: 0, adopted: 0, recoloured: 0 };
  scanForBills_(CONFIG.BACKFILL_DAYS, stats);
  scanForConfirmations_(CONFIG.BACKFILL_DAYS, stats);
  refreshColours_(stats);
  log_('runBackfill done: ' + JSON.stringify(stats));
}

function setup_() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SHARED_TOKEN')) {
    props.setProperty('SHARED_TOKEN', Utilities.getUuid().replace(/-/g, ''));
  }
  // Forward-only adoption guard: events created on the calendar BEFORE this
  // instant are never adopted, never recoloured, never nagged about.
  if (!props.getProperty('INSTALL_TS')) {
    props.setProperty('INSTALL_TS', new Date().toISOString());
  }
  [CONFIG.LABEL_DONE, CONFIG.LABEL_REVIEW, CONFIG.LABEL_PAID].forEach(function (n) {
    if (!GmailApp.getUserLabelByName(n)) GmailApp.createLabel(n);
  });
  log_('BILLS_TOKEN = ' + props.getProperty('SHARED_TOKEN'));
  log_('INSTALL_TS  = ' + props.getProperty('INSTALL_TS'));
  log_('Copy BILLS_TOKEN into HA secrets.yaml as bills_token.');
}

/**
 * Public entry point for the editor's Run menu. Apps Script hides functions
 * whose names end in "_", so setup_() cannot be selected there directly.
 */
function setup() { setup_(); }

/* ============================== GMAIL SCAN ============================== */

/**
 * The Gmail query is a cheap full-text PRE-FILTER, not a gate: it only has to
 * avoid fetching the body of every unrelated email in the window. Anything it
 * lets through is then judged purely on content. Note it deliberately does NOT
 * exclude the needs-review label -- a thread parked because OCR failed is
 * retried on later runs and promoted to Processed if it succeeds, which is
 * what makes the pipeline self-healing rather than one-shot.
 */
var BILL_QUERY_WORDS = '(bill OR invoice OR statement OR renewal OR rego OR ' +
  'registration OR premium OR rates OR bpay OR "biller code" OR "amount due" OR ' +
  '"total due" OR "due date" OR "date due" OR "amount payable" OR "pay by" OR ' +
  '"payment due" OR "due soon" OR repayment OR has:attachment)';

function scanForBills_(days, stats) {
  var q = 'newer_than:' + days + 'd -in:chats -in:spam -label:' +
          q_(CONFIG.LABEL_DONE) + ' ' + BILL_QUERY_WORDS;
  var threads = GmailApp.search(q, 0, CONFIG.MAX_THREADS);

  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      try {
        handleCandidate_(threads[i], msgs[j], stats);
      } catch (e) {
        log_('ERROR on msg ' + msgs[j].getId() + ': ' + e);
      }
    }
  }
}

// Loyalty / rewards programmes are never bills. A suspicious email branded as a
// loyalty programme once became an event titled "<brand> — between 00 $7.07".
// Tested against the display name as well as the address, because spoofed
// senders borrow the brand name from any domain. A registry biller or a BPAY
// block still wins, so a real bill that mentions points is never dropped.
var RE_NOT_A_BILLER = /\b(?:flybuys|everyday\s*rewards|velocity\s*frequent\s*flyer|qantas\s*(?:points|frequent\s*flyer)|myer\s*one|onepass)\b/i;

function handleCandidate_(thread, msg, stats) {
  var text = bodyText_(msg);
  var subject = msg.getSubject() || '';
  var haystack = subject + '\n' + text;

  // --- exclusions first -------------------------------------------------
  if (RE_CONFIRMATION.test(haystack) || RE_ZERO_BALANCE.test(haystack)) {
    stats.skipped++;
    return;
  }

  // --- recover the real sender through a forward wrapper ----------------
  var origin = resolveSender_(msg, text);   // {email, display, forwardedBy}
  var biller = matchBiller_(origin.email) ||
               matchBiller_(msg.getFrom());

  // --- signals ----------------------------------------------------------
  var bpayCode = firstGroup_(haystack, RE_BPAY_CODE);
  var amount   = parseAmount_(haystack);
  var due      = findDueDate_(haystack);
  var billish  = RE_BILLISH.test(haystack);

  // --- loyalty/rewards senders (see RE_NOT_A_BILLER) ----------------------
  if (!biller && !bpayCode &&
      RE_NOT_A_BILLER.test((origin.display || '') + ' ' + (origin.email || '') + ' ' + msg.getFrom())) {
    stats.skipped++;
    log_('skipped (loyalty/rewards sender, not a bill): ' + subject + ' | ' + origin.email);
    return;
  }

  // PDF-only billers (registry bodyHasDueDate:false): the body alone may not
  // reach the score threshold, so read the PDF BEFORE scoring. Otherwise an
  // insurance renewal whose body scores 3 is rejected before its PDF is opened.
  var pdfText = null, pdfTried = false;
  if (biller && biller.bodyHasDueDate === false && (!due || !amount)) {
    pdfTried = true;
    pdfText = ocrAttachments_(msg);
    if (pdfText) {
      // Same re-check as below: a PDF can reveal a paid invoice.
      if (RE_ZERO_BALANCE.test(pdfText) || RE_CONFIRMATION.test(pdfText)) {
        stats.skipped++; return;
      }
      if (!due) due = findDueDate_(pdfText);
      if (!amount) amount = parseAmount_(pdfText);
      haystack += '\n' + pdfText;
    }
  }

  var score = 0;
  if (bpayCode) score += 3;                    // primary signal
  if (due)      score += 2;
  if (amount)   score += 2;
  if (biller)   score += 1;                    // boost only
  if (billish)  score += 1;
  // A direct-debit notice names real money leaving a real account on a real
  // date. Those should be visible even when the wording is nothing like a
  // conventional bill, so the language earns its own point.
  if (RE_DIRECT_DEBIT.test(haystack)) score += 1;
  if (/\binvoice\b|\bbill\b|\brenewal\b|\brego\b/i.test(subject)) score += 1;

  // Not a bill at all.
  if (score < 4) { stats.skipped++; return; }

  // --- PDF fallback for the date (billers that only put it in the PDF) ----
  if (!pdfTried && (!due || !amount)) {
    pdfText = ocrAttachments_(msg);
    if (pdfText) {
      if (!due) due = findDueDate_(pdfText);
      if (!amount) amount = parseAmount_(pdfText);
      haystack += '\n' + pdfText;
      // Re-apply exclusions: a PDF can reveal the thing is a paid tax invoice.
      if (RE_ZERO_BALANCE.test(pdfText) || RE_CONFIRMATION.test(pdfText)) {
        stats.skipped++; return;
      }
    }
  }

  // Probable bill we cannot date → park it for review, never drop it.
  if (!due) {
    // Park only when something says "this is money owed": a PDF we may not
    // have been able to read, a BPAY block, or a labelled amount due. Bank
    // notices and account statements that merely quote balances are skipped
    // -- but logged, so nothing disappears silently.
    var strong = !!bpayCode || RE_AMOUNT_LABELLED.test(haystack) || hasPdfAttachment_(msg);
    if (!strong) {
      stats.skipped++;
      log_('skipped (no due date, no PDF/BPAY/amount due): ' + subject + ' | ' + origin.email);
      return;
    }
    thread.addLabel(label_(CONFIG.LABEL_REVIEW));
    stats.review++;
    log_('NEEDS REVIEW (no due date): ' + subject + ' | ' + origin.email);
    return;
  }


  var billerName = biller ? biller.name : guessBillerName_(origin);
  var ref = extractRef_(haystack, biller) || '';
  var isDD = isDirectDebit_(billerName, haystack);

  upsertBillEvent_({
    biller: billerName,
    ref: ref,
    amount: amount,
    due: due,
    msgId: msg.getId(),
    threadId: thread.getId(),
    directDebit: isDD,
    forwardedBy: origin.forwardedBy || ''
  });

  thread.addLabel(label_(CONFIG.LABEL_DONE));
  // If a previous run parked this thread because it could not be dated, the
  // date has now been found -- take the review flag back off.
  var rev = GmailApp.getUserLabelByName(CONFIG.LABEL_REVIEW);
  if (rev) {
    try { thread.removeLabel(rev); } catch (e) {}
  }
  stats.bills++;
}

/**
 * Gmail's text/plain part is often a one-liner ("your bill is attached") while
 * the real figures live in the HTML table. Always read both and concatenate;
 * the HTML is stripped to text so the label/value pairs survive.
 */
function bodyText_(msg) {
  var plain = '';
  try { plain = msg.getPlainBody() || ''; } catch (e) {}
  var html = '';
  try { html = msg.getBody() || ''; } catch (e) {}
  return (plain + '\n' + htmlToText_(html)).replace(/[ \t]+/g, ' ');
}

function htmlToText_(html) {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<\/(tr|p|div|h[1-6]|li|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&(?:zwnj|#8203);/gi, '')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, '\n\n');
}

/** Peel a forward wrapper so "from a family member" becomes "from the real biller". */
function resolveSender_(msg, text) {
  var actual = parseEmail_(msg.getFrom());
  var subject = msg.getSubject() || '';
  var looksForwarded = /^\s*(fwd?|fw)\s*:/i.test(subject) ||
                       /-{3,}\s*forwarded message|begin forwarded message/i.test(text);
  if (!looksForwarded) return { email: actual, display: msg.getFrom(), forwardedBy: '' };

  var m = RE_FWD_FROM.exec(text);
  if (m && m[2] && m[2].toLowerCase() !== actual) {
    return { email: m[2].toLowerCase(), display: (m[1] || m[2]).trim(), forwardedBy: actual };
  }
  return { email: actual, display: msg.getFrom(), forwardedBy: '' };
}

/**
 * Resolve a sender to a registry entry by DOMAIN BOUNDARY, never by raw
 * substring. A plain indexOf matches "notmybank.com.au" against a registry
 * entry "mybank.com.au" and would mislabel an unrelated sender's invoice --
 * which would also let the confirmation pass settle the wrong bill.
 */
function matchBiller_(from) {
  if (!from) return null;
  var host = parseEmail_(from).split('@').pop();
  if (!host) return null;
  for (var i = 0; i < BILLERS.length; i++) {
    for (var j = 0; j < BILLERS[i].from.length; j++) {
      var d = String(BILLERS[i].from[j]).toLowerCase();
      if (host === d || host.slice(-(d.length + 1)) === '.' + d) return BILLERS[i];
    }
  }
  return null;
}

var RE_ROLE_MAILBOX = /^(?:accounts?|billing|invoices?|no[-_. ]?reply|do[-_. ]?not[-_. ]?reply|noreply|info|admin|support|service|customer\s*service|enquiries|mail(?:er)?|notifications?|alerts?|team|sales)$/i;

function guessBillerName_(origin) {
  var disp = (origin.display || '').replace(/\s*<.*$/, '')
                                   .replace(/^["'\s]+|["'\s]+$/g, '').trim();
  // A role mailbox ("Accounts", "Billing", "noreply") names a department, not
  // a biller, so prefer the sending domain in that case.
  if (disp && !/^[^\s@]+@/.test(disp) && !RE_ROLE_MAILBOX.test(disp)) return disp;
  var host = (origin.email.split('@')[1] || '').toLowerCase()
      .replace(/^(?:mail|email|smtp\d*|notifications?|notify|edm|transactional|messages?|e-?docs)\./, '');
  var label = host.split('.')[0] || 'Unknown';
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function extractRef_(text, biller) {
  if (biller && biller.refPatterns) {
    for (var i = 0; i < biller.refPatterns.length; i++) {
      var g = firstGroup_(text, biller.refPatterns[i]);
      if (g) return g.replace(/\s+/g, ' ').trim();
    }
  }
  // The lookahead demands a digit: with the /i flag, [A-Z] also matches plain
  // words, and "your bank account has enough funds" yielded ref "has enough funds".
  var generic = firstGroup_(text, /(?:account|policy|membership|customer|assessment|reference)\s*(?:number|no\.?)?\s*[:|\s]*((?=[A-Z\- ]*\d)[A-Z0-9][A-Z0-9\- ]{4,24})/i);
  if (generic && looksLikeRef_(generic)) return generic.replace(/\s+/g, ' ').trim();
  // One-off trade invoices have no account number; the invoice number is the
  // only stable handle, and the confirmation pass needs something to match on.
  var inv = firstGroup_(text, /(?:tax\s+)?invoice\s*(?:number|no\.?|#)?\s*[:|\s]*([A-Z]{0,4}[-\/]?[0-9]{3,12})\b/i);
  return (inv && looksLikeRef_(inv)) ? inv.replace(/\s+/g, ' ').trim() : '';
}

/**
 * A reference must look like an identifier, not prose. The generic pattern is
 * case-insensitive and allows spaces, so text such as "between 00:00" slipped
 * through as ref "between 00". Every token must contain a digit or be a short
 * all-caps prefix (INV, CN-, etc.); any plain lower-case word rejects it.
 */
function looksLikeRef_(s) {
  var toks = String(s || '').trim().split(/\s+/);
  if (!toks[0]) return false;
  for (var i = 0; i < toks.length; i++) {
    if (!/\d/.test(toks[i]) && !/^[A-Z]{1,4}[-\/]?$/.test(toks[i])) return false;
  }
  return true;
}

function isDirectDebit_(billerName, text) {
  var n = (billerName || '').toLowerCase();
  for (var i = 0; i < CONFIG.DIRECT_DEBIT_BILLERS.length; i++) {
    if (n.indexOf(CONFIG.DIRECT_DEBIT_BILLERS[i]) !== -1) return true;
  }
  return RE_DD_COMMITTED.test(text);
}

/* ============================ DRIVE OCR ============================ */
/**
 * Converts each PDF attachment to a Google Doc (which runs OCR / text
 * extraction) purely to read the text, then deletes the temp file.
 * Needs the Drive advanced service (v3) plus drive scope.
 */
function hasPdfAttachment_(msg) {
  var atts = msg.getAttachments({ includeInlineImages: false, includeAttachments: true });
  for (var i = 0; i < atts.length; i++) {
    if (/pdf/i.test(atts[i].getContentType() || '') || /\.pdf$/i.test(atts[i].getName() || '')) return true;
  }
  return false;
}

function ocrAttachments_(msg) {
  var atts = msg.getAttachments({ includeInlineImages: false, includeAttachments: true });
  var out = [];
  for (var i = 0; i < atts.length; i++) {
    var a = atts[i];
    var name = a.getName() || '';
    var type = a.getContentType() || '';
    // Some billers send PDFs as application/octet-stream.
    var isPdf = /pdf/i.test(type) || /\.pdf$/i.test(name);
    if (!isPdf) continue;
    if (a.getSize() > 25 * 1024 * 1024) continue;

    var tempId = null;
    try {
      var blob = a.copyBlob().setContentType('application/pdf').setName(name || 'bill.pdf');
      var created = Drive.Files.create(
        { name: 'ocr-' + Utilities.getUuid(), mimeType: MimeType.GOOGLE_DOCS },
        blob,
        { ocrLanguage: 'en', supportsAllDrives: true, fields: 'id' }
      );
      tempId = created.id;
      out.push(DocumentApp.openById(tempId).getBody().getText());
    } catch (e) {
      log_('OCR failed for ' + name + ': ' + e);
    } finally {
      if (tempId) { try { Drive.Files.remove(tempId); } catch (e2) {} }
    }
  }
  return out.length ? out.join('\n') : null;
}

/* ====================== CALENDAR WRITE / UPSERT ====================== */

function upsertBillEvent_(b) {
  var existing = findByMsgId_(b.msgId);
  var state = 'unpaid';
  var paidOn = '';
  if (existing) {
    var meta = readMeta_(existing);
    if (meta && meta.state === 'paid') { state = 'paid'; paidOn = meta.paidon || ''; }
    b.evid = existing.id;
  }

  var resource = buildEventResource_(b, state, paidOn);

  if (existing) {
    Calendar.Events.patch(resource, CONFIG.CALENDAR_ID, existing.id);
    log_('updated: ' + resource.summary);
  } else {
    Calendar.Events.insert(resource, CONFIG.CALENDAR_ID);
    log_('created: ' + resource.summary);
  }
}

function buildEventResource_(b, state, paidOn) {
  var dd = !!b.directDebit;
  var title = eventTitle_(b, state, dd);
  var ymd = fmt_(b.due);

  return {
    summary: title,
    description: descriptionWithMeta_('', {
      state: state,
      dd: dd ? '1' : '0',
      biller: b.biller || '',
      ref: b.ref || '',
      amount: b.amount != null ? String(b.amount) : '',
      due: ymd,
      approx: b.approx ? '1' : '0',
      paidon: paidOn || '',
      evid: b.evid || '',
      msgid: b.msgId || '',
      threadid: b.threadId || '',
      fwdby: b.forwardedBy || '',
      source: b.source || 'gmail'
    }),
    start: { date: ymd },
    end:   { date: fmt_(addDays_(b.due, 1)) },
    transparency: 'transparent',
    colorId: colourFor_(state, b.due),
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: {
      private: {
        billsBot: '1',
        state: state,
        directDebit: dd ? '1' : '0',
        biller: b.biller || '',
        ref: b.ref || '',
        amount: b.amount != null ? String(b.amount) : '',
        due: ymd,
        approx: b.approx ? '1' : '0',
        paidOn: paidOn || '',
        evid: b.evid || '',
        gmailMsgId: b.msgId || '',
        gmailThreadId: b.threadId || '',
        forwardedBy: b.forwardedBy || '',
        source: b.source || 'gmail'
      }
    }
  };
}

/** "Example Energy — A-1234567 $227.06" — identified by its own reference, never by whose bill it is. */
function eventTitle_(b, state, dd) {
  var parts = [b.biller || 'Bill'];
  if (b.ref) parts.push('— ' + b.ref);
  var t = parts.join(' ');
  if (b.amount != null) t += ' $' + money_(b.amount);
  if (state === 'paid') t = CONFIG.MARK_PAID + t;
  else if (dd) t = CONFIG.MARK_INFO + t;
  return t;
}

function colourFor_(state, dueDate) {
  if (state === 'paid') return CONFIG.COLOR.paid;
  var days = daysUntil_(dueDate);
  if (days < 0) return CONFIG.COLOR.overdue;
  if (days <= CONFIG.DUE_SOON_DAYS) return CONFIG.COLOR.dueSoon;
  return CONFIG.COLOR.upcoming;
}

/* ---- the machine-readable block HA reads out of the description ---- */

function descriptionWithMeta_(humanPrefix, meta) {
  var lines = [META_BEGIN];
  Object.keys(meta).forEach(function (k) {
    lines.push(k + '=' + String(meta[k] == null ? '' : meta[k]).replace(/[\r\n]+/g, ' '));
  });
  lines.push(META_END);
  var human = humanPrefix ? humanPrefix.replace(metaBlockRe_(), '').trim() : '';
  return (human ? human + '\n\n' : '') + lines.join('\n');
}

function metaBlockRe_() {
  return new RegExp(esc_(META_BEGIN) + '[\\s\\S]*?' + esc_(META_END), 'g');
}

function readMeta_(ev) {
  // Prefer extendedProperties; fall back to the description block so that an
  // event edited by hand, or written by an older version, still parses.
  var p = ev.extendedProperties && ev.extendedProperties.private;
  if (p && p.billsBot === '1') {
    return {
      state: p.state || 'unpaid', dd: p.directDebit === '1' ? '1' : '0',
      biller: p.biller || '', ref: p.ref || '', amount: p.amount || '',
      due: p.due || '', paidon: p.paidOn || '', msgid: p.gmailMsgId || '',
      threadid: p.gmailThreadId || '', source: p.source || '',
      evid: p.evid || '', snoozed: p.snoozedDays || ''
    };
  }
  var d = ev.description || '';
  var m = new RegExp(esc_(META_BEGIN) + '([\\s\\S]*?)' + esc_(META_END)).exec(d);
  if (!m) return null;
  var out = {};
  m[1].split('\n').forEach(function (line) {
    var i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  });
  return out;
}

function findByMsgId_(msgId) {
  if (!msgId) return null;
  var r = Calendar.Events.list(CONFIG.CALENDAR_ID, {
    privateExtendedProperty: ['gmailMsgId=' + msgId],
    showDeleted: false, maxResults: 5
  });
  return (r.items && r.items.length) ? r.items[0] : null;
}

function listBotEvents_(fromDate, toDate) {
  var items = [], token = null;
  do {
    var r = Calendar.Events.list(CONFIG.CALENDAR_ID, {
      privateExtendedProperty: ['billsBot=1'],
      timeMin: fromDate.toISOString(), timeMax: toDate.toISOString(),
      singleEvents: true, maxResults: 250, pageToken: token, showDeleted: false
    });
    items = items.concat(r.items || []);
    token = r.nextPageToken;
  } while (token);
  return items;
}

/* ================== PAYMENT CONFIRMATION (AUTOMATIC) ================== */
/**
 * The normal way a bill becomes paid: the confirmation email arrives and we
 * match it back to its event on (biller, amount, reference) and flip it in
 * place, KEEPING the original due date. Manual marking via doPost is only the
 * fallback for payments with no email confirmation.
 */
function scanForConfirmations_(days, stats) {
  var q = 'newer_than:' + days + 'd -in:chats -in:spam -label:' + q_(CONFIG.LABEL_PAID) +
          ' (receipt OR payment OR paid OR "thank you for your payment" OR confirmation)';
  var threads = GmailApp.search(q, 0, CONFIG.MAX_THREADS);

  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      var msg = msgs[j];
      var text = bodyText_(msg);
      var hay = (msg.getSubject() || '') + '\n' + text;
      if (!RE_CONFIRMATION.test(hay)) continue;

      var paidAmt = parseAmount_(hay) ||
                    numOrNull_(firstGroup_(hay, /(?:amount\s*paid|total\s*amount\s*paid|payment\s*of)\s*[:|\s]*\$\s*([0-9][0-9,]*\.?[0-9]{0,2})/i));
      var origin = resolveSender_(msg, text);
      var biller = matchBiller_(origin.email) || matchBiller_(msg.getFrom());
      var ref = extractRef_(hay, biller);
      // No amount in the body: only accept a known biller + reference + strong
      // confirmation wording, so a weak match can never silently mark a bill paid.
      if (paidAmt == null && !(biller && ref && RE_CONFIRMATION_STRONG.test(hay))) continue;
      var billerName = biller ? biller.name : guessBillerName_(origin);

      var ev = findUnpaidMatch_(billerName, paidAmt, ref);
      if (!ev) continue;

      markPaid_(ev, msg.getDate(), 'email:' + msg.getId());
      threads[i].addLabel(label_(CONFIG.LABEL_PAID));
      stats.paid++;
      log_('auto-paid: ' + ev.summary + ' via ' + msg.getSubject());
    }
  }
}

/**
 * Match order, most specific first:
 *   1. same biller + same amount + same reference
 *   2. same biller + same amount
 *   3. same biller + same reference (amount may differ by a part-payment)
 * Among ties, the one with the EARLIEST due date wins — that is the bill a
 * payment is most likely settling.
 */
function findUnpaidMatch_(billerName, amount, ref) {
  var from = addDays_(new Date(), -400), to = addDays_(new Date(), 400);
  var evs = listBotEvents_(from, to);
  var cands = [];

  for (var i = 0; i < evs.length; i++) {
    var m = readMeta_(evs[i]);
    if (!m || m.state === 'paid') continue;
    if (!sameBiller_(m.biller, billerName)) continue;
    var amtMatch = amount != null && m.amount !== '' && Math.abs(parseFloat(m.amount) - amount) < 0.005;
    var refMatch = !!ref && !!m.ref && normRef_(m.ref) === normRef_(ref);
    var rank = amtMatch && refMatch ? 0 : (amtMatch ? 1 : (refMatch ? 2 : 9));
    if (rank === 9) continue;
    cands.push({ ev: evs[i], rank: rank, due: m.due || '9999-99-99' });
  }
  if (!cands.length) return null;
  cands.sort(function (a, b) { return a.rank - b.rank || (a.due < b.due ? -1 : a.due > b.due ? 1 : 0); });
  return cands[0].ev;
}

function markPaid_(ev, whenDate, how) {
  var m = readMeta_(ev) || {};
  var paidOn = fmt_(whenDate || new Date());
  var title = (ev.summary || '')
      .replace(new RegExp('^' + esc_(CONFIG.MARK_PAID)), '')
      .replace(new RegExp('^' + esc_(CONFIG.MARK_INFO)), '');

  Calendar.Events.patch({
    summary: CONFIG.MARK_PAID + title,
    description: descriptionWithMeta_(ev.description || '', {
      state: 'paid', dd: m.dd || '0', biller: m.biller || '', ref: m.ref || '',
      amount: m.amount || '', due: m.due || '', paidon: paidOn,
      msgid: m.msgid || '', threadid: m.threadid || '',
      source: m.source || '', evid: ev.id, paidvia: how || ''
    }),
    colorId: CONFIG.COLOR.paid,
    extendedProperties: { private: {
      billsBot: '1', state: 'paid', paidOn: paidOn, paidVia: how || '',
      directDebit: m.dd === '1' ? '1' : '0', biller: m.biller || '',
      ref: m.ref || '', amount: m.amount || '', due: m.due || '',
      gmailMsgId: m.msgid || '', gmailThreadId: m.threadid || '',
      source: m.source || '', evid: ev.id
    } }
  }, CONFIG.CALENDAR_ID, ev.id);
}

/* ================= MANUAL ENTRY / ADOPTION (FORWARD-ONLY) ================= */
/**
 * Some bills get entered by hand — paper council rates, tradesman invoices,
 * personal IOUs. Any event on this calendar that the script did not create is
 * adopted: title parsed, metadata written, colour set, and from then on it is
 * a first-class bill.
 *
 * Title grammar (lenient):
 *   "Council rates $250.00"    -> biller "Council rates", amount 250
 *   "Plumber invoice $480"     -> biller "Plumber invoice", amount 480
 *   "Friend — borrowed $200"   -> biller "Friend — borrowed", amount 200
 *   "Vet"                      -> adopted with no amount
 *   "~Friend borrowed $200"    -> informational-only (never notified)
 * The event's DATE is the due date.
 *
 * FORWARD-ONLY: an event whose `created` timestamp precedes INSTALL_TS is
 * never touched. That is what stops the script retroactively colouring and
 * nagging about years of existing entries (birthdays, reminders, recurring
 * servicing, and so on).
 */
function adoptManualEvents_(stats) {
  var installTs = PropertiesService.getScriptProperties().getProperty('INSTALL_TS');
  if (!installTs) { log_('No INSTALL_TS; run setup_() first. Skipping adoption.'); return; }
  var cutoff = new Date(installTs).getTime();

  var from = addDays_(new Date(), -30);
  var to   = addDays_(new Date(), 400);
  var token = null;

  do {
    var r = Calendar.Events.list(CONFIG.CALENDAR_ID, {
      timeMin: from.toISOString(), timeMax: to.toISOString(),
      singleEvents: true, maxResults: 250, pageToken: token, showDeleted: false
    });
    var items = r.items || [];
    for (var i = 0; i < items.length; i++) {
      var ev = items[i];

      // already ours?
      var p = ev.extendedProperties && ev.extendedProperties.private;
      if (p && p.billsBot === '1') continue;
      if (readMeta_(ev)) continue;

      // forward-only guard
      if (!ev.created || new Date(ev.created).getTime() < cutoff) continue;

      // Recurring series: adopting one instance writes properties to that
      // instance only and we would re-adopt every future occurrence. Leave
      // them alone and say so in the log.
      if (ev.recurringEventId || ev.recurrence) {
        log_('skipping recurring event (not adopted): ' + ev.summary);
        continue;
      }

      var parsed = parseManualTitle_(ev.summary || '');
      if (!parsed) continue;

      var due = ev.start && ev.start.date
              ? parseYmd_(ev.start.date)
              : (ev.start && ev.start.dateTime ? new Date(ev.start.dateTime) : null);
      if (!due) continue;

      var resource = buildEventResource_({
        biller: parsed.biller, ref: '', amount: parsed.amount, due: due,
        msgId: '', threadId: '', directDebit: parsed.informational,
        approx: parsed.approx, source: 'manual'
      }, 'unpaid', '');

      // Preserve the user's own title verbatim apart from the state marker, and keep
      // the event's own start/end (it may be a timed event, not all-day).
      resource.summary = (parsed.informational ? CONFIG.MARK_INFO : '') + parsed.cleanTitle;
      delete resource.start; delete resource.end;
      if (ev.description) {
        resource.description = descriptionWithMeta_(ev.description, readMetaFields_(resource));
      }

      Calendar.Events.patch(resource, CONFIG.CALENDAR_ID, ev.id);
      stats.adopted++;
      log_('adopted: ' + resource.summary);
    }
    token = r.nextPageToken;
  } while (token);
}

function readMetaFields_(resource) {
  var p = resource.extendedProperties.private;
  return {
    state: p.state, dd: p.directDebit, biller: p.biller, ref: p.ref,
    amount: p.amount, due: p.due, paidon: p.paidOn, msgid: p.gmailMsgId,
    threadid: p.gmailThreadId, source: p.source, evid: p.evid || ''
  };
}

function parseManualTitle_(title) {
  var t = String(title || '').trim();
  if (!t) return null;

  var informational = false;
  if (t.charAt(0) === CONFIG.INFORMATIONAL_PREFIX) {
    informational = true;
    t = t.slice(1).trim();
  }
  // Already-marked paid entries keep their marker out of the parsed name.
  t = t.replace(new RegExp('^' + esc_(CONFIG.MARK_PAID.trim()) + '\\s*'), '').trim();

  // A "~" sitting immediately before the amount is shorthand for an
  // approximate figure -- e.g. "Car rego due ~$450".
  // That is NOT the informational marker, which is only ever the FIRST
  // character of the title. Capture it separately so the biller name comes out
  // clean and the estimate is recorded rather than silently presented as exact.
  var m = /^(.*?)\s*(~?)\s*\$\s*([0-9][0-9,]*\.?[0-9]{0,2})\s*$/.exec(t);
  if (m) {
    return {
      biller: m[1].replace(/[\s~—-]+$/, '').trim() || 'Unnamed',
      amount: numOrNull_(m[3]),
      approx: m[2] === '~',
      cleanTitle: t,
      informational: informational
    };
  }
  // No amount: still adopt, with no amount attached.
  return { biller: t.replace(/[\s~—-]+$/, '').trim() || 'Unnamed',
           amount: null, approx: false, cleanTitle: t,
           informational: informational };
}

/* ==================== DAILY RECONCILE (COLOUR + EVID) ==================== */
/**
 * Keeps the native phone calendar honest as dates roll past, and backfills the
 * event id into the description block.
 *
 * Why evid matters: HA's calendar.get_events returns ONLY summary, description,
 * start and end -- not the event id and not the uid. So for HA to POST "mark
 * this one paid" it has to read the id out of the description. Gmail-sourced
 * bills could be addressed by msgid, but manually-entered and adopted bills
 * have no Gmail message, so evid is the only handle that works for all of them.
 */
function refreshColours_(stats) {
  var evs = listBotEvents_(addDays_(new Date(), -120), addDays_(new Date(), 400));
  for (var i = 0; i < evs.length; i++) {
    var ev = evs[i];
    var m = readMeta_(ev);
    if (!m) continue;
    var due = m.due ? parseYmd_(m.due)
                    : (ev.start && ev.start.date ? parseYmd_(ev.start.date) : null);
    if (!due) continue;

    var want = colourFor_(m.state === 'paid' ? 'paid' : 'unpaid', due);
    var needColour = (ev.colorId || '') !== want;
    var needEvid = (m.evid || '') !== ev.id;
    if (!needColour && !needEvid) continue;

    var patch = {};
    if (needColour) patch.colorId = want;
    if (needEvid) {
      m.evid = ev.id;
      patch.description = descriptionWithMeta_(ev.description || '', metaOut_(m));
      patch.extendedProperties = { private: { billsBot: '1', evid: ev.id } };
    }
    Calendar.Events.patch(patch, CONFIG.CALENDAR_ID, ev.id);
    stats.recoloured++;
  }
}

/** Normalise a parsed meta object back into the key set we write. */
function metaOut_(m) {
  return {
    state: m.state || 'unpaid', dd: m.dd || '0', biller: m.biller || '',
    ref: m.ref || '', amount: m.amount || '', due: m.due || '',
    paidon: m.paidon || '', msgid: m.msgid || '', threadid: m.threadid || '',
    source: m.source || '', evid: m.evid || ''
  };
}

/* ============================== WEB APP ============================== */
/**
 * POST JSON:
 *   { token, action: "markPaid"|"snooze"|"ping", eventId?, msgId?, days? }
 * Identify the event by eventId (what HA has) or by msgId.
 * Snooze moves the due date forward and rewrites the stored due in both places.
 */
function doPost(e) {
  try {
    var body = {};
    try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
    catch (pe) { return json_({ ok: false, error: 'bad_json' }); }

    var expected = PropertiesService.getScriptProperties().getProperty('SHARED_TOKEN');
    if (!expected || !body.token || !constantTimeEq_(String(body.token), expected)) {
      return json_({ ok: false, error: 'unauthorised' });
    }

    if (body.action === 'ping') return json_({ ok: true, pong: true });

    // HA may send "<eventId>@<yyyy-mm-dd>": the due date the notification was
    // showing. Snooze is then anchored to THAT date, so pressing the same
    // notification's button twice moves the bill once, not twice.
    var eventId = String(body.eventId || ''), fromDue = '';
    if (eventId.indexOf('@') !== -1) {
      fromDue = eventId.split('@')[1] || '';
      eventId = eventId.split('@')[0];
    }
    var ev = null;
    if (eventId) {
      try { ev = Calendar.Events.get(CONFIG.CALENDAR_ID, eventId); } catch (ge) {}
    }
    if (!ev && body.msgId) ev = findByMsgId_(body.msgId);
    if (!ev) return json_({ ok: false, error: 'event_not_found' });

    if (body.action === 'markPaid') {
      markPaid_(ev, new Date(), 'ha');
      return json_({ ok: true, action: 'markPaid', eventId: ev.id });
    }

    if (body.action === 'snooze') {
      var days = parseInt(body.days, 10); if (!(days > 0)) days = 3;
      var m = readMeta_(ev) || {};
      var cur = m.due ? parseYmd_(m.due)
                      : (ev.start && ev.start.date ? parseYmd_(ev.start.date) : new Date());
      var anchor = /^\d{4}-\d{2}-\d{2}$/.test(fromDue) ? parseYmd_(fromDue) : cur;
      var nd = addDays_(anchor, days), ymd = fmt_(nd);
      // Already at or past the target (a repeat press of the same
      // notification): nothing to do.
      if (fmt_(cur) >= ymd) {
        return json_({ ok: true, action: 'snooze', eventId: ev.id, newDue: fmt_(cur), noop: true });
      }

      Calendar.Events.patch({
        start: { date: ymd }, end: { date: fmt_(addDays_(nd, 1)) },
        description: descriptionWithMeta_(ev.description || '', {
          state: m.state || 'unpaid', dd: m.dd || '0', biller: m.biller || '',
          ref: m.ref || '', amount: m.amount || '', due: ymd,
          paidon: m.paidon || '', msgid: m.msgid || '',
          threadid: m.threadid || '', source: m.source || '', evid: ev.id,
          snoozed: String((parseInt(m.snoozed, 10) || 0) + days)
        }),
        colorId: colourFor_(m.state === 'paid' ? 'paid' : 'unpaid', nd),
        extendedProperties: { private: {
          billsBot: '1', state: m.state || 'unpaid', due: ymd,
          directDebit: m.dd === '1' ? '1' : '0', biller: m.biller || '',
          ref: m.ref || '', amount: m.amount || '', paidOn: m.paidon || '',
          gmailMsgId: m.msgid || '', gmailThreadId: m.threadid || '',
          source: m.source || '', evid: ev.id,
          snoozedDays: String((parseInt(m.snoozed, 10) || 0) + days)
        } }
      }, CONFIG.CALENDAR_ID, ev.id);

      return json_({ ok: true, action: 'snooze', eventId: ev.id, newDue: ymd });
    }

    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function doGet() {
  return json_({ ok: true, note: 'BillsToCalendar is alive. Use POST.' });
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
                       .setMimeType(ContentService.MimeType.JSON);
}

function constantTimeEq_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i));
  return diff === 0;
}

/* ============================== HELPERS ============================== */

var MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, sept:8, oct:9, nov:10, dec:11 };

/** Australian date parsing. DD/MM/YYYY, never MM/DD. */
function monthIdx_(word) {
  var w = String(word || '').toLowerCase().replace(/\./g, '');
  if (MONTHS[w] != null) return MONTHS[w];
  if (MONTHS[w.slice(0, 4)] != null) return MONTHS[w.slice(0, 4)];
  if (MONTHS[w.slice(0, 3)] != null) return MONTHS[w.slice(0, 3)];
  return null;
}

function parseAuDate_(raw) {
  if (!raw) return null;
  var s = String(raw).replace(/\u00a0/g, ' ').trim();
  s = s.replace(/^(?:on|by)\s+/i, '');
  var m, mo;

  // 28 September 2026 | 20 Oct 2026 | 1st July 2026
  m = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?\s+(\d{2,4})\b/.exec(s);
  if (m) {
    mo = monthIdx_(m[2]);
    if (mo != null) return mkDate_(yr_(m[3]), mo, +m[1]);
  }
  // September 28, 2026
  m = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{2,4})\b/.exec(s);
  if (m) {
    mo = monthIdx_(m[1]);
    if (mo != null) return mkDate_(yr_(m[3]), mo, +m[2]);
  }
  // 2026-10-15
  m = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(s);
  if (m) return mkDate_(+m[1], +m[2] - 1, +m[3]);
  // 15/10/2026 | 15-10-26 | 15.10.2026  -> day first
  m = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/.exec(s);
  if (m) {
    var d = +m[1], mm = +m[2];
    if (mm > 12 && d <= 12) { var t = d; d = mm; mm = t; }  // tolerate a US-formatted stray
    if (mm >= 1 && mm <= 12 && d >= 1 && d <= 31) return mkDate_(yr_(m[3]), mm - 1, d);
  }
  return null;
}

function yr_(y) { y = +y; return y < 100 ? 2000 + y : y; }
function mkDate_(y, mo, d) {
  var dt = new Date(y, mo, d, 12, 0, 0);
  return isNaN(dt.getTime()) ? null : dt;
}
function parseYmd_(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  return m ? mkDate_(+m[1], +m[2] - 1, +m[3]) : null;
}
function fmt_(d) { return Utilities.formatDate(d, CONFIG.TZ, 'yyyy-MM-dd'); }
function addDays_(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
function daysUntil_(d) {
  var today = parseYmd_(fmt_(new Date()));
  var target = parseYmd_(fmt_(d));
  return Math.round((target - today) / 86400000);
}

function parseAmount_(text) {
  var g = firstGroup_(text, RE_AMOUNT_LABELLED);
  if (g != null) { var n = numOrNull_(g); if (n != null && n > 0) return n; }
  g = firstGroup_(text, RE_AMOUNT_ANY);
  var n2 = numOrNull_(g);
  return (n2 != null && n2 > 0) ? n2 : null;
}
function numOrNull_(s) {
  if (s == null) return null;
  var n = parseFloat(String(s).replace(/,/g, ''));
  return isNaN(n) ? null : n;
}
function money_(n) { return Number(n).toFixed(2); }
function firstGroup_(text, re) { var m = re.exec(text || ''); return m ? m[1] : null; }
function esc_(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function normRef_(r) { return String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function sameBiller_(a, b) {
  a = String(a || '').toLowerCase(); b = String(b || '').toLowerCase();
  if (!a || !b) return false;
  return a === b || a.indexOf(b) !== -1 || b.indexOf(a) !== -1;
}
function parseEmail_(from) {
  var m = /<([^>]+)>/.exec(from || '');
  return (m ? m[1] : String(from || '')).trim().toLowerCase();
}
function q_(labelName) { return '"' + labelName + '"'; }
function label_(name) { return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name); }
function log_(s) { console.log(s); }

/* ========================= appsscript.json =========================
{
  "timeZone": "Australia/Sydney",
  "dependencies": {
    "enabledAdvancedServices": [
      { "userSymbol": "Calendar", "serviceId": "calendar", "version": "v3" },
      { "userSymbol": "Drive",    "serviceId": "drive",    "version": "v3" }
    ]
  },
  "webapp": { "executeAs": "USER_DEPLOYING", "access": "ANYONE_ANONYMOUS" },
  "exceptionLogging": "STACKDRIVER",
  "runtimeVersion": "V8",
  "oauthScopes": [
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/documents",
    "https://www.googleapis.com/auth/script.external_request",
    "https://www.googleapis.com/auth/script.scriptapp"
  ]
}
=================================================================== */
