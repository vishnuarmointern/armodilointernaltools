/* =====================================================================
   Margin Detail page: Apps Script backend (complete Code.gs)

   Serves the Margin Detail page on the Armodilo internal tools site:
   sign-in, and every invoice line from the "Margin Detail" sheet with the
   cost of each sold item rolled up from its components.

   How the sheet is read
   - A row with parent_item = 0 is an item that was sold (it carries the price).
   - Every other row is a component: its parent_item is the sequence number of
     the row it belongs to on the same invoice. Components can sit under other
     components (a fit kit inside a stand), so cost is rolled up through every
     level to the sold item at the top.
   - If a row's parent sequence is not on the invoice, the row is treated as a
     sold item itself.

   AFTER PASTING
   1. Fill in LOGINS below with the same username:password as the other tools.
   2. Save (Ctrl+S).
   3. Deploy > Manage deployments > pencil icon > Version: New version > Deploy.
      Keep the same deployment so the page's web address does not change.
      "Execute as" = Me, "Who has access" = Anyone.
   ===================================================================== */

var SHEET_ID = '1Q2K3q_YLZq4Fd-BodvC5GAi348v8la-d_aAfj-BM0SA';   // the Margin Detail spreadsheet
var DATA_TAB = '';            // tab name; leave empty to use the first tab

/* Who can sign in: 'username:password'. Add more people with commas,
   e.g. 'name1:password1,name2:password2'.
   Use the same login as the other tools so the home page sign-in opens everything. */
var LOGINS = '';   // filled in only in the Apps Script copy; never commit real passwords to GitHub

var SESSION_HOURS = 6;        // how long a sign-in lasts (6 is the most Apps Script allows)
var MAX_ATTEMPTS = 10;        // wrong passwords before a username is locked
var LOCK_MINUTES = 15;

/* ---------------- entry points ---------------- */

function doPost(e) {
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return json_({ ok: false, error: 'bad_request' }); }

  try {
    if (body.action === 'login') return json_(login_(body.user || body.username, body.pass || body.password));
    if (body.action === 'logout') { if (body.token) cache_().remove('tok_' + body.token); return json_({ ok: true }); }
    if (!validToken_(body.token)) return json_({ ok: false, auth: false, error: 'auth' });
    if (body.action === 'all') return json_(readAll_());
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return json_({ ok: false, error: 'server', message: String(err && err.message || err) });
  }
}

/* Open the web app address in a browser to check which version is live. */
function doGet() {
  return json_({ ok: true, service: 'Armodilo Margin Detail', version: '2026-12-11a',
                 logins: loginList_().length });
}

/* ---------------- sign-in ---------------- */

function login_(user, pass) {
  user = String(user || '').trim().toLowerCase();
  pass = String(pass || '');
  var c = cache_(), lockKey = 'lock_' + user, failKey = 'fail_' + user;
  if (c.get(lockKey)) return { ok: false, error: 'locked' };

  if (user && checkPassword_(user, pass)) {
    c.remove(failKey);
    var token = Utilities.getUuid();
    c.put('tok_' + token, user, SESSION_HOURS * 3600);
    return { ok: true, token: token };
  }

  var fails = Number(c.get(failKey) || 0) + 1;
  if (fails >= MAX_ATTEMPTS) {
    c.put(lockKey, '1', LOCK_MINUTES * 60);
    c.remove(failKey);
    return { ok: false, error: 'locked' };
  }
  c.put(failKey, String(fails), LOCK_MINUTES * 60);
  return { ok: false, error: 'bad_login', left: MAX_ATTEMPTS - fails };
}

/* Logins come from LOGINS in this file and from the MD_USERS script property, if set. */
function loginList_() {
  var prop = PropertiesService.getScriptProperties().getProperty('MD_USERS') || '';
  var out = [];
  (LOGINS + ',' + prop).split(',').forEach(function (pair) {
    var i = pair.indexOf(':');
    if (i < 1) return;
    out.push({ u: pair.slice(0, i).trim().toLowerCase(), p: pair.slice(i + 1).trim() });
  });
  return out;
}

function checkPassword_(user, pass) {
  var ok = false;
  loginList_().forEach(function (x) { if (x.u === user && sameText_(x.p, pass)) ok = true; });
  return ok;
}

function sameText_(a, b) {          // compares without stopping at the first difference
  var diff = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function validToken_(token) {
  return !!(token && cache_().get('tok_' + token));
}

/* ---------------- data ---------------- */

/* Reply for the 'all' action. Lists are indexed to keep the reply small.
   codes: [product code, ...]
   parts: [[part no, description], ...]
   items: sold items, one per invoice line with parent_item = 0
          [invoice no, 'yyyy-mm-dd', sequence, code index, part index, quantity,
           revenue CAD (item + components), cost CAD (item + all components), currency]
   comps: components of those items
          [item index, sequence, depth (1 = directly under the item), code index, part index,
           quantity, cost CAD, revenue CAD] */
function readAll_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var tz = timeZone_(ss);
  var sh = DATA_TAB ? findTab_(ss, DATA_TAB) : ss.getSheets()[0];
  if (!sh || sh.getLastRow() < 2) throw new Error('The Margin Detail tab is missing or empty.');

  var values = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
  var head = values[0].map(function (h) {
    return String(h).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  });
  var col = {};
  head.forEach(function (h, i) { if (h && !(h in col)) col[h] = i; });
  /* The product code column's header was renamed in the sheet to "Sales Department".
     Find it by either name, else as the column after the invoice date. */
  if (!('product_code' in col)) {
    if ('sales_department' in col) col.product_code = col.sales_department;
    else if ('sales_dept' in col) col.product_code = col.sales_dept;
    else if ('invoice_date' in col && !String(head[col.invoice_date + 1] || 'part').match(/^(part|sequence|parent|description|qty)/)) col.product_code = col.invoice_date + 1;
  }
  ['invoice_no', 'sequence', 'parent_item', 'invoice_date', 'part_no', 'total_cost_cdn', 'total_item_cdn']
    .forEach(function (h) { if (!(h in col)) throw new Error('The sheet has no "' + h + '" column.'); });
  var get = function (row, h) { return h in col ? row[col[h]] : ''; };
  /* Invoice dates are read as the sheet shows them. The cells' underlying date-time values sit just before
     midnight, so converting them gave the day before (an invoice dated Dec 11 came out as Dec 10). */
  var shownDates = sh.getRange(1, col.invoice_date + 1, values.length, 1).getDisplayValues();

  /* 1. Read every line. */
  var lines = [], at = {};
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var inv = text_(get(row, 'invoice_no'));
    if (!inv) continue;
    var line = {
      inv: inv, seq: text_(get(row, 'sequence')), parent: text_(get(row, 'parent_item')),
      date: dateText_(shownDates[r][0], tz) || dateText_(get(row, 'invoice_date'), tz), code: text_(get(row, 'product_code')),
      part: partNo_(get(row, 'part_no')), desc: text_(get(row, 'description')),
      qty: number_(get(row, 'qty_shipped')), cost: number_(get(row, 'total_cost_cdn')),
      rev: number_(get(row, 'total_item_cdn')), cur: text_(get(row, 'currency')) || 'CAD'
    };
    at[inv + '|' + line.seq] = lines.length;
    lines.push(line);
  }

  /* 2. Find each line's sold item at the top, and how deep it sits. */
  var isTop = function (l) { return !l.parent || l.parent === '0' || !((l.inv + '|' + l.parent) in at); };
  lines.forEach(function (l, i) {
    var cur = l, depth = 0, hops = 0;
    while (!isTop(cur) && hops++ < 50) { cur = lines[at[cur.inv + '|' + cur.parent]]; depth++; }
    l.top = isTop(cur) ? at[cur.inv + '|' + cur.seq] : i;   // a loop in the sheet falls back to the line itself
    l.depth = l.top === i ? 0 : depth;
  });

  /* 3. Build the reply. */
  var codes = [], codeIx = {}, parts = [], partIx = {}, items = [], itemIx = {}, comps = [];
  var codeOf = function (c) { c = c || '(none)'; if (!(c in codeIx)) { codeIx[c] = codes.length; codes.push(c); } return codeIx[c]; };
  var partOf = function (p, d) { p = p || '(blank)'; if (!(p in partIx)) { partIx[p] = parts.length; parts.push([p, d]); } return partIx[p]; };
  var round = function (n) { return Math.round(n * 100) / 100; };

  lines.forEach(function (l, i) {
    if (l.depth !== 0) return;
    itemIx[i] = items.length;
    items.push([l.inv, l.date, l.seq, codeOf(l.code), partOf(l.part, l.desc), l.qty, l.rev, l.cost, l.cur]);
  });
  lines.forEach(function (l) {
    if (l.depth === 0) return;
    var it = items[itemIx[l.top]];
    it[6] += l.rev; it[7] += l.cost;
    comps.push([itemIx[l.top], l.seq, l.depth, codeOf(l.code), partOf(l.part, l.desc), l.qty, round(l.cost), round(l.rev)]);
  });
  items.forEach(function (it) { it[6] = round(it[6]); it[7] = round(it[7]); });

  return {
    ok: true,
    generated: Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm"),
    sheet: sh.getName(), lines: lines.length,
    codes: codes, parts: parts, items: items, comps: comps
  };
}

/* ---------------- helpers ---------------- */

/* Finds a tab even if its name differs in capitals, spaces or underscores. */
function findTab_(ss, name) {
  var sh = ss.getSheetByName(name);
  if (sh) return sh;
  var key = function (s) { return String(s).toLowerCase().replace(/[\s_]+/g, ''); };
  var want = key(name), found = null;
  ss.getSheets().forEach(function (t) { if (!found && key(t.getName()) === want) found = t; });
  return found;
}

function text_(v) {
  v = String(v == null ? '' : v).trim();
  return v === 'NULL' ? '' : v;
}

function partNo_(v) {                     // "- FLOOR-O-R-SW" -> "FLOOR-O-R-SW"
  return text_(v).replace(/^-\s*/, '');
}

function number_(v) {
  if (typeof v === 'number') return v;
  var n = Number(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
  return isFinite(n) ? n : 0;
}

/* Handles real dates and the text forms 2026-04-22, 2026/04/22, 4/22/2026 and
   22/04/2026 (day first when the first number is over 12). */
function dateText_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  var s = String(v || '').trim(), m;
  var pad = function (n) { return ('0' + n).slice(-2); };
  if ((m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/.exec(s))) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
  if ((m = /^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/.exec(s))) {
    var a = +m[1], b = +m[2];
    return a > 12 ? m[3] + '-' + pad(b) + '-' + pad(a) : m[3] + '-' + pad(a) + '-' + pad(b);
  }
  return '';
}

/* The sheet's time zone, falling back to the script's, then Toronto. */
function timeZone_(ss) {
  var tz = '';
  try { tz = ss.getSpreadsheetTimeZone(); } catch (e) {}
  if (!tz) { try { tz = Session.getScriptTimeZone(); } catch (e) {} }
  return String(tz || 'America/Toronto');
}

function cache_() { return CacheService.getScriptCache(); }

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
