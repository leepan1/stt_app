'use strict';

/* ================= Datenmodell & Speicherung ================= */

const STORAGE_KEY = 'stt-kasse-v1';
const BUILD_STAMP = '31.12.2026, 09:58 Uhr'; // Stand der letzten Änderung (vor jedem Push aktualisieren)
const DUES_DEFAULT = 30;    // Umlage pro Treffen
const PENALTY_DEFAULT = 30; // Strafe je unentschuldigtem Fehlen

let state = {
  members: [],   // { id, name, active, initialBalance } - Start-Saldo: Bestandsschuld (-) oder Guthaben (+) vor App-Start
  meetings: [],  // { id, date, title, amount, type: 'treffen'|'weihnachtsfeier'|'ausflug', note, location, chooser, attendance: {...} }
  payments: [],  // { id, memberId, amount, date, note, meetingId? } - meetingId: über den „bezahlt"-Haken gebucht
  advances: [],  // { id, memberId, amount, date, note } - Auslagen: jemand hat für den Stammtisch gezahlt
  trips: [],     // { id, date, title, withdrawals: [{id, amount, note}], expenses: [{id, label, amount, paidBy}], distributed }
  transfers: [], // { id, date, amount, note, kind: 'deposit' } - zur Bank überwiesen
  dues: [],      // { id, memberId, amount, date, note, tripId } - Sonderumlagen (z. B. verteilter Fehlbetrag)
  rotation: { order: [], pos: 0 }, // Ort-Rotation: Reihenfolge der Mitglieder + Zeiger auf den Nächsten
  orgSelections: [], // { id, year, memberIds: [2], note } - Organisatoren des Jahresausflugs
  settings: { dues: DUES_DEFAULT, penalty: PENALTY_DEFAULT, bankBalance: null }
};

function normalizeState() {
  if (!state.settings) state.settings = {};
  if (state.settings.dues == null) state.settings.dues = DUES_DEFAULT;
  if (state.settings.penalty == null) state.settings.penalty = PENALTY_DEFAULT;
  if (state.settings.bankBalance == null) state.settings.bankBalance = null;
  if (!Array.isArray(state.transfers)) state.transfers = [];
  if (!Array.isArray(state.trips)) state.trips = [];
  if (!Array.isArray(state.dues)) state.dues = [];
  if (!Array.isArray(state.advances)) state.advances = [];
  if (!Array.isArray(state.orgSelections)) state.orgSelections = [];
  if (!state.rotation || !Array.isArray(state.rotation.order)) state.rotation = { order: [], pos: 0 };
  ensureRotation();
  state.members.forEach((m) => {
    if (m.initialBalance == null || isNaN(m.initialBalance)) m.initialBalance = 0;
  });
  // Bestehende Ausflüge: Feld für direkte Bank-Überweisungen ergänzen
  state.trips.forEach((t) => {
    if (!Array.isArray(t.bankTransfers)) t.bankTransfers = [];
  });
  // Migration alter Daten: attendees-Array -> attendance-Objekt (alle als anwesend)
  state.meetings.forEach((m) => {
    if (!m.attendance && Array.isArray(m.attendees)) {
      m.attendance = {};
      m.attendees.forEach((id) => { m.attendance[id] = 'present'; });
      delete m.attendees;
    }
    if (!m.type) m.type = 'treffen';
  });
  migratePaidInFull();
}

/* Einmalige Korrektur: Früher buchte der „bezahlt"-Haken nur die Umlage des
   jeweiligen Treffens. Gemeint ist aber, dass alles Fällige bezahlt wurde —
   zu niedrige Buchungen werden auf den damals offenen Betrag angehoben. */
function migratePaidInFull() {
  if (state.settings.paidInFull) return;
  state.settings.paidInFull = true;
  [...state.meetings].sort((a, b) => a.date.localeCompare(b.date)).forEach((mt) => {
    state.payments.filter((p) => p.meetingId === mt.id).forEach((p) => {
      p.amount = Math.max(p.amount, amountDue(p.memberId, mt.date, mt.id, chargeFor(mt, p.memberId)));
    });
  });
  save();
}

/* ---- Speicherung: IndexedDB (robust, groß) mit localStorage-Fallback ---- */

const DB_NAME = 'stt-kasse';
const STORE = 'kv';

let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function loadAsync() {
  // 1) Versuch: IndexedDB
  try {
    const db = await openDB();
    const val = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get('state');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (val) {
      state = val;
      normalizeState();
      return;
    }
  } catch (e) {
    console.error('IndexedDB nicht lesbar, falle auf localStorage zurück:', e);
  }
  // 2) Migration: alte Version speicherte in localStorage
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      state = JSON.parse(raw);
      normalizeState();
      persist();
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch (e) {
    console.error('Konnte Daten nicht laden:', e);
  }
  normalizeState();
}

/* Debounced Schreiben: save()-Aufrufe landen gebündelt in der IndexedDB.
   Bei Fehlern (z. B. privater Modus) fallback auf localStorage. */
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 0);
}

async function persist() {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(state, 'state');
  } catch (e) {
    console.error('IndexedDB-Schreiben fehlgeschlagen, fallback auf localStorage:', e);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e2) {
      console.error('Auch localStorage-Speichern fehlgeschlagen:', e2);
    }
  }
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function fmt(amount) {
  return amount.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
}

function fmtDate(iso) {
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
}

function todayISO() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* Letzter Freitag im Monat (Stammtisch-Termin) */

function lastFridayOfMonth(year, monthIdx) {
  const d = new Date(year, monthIdx + 1, 0); // letzter Tag des Monats
  while (d.getDay() !== 5) d.setDate(d.getDate() - 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function nextStammtischISO() {
  const now = new Date();
  let iso = lastFridayOfMonth(now.getFullYear(), now.getMonth());
  if (iso < todayISO()) {
    const nextMonth = now.getMonth() === 11 ? 0 : now.getMonth() + 1;
    const nextYear = now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
    iso = lastFridayOfMonth(nextYear, nextMonth);
  }
  return iso;
}

/* ================= Anwesenheit & Berechnungen ================= */

const STATUS = {
  present: { label: 'Anwesend', cls: 'status-present' },
  excused: { label: 'Entschuldigt', cls: 'status-excused' },
  absent: { label: 'Fehlt', cls: 'status-absent' }
};
const STATUS_ORDER = ['present', 'excused', 'absent'];

const MEETING_TYPES = {
  treffen: { label: 'Treffen', cls: '' },
  weihnachtsfeier: { label: 'Weihnachtsfeier', cls: 'badge-xmas' },
  ausflug: { label: 'Ausflug', cls: 'badge-trip' }
};

function statusOf(meeting, memberId) {
  return meeting.attendance ? meeting.attendance[memberId] : undefined;
}

/* Geschuldet pro Person:
   - anwesend oder entschuldigt: Umlage
   - unentschuldigt gefehlt: Umlage + Strafe
   - plus Sonderumlagen (z. B. verteilter Ausflug-Fehlbetrag) */
function owedByMember(memberId) {
  const penalty = state.settings.penalty;
  const fromMeetings = state.meetings.reduce((sum, m) => {
    const st = statusOf(m, memberId);
    if (st === 'present' || st === 'excused') return sum + m.amount;
    if (st === 'absent') return sum + m.amount + penalty;
    return sum;
  }, 0);
  const fromDues = state.dues.reduce((sum, d) => (d.memberId === memberId ? sum + d.amount : sum), 0);
  return fromMeetings + fromDues;
}

/* Gezahlt pro Person: Einzahlungen + vorgestreckte Ausgaben + Auslagen
   (z. B. Weihnachtsfeier). Übersteigt dies die Schulden, geht der
   Stammtisch bei der Person ins Minus. */
function paidByMember(memberId) {
  const fromPayments = state.payments.reduce((sum, p) => (p.memberId === memberId ? sum + p.amount : sum), 0);
  const fromAdvances = state.advances.reduce((sum, a) => (a.memberId === memberId ? sum + a.amount : sum), 0);
  const advanced = state.trips.reduce((sum, t) => {
    const adv = (t.expenses || []).filter((e) => e.paidBy === memberId).reduce((s, e) => s + e.amount, 0);
    return sum + adv;
  }, 0);
  return fromPayments + fromAdvances + advanced;
}

function balanceOf(memberId) {
  const m = state.members.find((m) => m.id === memberId);
  const start = m && m.initialBalance ? m.initialBalance : 0;
  return start + paidByMember(memberId) - owedByMember(memberId);
}

/* Belastung einer Person durch ein Treffen (Umlage, ggf. plus Strafe) */
function chargeFor(meeting, memberId) {
  const st = statusOf(meeting, memberId);
  if (!st) return 0;
  return meeting.amount + (st === 'absent' ? state.settings.penalty : 0);
}

/* Was eine Person bei einem Treffen insgesamt zu zahlen hat: alle
   Rückstände bis zu diesem Datum plus die Belastung des Treffens selbst
   (charge), abzüglich Guthaben. Bereits zu diesem Treffen gebuchte
   Zahlungen zählen nicht mit. Spätere Termine werden nicht mitkassiert;
   was später schon nachgezahlt wurde, ist nicht mehr fällig. */
function amountDue(memberId, date, meetingId, charge) {
  const member = state.members.find((m) => m.id === memberId);
  const start = (member && member.initialBalance) || 0;
  const openUntil = (limit) => {
    const inTime = (x) => !limit || x.date <= limit;
    const sum = (list) => list.reduce((s, x) => s + x.amount, 0);
    const mine = (x) => x.memberId === memberId && inTime(x);
    const owed = charge
      + state.meetings.filter((m) => m.id !== meetingId && inTime(m)).reduce((s, m) => s + chargeFor(m, memberId), 0)
      + sum(state.dues.filter(mine));
    const paid = sum(state.payments.filter((p) => mine(p) && !(meetingId && p.meetingId === meetingId)))
      + sum(state.advances.filter(mine))
      + state.trips.filter(inTime).reduce((s, t) => s + sum((t.expenses || []).filter((e) => e.paidBy === memberId)), 0);
    return owed - paid - start;
  };
  return Math.max(0, Math.round(Math.min(openUntil(date), openUntil(null)) * 100) / 100);
}

function unexcusedAbsences(memberId) {
  return state.meetings.filter((m) => statusOf(m, memberId) === 'absent').length;
}

function totalCash() {
  return state.payments.reduce((sum, p) => sum + p.amount, 0);
}

function totalOpen() {
  return state.members.reduce((sum, m) => {
    const bal = balanceOf(m.id);
    return bal < 0 ? sum - bal : sum;
  }, 0);
}

/* Was der Stammtisch insgesamt bei seinen Mitgliedern schuldet */
function totalCredit() {
  return state.members.reduce((sum, m) => {
    const bal = balanceOf(m.id);
    return bal > 0 ? sum + bal : sum;
  }, 0);
}

function sumDeposits() {
  return state.transfers.filter((t) => t.kind === 'deposit').reduce((sum, t) => sum + t.amount, 0);
}

function sumWithdrawals() {
  return state.trips.reduce((sum, t) => sum + (t.withdrawals || []).reduce((s, w) => s + w.amount, 0), 0);
}

/* Bargeld von den Leuten, das noch zur Bank muss. Ausflug-Abhebungen sind
   rein informativ: Das Geld kommt von der Bank, nicht aus diesem Bargeld. */
function pendingTransfer() {
  return totalCash() - sumDeposits();
}

/* Bargeld-Einnahmen aus den Treffen (über die „bezahlt"-Haken gebucht) */
function meetingCash() {
  return state.payments.reduce((sum, p) => (p.meetingId ? sum + p.amount : sum), 0);
}

function tripNumbers(trip) {
  const abgehoben = (trip.withdrawals || []).reduce((s, w) => s + w.amount, 0);
  const ausgaben = (trip.expenses || []).reduce((s, e) => s + e.amount, 0);
  const vorgestreckt = (trip.expenses || []).filter((e) => e.paidBy).reduce((s, e) => s + e.amount, 0);
  const rest = abgehoben + vorgestreckt - ausgaben;
  return { abgehoben, ausgaben, vorgestreckt, rest };
}

function memberName(id) {
  const m = state.members.find((m) => m.id === id);
  return m ? m.name : '(unbekannt)';
}

/* ================= Ort-Rotation ================= */

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* Hält die Rotationsreihenfolge synchron mit den aktiven Mitgliedern */
function ensureRotation() {
  if (!state.rotation || !Array.isArray(state.rotation.order)) state.rotation = { order: [], pos: 0 };
  const active = state.members.filter((m) => m.active !== false).map((m) => m.id);
  state.rotation.order = state.rotation.order.filter((id) => active.includes(id));
  active.forEach((id) => { if (!state.rotation.order.includes(id)) state.rotation.order.push(id); });
  if (!state.rotation.order.length) state.rotation.pos = 0;
  else if (state.rotation.pos >= state.rotation.order.length) state.rotation.pos = 0;
}

function nextChooser() {
  ensureRotation();
  return state.rotation.order[state.rotation.pos] || null;
}

/* Nach einem Treffen: der Bestimmer rückt ans Ende.
   Bei Override (jemand anderes als der Nächste) ebenso. */
function advanceRotation(chooserId) {
  ensureRotation();
  const order = state.rotation.order;
  if (!order.length) return;
  if (order[state.rotation.pos] === chooserId) {
    state.rotation.pos = (state.rotation.pos + 1) % order.length;
    return;
  }
  const idx = order.indexOf(chooserId);
  if (idx > -1) {
    order.splice(idx, 1);
    if (idx < state.rotation.pos) state.rotation.pos--;
    order.push(chooserId);
  } else {
    order.push(chooserId);
  }
  if (state.rotation.pos >= order.length) state.rotation.pos = 0;
}

function reshuffleRotation() {
  state.rotation = { order: shuffle(state.members.filter((m) => m.active !== false).map((m) => m.id)), pos: 0 };
  save();
}

/* ================= UI-Grundgerüst ================= */

const app = document.getElementById('app');
const viewTitle = document.getElementById('view-title');
let currentView = 'dashboard';

const TITLES = {
  dashboard: 'Überblick',
  meetings: 'Treffen',
  trips: 'Ausflüge',
  payments: 'Zahlungen',
  members: 'Leute',
  settings: 'Einstellungen'
};

function navigate(view) {
  currentView = view;
  viewTitle.textContent = TITLES[view];
  document.querySelectorAll('.tab').forEach((t) =>
    t.classList.toggle('active', t.dataset.view === view)
  );
  render();
}

function render() {
  if (currentView === 'dashboard') renderDashboard();
  else if (currentView === 'meetings') renderMeetings();
  else if (currentView === 'trips') renderTrips();
  else if (currentView === 'members') renderMembers();
  else if (currentView === 'payments') renderPayments();
  else if (currentView === 'settings') renderSettings();
}

document.querySelectorAll('.tab').forEach((t) =>
  t.addEventListener('click', () => navigate(t.dataset.view))
);

/* ================= Modal & Toast ================= */

function openModal(html) {
  const root = document.getElementById('modal-root');
  root.innerHTML =
    '<div class="modal-backdrop"><div class="modal">' + html + '</div></div>';
  root.querySelector('.modal-backdrop').addEventListener('click', (e) => {
    if (e.target.classList.contains('modal-backdrop')) closeModal();
  });
}

function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
}

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 2200);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function parseEuro(str) {
  return parseFloat(String(str).replace(',', '.'));
}

/* ================= View: Überblick ================= */

function renderDashboard() {
  const pending = pendingTransfer();
  const open = totalOpen();
  const credit = totalCredit();
  const members = state.members.filter((m) => m.active !== false);
  const bank = state.settings.bankBalance;

  /* Überweisungs-Historie: Kasse → Bank und Ausflüge → Empfänger (Hotel, Verkehr) */
  const transferRows = [
    ...state.transfers.filter((t) => t.kind === 'deposit').map((t) => ({
      id: t.id, date: t.date, amount: t.amount, label: '→ Bank',
      sub: t.note || '', deletable: true
    })),
    ...state.trips.flatMap((trip) => (trip.bankTransfers || []).filter((x) => x.booked).map((x) => ({
      id: x.id, date: x.date, amount: x.amount,
      label: '→ ' + (x.label || 'Ausflug'),
      sub: 'Ausflug ' + trip.title, deletable: false
    })))
  ].sort((a, b) => b.date.localeCompare(a.date));

  const transferList = transferRows.length
    ? transferRows.slice(0, 5).map((t) => `
        <div class="row">
          <div>
            <div class="name">${esc(t.label)} ${fmt(t.amount)}</div>
            <div class="sub">${fmtDate(t.date)}${t.sub ? ' · ' + esc(t.sub) : ''}</div>
          </div>
          ${t.deletable ? `<button class="btn small danger" data-del-transfer="${t.id}">×</button>` : ''}
        </div>`).join('') +
      (transferRows.length > 5 ? `<div class="sub" style="padding:8px 0 0;">… und ${transferRows.length - 5} weitere</div>` : '')
    : '<div class="sub" style="padding:4px 0;">Noch nichts überwiesen.</div>';

  const salden = members
    .map((m) => ({ m, bal: balanceOf(m.id), misses: unexcusedAbsences(m.id) }))
    .sort((a, b) => a.bal - b.bal);

  const saldoHtml = salden.length
    ? salden.map(({ m, bal, misses }) => `
      <div class="row">
        <div>
          <div class="name">${esc(m.name)}</div>
          <div class="sub">${bal > 0 ? 'Stammtisch schuldet ' + fmt(bal) : 'gezahlt ' + fmt(paidByMember(m.id)) + ' · geschuldet ' + fmt(owedByMember(m.id))}${misses ? ' · ' + misses + '× unentschuldigt gefehlt' : ''}</div>
        </div>
        <span class="badge ${bal >= 0 ? 'pos' : 'neg'}">${fmt(bal)}</span>
      </div>`).join('')
    : '<div class="empty">Noch keine Leute angelegt.<br>Lege sie unter „Leute“ an.</div>';

  app.innerHTML = `
    <div class="summary-grid">
      <div class="card">
        <div class="sub">Bankstand (manuell)</div>
        <div class="big-number ${bank != null && bank >= 0 ? 'pos' : 'neg'}">${bank != null ? fmt(bank) : '–'}</div>
        <button class="btn small secondary" id="btn-edit-bank" style="margin-top:6px;">${bank != null ? 'Ändern' : 'Bankstand setzen'}</button>
      </div>
      <div class="card">
        <div class="sub">Noch zu überweisen</div>
        <div class="big-number ${pending > 0 ? 'neg' : 'pos'}">${fmt(pending)}</div>
        <div class="sub" style="margin-top:4px;">Eingenommen: ${fmt(totalCash())} · davon aus Treffen: ${fmt(meetingCash())} · zur Bank überwiesen: ${fmt(sumDeposits())} ${sumWithdrawals() ? '<br>Info: für Ausflüge von der Bank abgehoben: ' + fmt(sumWithdrawals()) : ''}</div>
        <button class="btn small" id="btn-book-transfer" style="margin-top:6px;" ${pending <= 0 ? 'disabled style="margin-top:6px; opacity:0.4;"' : ''}>Als überwiesen buchen</button>
      </div>
    </div>
    <div class="card">
      <div class="sub" style="margin-bottom:4px;">Überweisungen zur Bank</div>
      ${transferList}
      <button class="btn small secondary" id="btn-manual-transfer" style="margin-top:8px;">+ Eigene Überweisung erfassen</button>
    </div>
    <div class="summary-grid">
      <div class="card">
        <div class="sub">Offene Beiträge</div>
        <div class="big-number ${open > 0 ? 'neg' : 'pos'}">${fmt(open)}</div>
        <div class="sub">Mitglieder schulden dem Stammtisch</div>
      </div>
      <div class="card">
        <div class="sub">Stammtisch schuldet</div>
        <div class="big-number ${credit > 0 ? 'neg' : 'pos'}">${fmt(credit)}</div>
        <div class="sub">an Mitglieder mit Guthaben</div>
      </div>
    </div>
    <div class="card">
      <div class="sub">Nächster Stammtisch: ${fmtDate(nextStammtischISO())} (letzter Freitag im Monat)</div>
    </div>
    <div class="section-title">Salden pro Person</div>
    <div class="sub" style="margin-bottom:8px;">Saldo aktuell (alle Treffen)</div>
    <div class="card">${saldoHtml}</div>
  `;

  document.getElementById('btn-edit-bank').addEventListener('click', bankBalanceForm);
  const bookBtn = document.getElementById('btn-book-transfer');
  if (pending > 0) bookBtn.addEventListener('click', () => {
    if (confirm(`${fmt(pending)} jetzt als überwiesen buchen?`)) {
      state.transfers.push({ id: uid(), date: todayISO(), amount: pending, note: '', kind: 'deposit' });
      save(); render(); toast('Überweisung gebucht');
    }
  });
  document.getElementById('btn-manual-transfer').addEventListener('click', transferForm);
  app.querySelectorAll('[data-del-transfer]').forEach((b) =>
    b.addEventListener('click', () => {
      if (confirm('Diese Überweisung wirklich löschen?')) {
        state.transfers = state.transfers.filter((t) => t.id !== b.dataset.delTransfer);
        save(); render(); toast('Überweisung gelöscht');
      }
    })
  );
}

function bankBalanceForm() {
  const bank = state.settings.bankBalance;
  openModal(`
    <h2>Bankstand aktualisieren</h2>
    <div class="field">
      <label>Aktueller Kontostand (€) – frei aus dem Online-Banking ablesen</label>
      <input type="number" id="bb-amount" inputmode="decimal" step="0.01" value="${bank != null ? bank : ''}" placeholder="z. B. 240.50">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="bb-cancel">Abbrechen</button>
      <button class="btn" id="bb-save">Speichern</button>
    </div>
  `);
  document.getElementById('bb-cancel').addEventListener('click', closeModal);
  document.getElementById('bb-save').addEventListener('click', () => {
    const raw = document.getElementById('bb-amount').value.trim();
    if (raw === '') {
      state.settings.bankBalance = null;
    } else {
      const v = parseEuro(raw);
      if (isNaN(v)) { toast('Bitte einen Betrag eingeben'); return; }
      state.settings.bankBalance = v;
    }
    save(); closeModal(); render(); toast('Bankstand aktualisiert');
  });
}

function transferForm() {
  openModal(`
    <h2>Überweisung erfassen</h2>
    <div class="field">
      <label>Betrag (€)</label>
      <input type="number" id="tf-amount" inputmode="decimal" step="0.01" placeholder="z. B. 150.00">
    </div>
    <div class="field">
      <label>Datum</label>
      <input type="date" id="tf-date" value="${todayISO()}">
    </div>
    <div class="field">
      <label>Notiz (optional)</label>
      <input type="text" id="tf-note" placeholder="z. B. nachgetragen">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="tf-cancel">Abbrechen</button>
      <button class="btn" id="tf-save">Speichern</button>
    </div>
  `);
  document.getElementById('tf-cancel').addEventListener('click', closeModal);
  document.getElementById('tf-save').addEventListener('click', () => {
    const amount = parseEuro(document.getElementById('tf-amount').value);
    const date = document.getElementById('tf-date').value;
    const note = document.getElementById('tf-note').value.trim();
    if (isNaN(amount) || amount <= 0 || !date) { toast('Betrag und Datum angeben'); return; }
    state.transfers.push({ id: uid(), date, amount, note, kind: 'deposit' });
    save(); closeModal(); render(); toast('Überweisung erfasst');
  });
}

/* ================= View: Treffen ================= */

function renderMeetings() {
  const meetings = [...state.meetings].sort((a, b) => b.date.localeCompare(a.date));
  ensureRotation();

  const rotationCard = state.members.filter((m) => m.active !== false).length ? `
    <div class="card">
      <div class="row" style="padding-top:0; border-bottom:none;">
        <div>
          <div class="name" style="font-weight:600;">Ort-Rotation</div>
          <div class="sub">${nextChooser() ? 'Nächsten Treffpunkt bestimmt: ' + esc(memberName(nextChooser())) : 'Keine aktiven Mitglieder'}</div>
        </div>
        <button class="btn small secondary" id="btn-reshuffle">Neu mischen</button>
      </div>
      <div class="sub" style="padding-top:4px;">Reihenfolge: ${state.rotation.order.map((id, i) => (i === state.rotation.pos ? '<strong>' + esc(memberName(id)) + '</strong>' : esc(memberName(id)))).join(' → ')}</div>
    </div>` : '';

  const list = meetings.length
    ? meetings.map((m) => {
        const present = Object.values(m.attendance || {}).filter((s) => s === 'present').length;
        const excused = Object.values(m.attendance || {}).filter((s) => s === 'excused').length;
        const type = m.type && m.type !== 'treffen'
          ? ` <span class="badge ${MEETING_TYPES[m.type].cls}">${MEETING_TYPES[m.type].label}</span>` : '';
        const ort = m.location ? ' · Ort: ' + esc(m.location) + (m.chooser ? ' (' + esc(memberName(m.chooser)) + ')' : '') : '';
        return `
      <div class="row" data-open-meeting="${m.id}" style="cursor:pointer;">
        <div>
          <div class="name">${esc(m.title)}${type}</div>
          <div class="sub">${fmtDate(m.date)} · ${fmt(m.amount)} p. P. · ${present} da${excused ? ', ' + excused + ' entschuldigt' : ''}${ort}</div>
          ${m.note ? `<div class="sub">${esc(m.note)}</div>` : ''}
        </div>
        <div>
          <button class="btn small secondary" data-edit-meeting="${m.id}">Ändern</button>
          <button class="btn small danger" data-del-meeting="${m.id}">×</button>
          <span class="chev">›</span>
        </div>
      </div>`;
      }).join('')
    : '<div class="empty">Noch kein Treffen erfasst.<br>Tippe unten auf „Neues Treffen“.</div>';

  app.innerHTML = `
    ${rotationCard}
    <div class="card">${list}</div>
    <div class="sub" style="margin:-4px 0 12px 4px;">Treffen antippen für Details, „Ändern“ zum Bearbeiten.</div>
    <button class="btn full" id="btn-new-meeting">+ Neues Treffen</button>
  `;

  const reshuffleBtn = document.getElementById('btn-reshuffle');
  if (reshuffleBtn) reshuffleBtn.addEventListener('click', () => {
    if (confirm('Reihenfolge wirklich neu auslosen? Die bisherige Rotation wird verworfen.')) {
      reshuffleRotation(); render(); toast('Neue Reihenfolge ausgelost');
    }
  });
  document.getElementById('btn-new-meeting').addEventListener('click', () => meetingForm());
  app.querySelectorAll('[data-open-meeting]').forEach((row) =>
    row.addEventListener('click', () => meetingDetail(row.dataset.openMeeting))
  );
  app.querySelectorAll('[data-edit-meeting]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      meetingForm(b.dataset.editMeeting);
    })
  );
  app.querySelectorAll('[data-del-meeting]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (confirm('Dieses Treffen wirklich löschen?')) {
        state.meetings = state.meetings.filter((m) => m.id !== b.dataset.delMeeting);
        save(); render(); toast('Treffen gelöscht');
      }
    })
  );
}

/* Anwesenheits-Verlauf eines Treffens */
function meetingDetail(meetingId) {
  const m = state.meetings.find((x) => x.id === meetingId);
  if (!m) return;
  const entries = state.members
    .map((mm) => ({ mm, st: statusOf(m, mm.id) }))
    .filter(({ st }) => st);
  const erwartet = entries.reduce((sum, { st }) =>
    sum + (st === 'absent' ? m.amount + state.settings.penalty : m.amount), 0);

  const ort = m.location || m.chooser
    ? `<div class="sub" style="margin-bottom:4px;">Ort: ${m.location ? esc(m.location) : 'offen'}${m.chooser ? ' · bestimmt von ' + esc(memberName(m.chooser)) : ''}</div>`
    : '';
  const typeBadge = m.type && m.type !== 'treffen'
    ? ` <span class="badge ${MEETING_TYPES[m.type].cls}">${MEETING_TYPES[m.type].label}</span>` : '';
  const noteLine = m.note
    ? `<div class="sub" style="margin-bottom:4px;">${esc(m.note)}</div>` : '';
  const tripHint = m.type === 'ausflug'
    ? `<div class="sub" style="margin:8px 0 0;">Kosten für diesen Ausflug im Reiter „Ausflüge“ erfassen (Abhebungen, Ausgaben, Bilanz).</div>` : '';
  openModal(`
    <h2>${esc(m.title)}${typeBadge}</h2>
    <div class="sub" style="margin-bottom:4px;">${fmtDate(m.date)} · ${fmt(m.amount)} pro Person · in der Kasse erwartet: ${fmt(erwartet)}</div>
    ${ort}
    ${noteLine}
    ${tripHint}
    <div class="card" style="margin-bottom:0">
      ${entries.length ? entries.map(({ mm, st }) => `
        <div class="row">
          <div class="name">${esc(mm.name)}</div>
          <span class="badge ${st === 'present' ? 'pos' : st === 'excused' ? 'neutral' : 'neg'}">${STATUS[st].label}</span>
        </div>`).join('') : '<div class="empty">Keine Anwesenheit erfasst.</div>'}
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="md-close">Schließen</button>
      <button class="btn" id="md-edit">Bearbeiten</button>
    </div>
  `);
  document.getElementById('md-close').addEventListener('click', closeModal);
  document.getElementById('md-edit').addEventListener('click', () => meetingForm(m.id));
}

function meetingForm(editId) {
  const meeting = editId ? state.meetings.find((m) => m.id === editId) : null;
  const activeMembers = state.members.filter((m) => m.active !== false);

  if (!activeMembers.length) {
    toast('Erst Leute unter „Leute“ anlegen');
    return;
  }

  /* Vorauswahl: bei vorhandenen Treffen der eingetragene Status
     (ohne Eintrag: anwesend). Bei neuen Treffen: fehlt; Roman ist
     standardmäßig entschuldigt. */
  const defaultStatus = (m) => {
    if (meeting) return statusOf(meeting, m.id) || 'present';
    return m.name.trim().toLowerCase() === 'roman' ? 'excused' : 'absent';
  };

  /* Wer hat den Betrag für dieses Treffen schon bezahlt?
     (Erfasst über die Zahlungen mit meetingId) */
  const paidSet = new Set(
    meeting ? state.payments.filter((p) => p.meetingId === meeting.id).map((p) => p.memberId) : []
  );

  openModal(`
    <h2>${meeting ? 'Treffen bearbeiten' : 'Neues Treffen'}</h2>
    <div class="field">
      <label>Titel</label>
      <input type="text" id="mf-title" value="${meeting ? esc(meeting.title) : 'Stammtisch'}">
    </div>
    <div class="field">
      <label>Art</label>
      <select id="mf-type">
        ${Object.entries(MEETING_TYPES).map(([key, t]) =>
          `<option value="${key}" ${(meeting ? meeting.type || 'treffen' : 'treffen') === key ? 'selected' : ''}>${t.label}</option>`).join('')}
      </select>
    </div>
    <div class="field">
      <label>Datum – Vorschlag letzter Freitag im Monat, frei änderbar (z. B. 19.12. für die Weihnachtsfeier)</label>
      <input type="date" id="mf-date" value="${meeting ? meeting.date : nextStammtischISO()}">
    </div>
    <div class="field">
      <label>Umlage pro Person (€)</label>
      <input type="number" id="mf-amount" inputmode="decimal" step="0.01" min="0" value="${meeting ? meeting.amount : state.settings.dues}">
    </div>
    <div class="field">
      <label>Info / Notiz (optional)</label>
      <input type="text" id="mf-note" value="${meeting && meeting.note ? esc(meeting.note) : ''}" placeholder="z. B. Geschenke mitbringen, Start 18 Uhr">
    </div>
    <div class="field">
      <label>Treffpunkt / Ort (optional)</label>
      <input type="text" id="mf-location" value="${meeting && meeting.location ? esc(meeting.location) : ''}" placeholder="z. B. Bei Mario, Gasthaus Linde">
    </div>
    <div class="field">
      <label>Ort bestimmt</label>
      <select id="mf-chooser">
        <option value="">— niemand —</option>
        ${state.members.filter((m) => m.active !== false).map((m) => {
          const isNext = !meeting && nextChooser() === m.id;
          const selected = meeting ? meeting.chooser === m.id : isNext;
          return `<option value="${m.id}" ${selected ? 'selected' : ''}>${esc(m.name)}${isNext ? ' (als Nächstes dran)' : ''}</option>`;
        }).join('')}
      </select>
      <div class="sub" style="margin-top:4px;">Vorauswahl ist die Rotation. Wer anderweitig bestimmt, rutscht in der Reihenfolge nach hinten.</div>
    </div>
    <div class="field">
      <label>Wer war da? (Tippen wechselt: Anwesend → Entschuldigt → Fehlt)</label>
      <div class="card" style="margin-bottom:0">
        ${activeMembers.map((m) => {
          const st = defaultStatus(m);
          return `
          <div class="check-row">
            <span>${esc(m.name)} <span class="mf-balance" data-member="${m.id}"></span></span>
            <span style="display:flex; align-items:center; gap:8px;">
              <label style="display:flex; align-items:center; gap:4px; font-size:0.85rem; color:var(--muted);">
                <input type="checkbox" class="paid-check" data-member="${m.id}" ${paidSet.has(m.id) ? 'checked' : ''}>bezahlt <span class="paid-amount" data-member="${m.id}"></span>
              </label>
              <button type="button" class="btn small status-btn ${STATUS[st].cls}" data-member="${m.id}" data-status="${st}">${STATUS[st].label}</button>
            </span>
          </div>`;
        }).join('')}
      </div>
      <div class="sub" style="margin-top:4px;">Saldo nach diesem Termin: rot = muss zahlen, grün = Guthaben. „bezahlt" abhaken bucht den gesamten fälligen Betrag (Rückstände + dieses Treffen) als Einzahlung.</div>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="mf-cancel">Abbrechen</button>
      <button class="btn" id="mf-save">Speichern</button>
    </div>
    <div style="margin-top:12px; text-align:center;">
      <div class="sub">Bargeld von diesem Treffen</div>
      <div class="big-number pos" id="mf-cash-sum"></div>
      <div class="sub" id="mf-cash-count"></div>
    </div>
  `);

  /* Saldo nach diesem Termin je Person. Beim Bearbeiten eines schon
     gespeicherten Treffens sind dessen Belastung und evtl. gebuchte
     Zahlungen bereits im Saldo enthalten — sie werden herausgerechnet,
     damit nichts doppelt zählt. Rot = muss zahlen, grün = Guthaben. */
  const penalty = state.settings.penalty;
  const oldPaidOf = (mid) => (meeting ? state.payments : [])
    .filter((p) => p.meetingId === meeting.id && p.memberId === mid)
    .reduce((s, p) => s + p.amount, 0);

  /* Betrag, den der „bezahlt"-Haken bucht. Ein bereits gebuchter und nicht
     angetasteter Haken behält seinen Betrag (nur Änderungen an Umlage oder
     Anwesenheit wirken sich aus), sonst wird alles Fällige gebucht. */
  const touched = new Set();
  const paymentFor = (mid, charge) => {
    if (paidSet.has(mid) && !touched.has(mid)) {
      return Math.max(0, Math.round((oldPaidOf(mid) + charge - chargeFor(meeting, mid)) * 100) / 100);
    }
    const date = document.getElementById('mf-date').value || todayISO();
    return amountDue(mid, date, meeting ? meeting.id : null, charge);
  };

  const updateBalances = () => {
    const amount = parseEuro(document.getElementById('mf-amount').value) || 0;
    let cashSum = 0;
    let cashCount = 0;
    document.querySelectorAll('.mf-balance').forEach((el) => {
      const mid = el.dataset.member;
      const btn = document.querySelector('.status-btn[data-member="' + mid + '"]');
      const st = btn ? btn.dataset.status : 'present';
      const paid = document.querySelector('.paid-check[data-member="' + mid + '"]');
      let due = 0;
      if (st === 'present' || st === 'excused') due = amount;
      else if (st === 'absent') due = amount + penalty;
      let oldNet = 0; // Zahlungen minus Belastung dieses Treffens (schon im Saldo)
      if (meeting) {
        oldNet = oldPaidOf(mid) - chargeFor(meeting, mid);
      }
      const paying = paid && paid.checked ? paymentFor(mid, due) : 0;
      document.querySelector('.paid-amount[data-member="' + mid + '"]').textContent = paying ? fmt(paying) : '';
      cashSum += paying;
      if (paying) cashCount++;
      const saldo = Math.round((balanceOf(mid) - oldNet - due + paying) * 100) / 100;
      if (saldo < 0) el.innerHTML = '<span class="txt-neg">-' + fmt(-saldo) + '</span>';
      else if (saldo > 0) el.innerHTML = '<span class="txt-pos">+' + fmt(saldo) + '</span>';
      else el.innerHTML = '<span class="sub">' + fmt(0) + '</span>';
    });
    document.getElementById('mf-cash-sum').textContent = fmt(cashSum);
    document.getElementById('mf-cash-count').textContent =
      cashCount === 1 ? '1 Person hat bezahlt' : cashCount + ' Personen haben bezahlt';
  };
  updateBalances();
  document.getElementById('mf-amount').addEventListener('input', updateBalances);
  document.getElementById('mf-date').addEventListener('input', updateBalances);
  document.querySelectorAll('.paid-check').forEach((c) =>
    c.addEventListener('change', () => { touched.add(c.dataset.member); updateBalances(); })
  );

  document.querySelectorAll('.status-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const next = STATUS_ORDER[(STATUS_ORDER.indexOf(btn.dataset.status) + 1) % STATUS_ORDER.length];
      btn.dataset.status = next;
      btn.textContent = STATUS[next].label;
      btn.className = 'btn small status-btn ' + STATUS[next].cls;
      updateBalances();
    })
  );

  document.getElementById('mf-cancel').addEventListener('click', closeModal);
  document.getElementById('mf-save').addEventListener('click', () => {
    const title = document.getElementById('mf-title').value.trim() || 'Stammtisch';
    const date = document.getElementById('mf-date').value;
    const amount = parseEuro(document.getElementById('mf-amount').value);
    if (!date || isNaN(amount) || amount < 0) {
      toast('Datum und Betrag angeben');
      return;
    }
    /* Inzwischen inaktive Leute stehen nicht im Formular: Eintrag behalten */
    const attendance = meeting ? { ...meeting.attendance } : {};
    document.querySelectorAll('.status-btn').forEach((btn) => {
      attendance[btn.dataset.member] = btn.dataset.status;
    });
    const location = document.getElementById('mf-location').value.trim();
    const chooser = document.getElementById('mf-chooser').value || null;
    const type = document.getElementById('mf-type').value || 'treffen';
    const note = document.getElementById('mf-note').value.trim();

    /* Beträge der „bezahlt"-Haken ermitteln, solange der alte Stand noch gilt */
    const booked = [...document.querySelectorAll('.paid-check:checked')].map((c) => {
      const memberId = c.dataset.member;
      const charge = attendance[memberId] === 'absent' ? amount + penalty : amount;
      return { memberId, amount: paymentFor(memberId, charge) };
    });

    const meetingId = meeting ? meeting.id : uid();
    if (meeting) {
      meeting.title = title;
      meeting.date = date;
      meeting.amount = amount;
      meeting.attendance = attendance;
      meeting.location = location;
      meeting.type = type;
      meeting.note = note;
      const chooserChanged = meeting.chooser !== chooser;
      meeting.chooser = chooser;
      if (chooser && chooserChanged) advanceRotation(chooser);
    } else {
      state.meetings.push({ id: meetingId, title, date, amount, type, note, location, chooser, attendance });
      if (chooser) advanceRotation(chooser);
    }

    /* „bezahlt"-Abhakungen als Einzahlungen buchen. Vorher alle Zahlungen
       zu diesem Treffen entfernen, damit Bearbeiten nichts doppelt bucht. */
    const inForm = new Set(activeMembers.map((m) => m.id));
    state.payments = state.payments.filter((p) => p.meetingId !== meetingId || !inForm.has(p.memberId));
    booked.forEach((b) => {
      if (b.amount > 0) {
        state.payments.push({ id: uid(), memberId: b.memberId, amount: b.amount, date, note: title, meetingId });
      }
    });
    save();
    closeModal();
    render();
    toast('Treffen gespeichert');
    exportBackup(); // automatisches Backup nach jedem gespeicherten Treffen
  });
}

/* ================= View: Ausflüge ================= */

function renderTrips() {
  const trips = [...state.trips].sort((a, b) => b.date.localeCompare(a.date));
  const year = new Date().getFullYear();
  const sel = state.orgSelections.find((s) => s.year === year);

  const orgCard = `
    <div class="card">
      <div class="name" style="font-weight:600;">Jahresausflug ${year}</div>
      <div class="sub" style="margin:4px 0 8px;">${sel && sel.memberIds.length ? 'Organisatoren: ' + sel.memberIds.map((id) => esc(memberName(id))).join(' & ') : 'Organisatoren noch nicht bestimmt (2 Mitglieder)'}</div>
      ${sel && sel.note ? `<div class="sub" style="margin-bottom:8px;">${esc(sel.note)}</div>` : ''}
      <div class="btn-row">
        <button class="btn secondary" id="btn-org-draw">2 auslosen</button>
        <button class="btn secondary" id="btn-org-manual">${sel ? 'Ändern' : 'Manuell festlegen'}</button>
      </div>
    </div>`;

  const history = state.orgSelections
    .filter((s) => s.year !== year)
    .sort((a, b) => b.year - a.year);
  const historyCard = history.length ? `
    <div class="section-title">Frühere Jahre</div>
    <div class="card">
      ${history.map((s) => `
        <div class="row">
          <div>
            <div class="name">${s.year}: ${s.memberIds.map((id) => esc(memberName(id))).join(' & ')}</div>
            ${s.note ? `<div class="sub">${esc(s.note)}</div>` : ''}
          </div>
          <div style="display:flex; gap:8px;">
            <button class="btn small secondary" data-edit-org="${s.id}">Ändern</button>
            <button class="btn small danger" data-del-org="${s.id}">×</button>
          </div>
        </div>`).join('')}
    </div>` : '';

  const list = trips.length
    ? trips.map((t) => {
        const n = tripNumbers(t);
        let badge;
        if (n.rest > 0) badge = `<span class="badge pos">+${fmt(n.rest)} übrig</span>`;
        else if (n.rest < 0) badge = t.distributed
          ? '<span class="badge neutral">Fehlbetrag verteilt</span>'
          : `<span class="badge neg">−${fmt(-n.rest)} fehlt</span>`;
        else badge = '<span class="badge neutral">ausgeglichen</span>';
        return `
      <div class="row" data-open-trip="${t.id}" style="cursor:pointer;">
        <div>
          <div class="name">${esc(t.title)}</div>
          <div class="sub">${fmtDate(t.date)} · Kosten ${fmt(n.ausgaben)}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          ${badge}
          <button class="btn small secondary" data-edit-trip="${t.id}">Ändern</button>
          <button class="btn small danger" data-del-trip="${t.id}">×</button>
          <span class="chev">›</span>
        </div>
      </div>`;
      }).join('')
    : '<div class="empty">Noch kein Ausflug angelegt.<br>Tippe unten auf „Neuer Ausflug“.</div>';

  app.innerHTML = `
    ${orgCard}
    ${historyCard}
    <div class="section-title">Ausflüge</div>
    <div class="card">${list}</div>
    <div class="sub" style="margin:-4px 0 12px 4px;">Ausflug antippen für Details (Abhebungen, Überweisungen, Ausgaben), „Ändern“ für Titel und Datum.</div>
    <button class="btn full" id="btn-new-trip">+ Neuer Ausflug</button>
  `;

  document.getElementById('btn-org-draw').addEventListener('click', drawOrganizers);
  document.getElementById('btn-org-manual').addEventListener('click', () => orgForm(sel ? sel.id : null));
  app.querySelectorAll('[data-edit-org]').forEach((b) =>
    b.addEventListener('click', () => orgForm(b.dataset.editOrg))
  );
  app.querySelectorAll('[data-del-org]').forEach((b) =>
    b.addEventListener('click', () => {
      if (confirm('Diese Auswahl wirklich löschen?')) {
        state.orgSelections = state.orgSelections.filter((s) => s.id !== b.dataset.delOrg);
        save(); render(); toast('Auswahl gelöscht');
      }
    })
  );
  document.getElementById('btn-new-trip').addEventListener('click', () => tripForm());
  app.querySelectorAll('[data-open-trip]').forEach((row) =>
    row.addEventListener('click', () => tripDetail(row.dataset.openTrip))
  );
  app.querySelectorAll('[data-edit-trip]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      tripForm(b.dataset.editTrip);
    })
  );
  app.querySelectorAll('[data-del-trip]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = b.dataset.delTrip;
      const trip = state.trips.find((t) => t.id === id);
      const hatSonderumlagen = trip && state.dues.some((d) => d.tripId === id);
      const msg = hatSonderumlagen
        ? 'Diesen Ausflug inkl. verteilter Fehlbeträge wirklich löschen?'
        : 'Diesen Ausflug wirklich löschen?';
      if (confirm(msg)) {
        state.trips = state.trips.filter((t) => t.id !== id);
        state.dues = state.dues.filter((d) => d.tripId !== id);
        save(); render(); toast('Ausflug gelöscht');
      }
    })
  );
}

/* Auslosung: 2 zufällige, verschiedene aktive Mitglieder für den Jahresausflug */
function drawOrganizers() {
  const active = state.members.filter((m) => m.active !== false);
  if (active.length < 2) { toast('Mind. 2 aktive Mitglieder nötig'); return; }
  const pool = [...active];
  const a = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
  const b = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
  const year = new Date().getFullYear();
  let sel = state.orgSelections.find((s) => s.year === year);
  if (!sel) {
    sel = { id: uid(), year, memberIds: [], note: '' };
    state.orgSelections.push(sel);
  }
  sel.memberIds = [a.id, b.id];
  if (!sel.note) sel.note = 'Ausgelost am ' + fmtDate(todayISO());
  save(); render(); toast(`Ausgelost: ${a.name} & ${b.name} für ${year}`);
}

/* Manuelle Festlegung / Override mit Jahr, zwei Namen und Notiz */
function orgForm(editId) {
  const active = state.members.filter((m) => m.active !== false);
  if (active.length < 2) { toast('Mind. 2 aktive Mitglieder nötig'); return; }
  const sel = editId ? state.orgSelections.find((s) => s.id === editId) : null;
  const memberOptions = (selectedId) => active.map((m) =>
    `<option value="${m.id}" ${m.id === selectedId ? 'selected' : ''}>${esc(m.name)}</option>`).join('');

  openModal(`
    <h2>Organisatoren festlegen</h2>
    <div class="field">
      <label>Jahr</label>
      <input type="number" id="of-year" inputmode="numeric" value="${sel ? sel.year : new Date().getFullYear()}">
    </div>
    <div class="field">
      <label>Organisator 1</label>
      <select id="of-a">${memberOptions(sel && sel.memberIds[0])}</select>
    </div>
    <div class="field">
      <label>Organisator 2</label>
      <select id="of-b">${memberOptions(sel && sel.memberIds[1])}</select>
    </div>
    <div class="field">
      <label>Notiz (optional)</label>
      <input type="text" id="of-note" value="${sel ? esc(sel.note) : ''}" placeholder="z. B. beschlossen auf der Weihnachtsfeier">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="of-cancel">Abbrechen</button>
      <button class="btn" id="of-save">Speichern</button>
    </div>
  `);
  document.getElementById('of-cancel').addEventListener('click', closeModal);
  document.getElementById('of-save').addEventListener('click', () => {
    const year = parseInt(document.getElementById('of-year').value, 10);
    const a = document.getElementById('of-a').value;
    const b = document.getElementById('of-b').value;
    const note = document.getElementById('of-note').value.trim();
    if (!year || isNaN(year)) { toast('Jahr angeben'); return; }
    if (!a || !b || a === b) { toast('Zwei verschiedene Mitglieder wählen'); return; }
    let entry = state.orgSelections.find((s) => s.year === year && s.id !== editId);
    if (entry) {
      entry.memberIds = [a, b];
      entry.note = note;
    } else if (sel) {
      sel.year = year;
      sel.memberIds = [a, b];
      sel.note = note;
    } else {
      state.orgSelections.push({ id: uid(), year, memberIds: [a, b], note });
    }
    save(); closeModal(); render(); toast('Organisatoren gespeichert');
  });
}

function tripForm(editId) {
  const trip = editId ? state.trips.find((t) => t.id === editId) : null;
  openModal(`
    <h2>${trip ? 'Ausflug bearbeiten' : 'Neuer Ausflug'}</h2>
    <div class="field">
      <label>Titel / Ziel – kann nachgetragen werden, sobald es feststeht</label>
      <input type="text" id="trf-title" value="${trip ? esc(trip.title) : ''}" placeholder="z. B. Wandern im Harz, noch offen">
    </div>
    <div class="field">
      <label>Datum</label>
      <input type="date" id="trf-date" value="${trip ? trip.date : todayISO()}">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="trf-cancel">Abbrechen</button>
      <button class="btn" id="trf-save">Speichern</button>
    </div>
  `);
  document.getElementById('trf-cancel').addEventListener('click', closeModal);
  document.getElementById('trf-save').addEventListener('click', () => {
    const title = document.getElementById('trf-title').value.trim();
    const date = document.getElementById('trf-date').value;
    if (!title || !date) { toast('Titel und Datum angeben'); return; }
    if (trip) {
      trip.title = title;
      trip.date = date;
    } else {
      state.trips.push({ id: uid(), title, date, withdrawals: [], expenses: [] });
    }
    save(); closeModal(); render(); toast('Ausflug gespeichert');
  });
}

function tripDetail(tripId) {
  const t = state.trips.find((x) => x.id === tripId);
  if (!t) return;
  const n = tripNumbers(t);
  const bookedTransfers = (t.bankTransfers || []).filter((x) => x.booked).reduce((s, x) => s + x.amount, 0);
  const plannedTransfers = (t.bankTransfers || []).filter((x) => !x.booked).reduce((s, x) => s + x.amount, 0);

  const withdrawRows = (t.withdrawals || []).length
    ? t.withdrawals.map((w) => `
        <div class="row">
          <div>
            <div class="name">Abhebung ${fmt(w.amount)}</div>
            <div class="sub">${w.note ? esc(w.note) : 'von der Bank'}</div>
          </div>
          <button class="btn small danger" data-del-withdraw="${w.id}">×</button>
        </div>`).join('')
    : '<div class="sub" style="padding:4px 0;">Noch nichts abgehoben.</div>';

  const expenseRows = (t.expenses || []).length
    ? t.expenses.map((e) => `
        <div class="row">
          <div>
            <div class="name">${esc(e.label)}</div>
            <div class="sub">${e.paidBy ? 'vorgestreckt von ' + esc(memberName(e.paidBy)) + ' · zählt als Einzahlung' : 'aus der Kasse bezahlt'}</div>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="badge neutral">${fmt(e.amount)}</span>
            <button class="btn small danger" data-del-expense="${e.id}">×</button>
          </div>
        </div>`).join('')
    : '<div class="sub" style="padding:4px 0;">Noch keine Ausgaben erfasst.</div>';

  const tripTransferRows = (t.bankTransfers || []).length
    ? t.bankTransfers.map((x) => `
        <div class="row">
          <div>
            <div class="name">${esc(x.label)} · ${fmt(x.amount)}</div>
            <div class="sub">${fmtDate(x.date)}</div>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button type="button" class="btn small ${x.booked ? '' : 'secondary'}" data-toggle-ttransfer="${x.id}">${x.booked ? 'überwiesen' : 'geplant'}</button>
            <button class="btn small danger" data-del-ttransfer="${x.id}">×</button>
          </div>
        </div>`).join('')
    : '<div class="sub" style="padding:4px 0;">Noch keine Überweisungen erfasst.</div>';

  let bilanz;
  if (n.rest > 0) {
    bilanz = `<div class="big-number pos" style="font-size:1.5rem;">+${fmt(n.rest)} übrig</div>
      <div class="sub">Es ist sich ausgegangen — Rest-Bargeld wieder in die Kasse / zur Bank.</div>`;
  } else if (n.rest < 0) {
    bilanz = `<div class="big-number neg" style="font-size:1.5rem;">−${fmt(-n.rest)} Fehlbetrag</div>
      <div class="sub">Mehr verbraucht als abgehoben und vorgestreckt.</div>` +
      (t.distributed
        ? `<div class="sub" style="margin-top:6px;">Am ${fmtDate(t.distributed.date)} auf ${t.distributed.memberIds.length} Mitglieder verteilt (${fmt(t.distributed.perPerson)} je Person, gerundet).</div>`
        : `<button class="btn full" id="btn-distribute" style="margin-top:10px;">Fehlbetrag auf Mitglieder verteilen</button>`);
  } else {
    bilanz = `<div class="big-number" style="font-size:1.5rem;">Auf den Cent ausgegangen</div>`;
  }

  openModal(`
    <h2>${esc(t.title)}</h2>
    <div class="sub" style="margin-bottom:12px;">${fmtDate(t.date)}</div>
    <div class="section-title">Abhebungen (von der Bank)</div>
    <div class="card">${withdrawRows}
      <button class="btn small secondary" id="btn-add-withdraw" style="margin-top:8px;">+ Abhebung erfassen</button>
    </div>
    <div class="section-title">Überweisungen (z. B. Verkehr, Hotel)</div>
    <div class="card">${tripTransferRows}
      <button class="btn small secondary" id="btn-add-ttransfer" style="margin-top:8px;">+ Überweisung erfassen</button>
    </div>
    <div class="section-title">Ausgaben</div>
    <div class="card">${expenseRows}
      <button class="btn small secondary" id="btn-add-expense" style="margin-top:8px;">+ Ausgabe erfassen</button>
    </div>
    <div class="section-title">Bilanz</div>
    <div class="card">
      <div class="sub">Abgehoben ${fmt(n.abgehoben)} · vorgestreckt ${fmt(n.vorgestreckt)} · Kosten ${fmt(n.ausgaben)}</div>
      ${(t.bankTransfers || []).length ? `<div class="sub" style="margin-top:2px;">Dazu vom Konto überwiesen: ${fmt(bookedTransfers)}${plannedTransfers ? ' · geplant: ' + fmt(plannedTransfers) : ''}</div>` : ''}
      <div style="margin-top:6px;">${bilanz}</div>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="td-close">Schließen</button>
      <button class="btn secondary" id="td-edit">Bearbeiten</button>
    </div>
  `);

  document.getElementById('btn-add-withdraw').addEventListener('click', () => withdrawForm(t.id));
  document.getElementById('btn-add-expense').addEventListener('click', () => expenseForm(t.id));
  document.getElementById('btn-add-ttransfer').addEventListener('click', () => tripTransferForm(t.id));
  document.querySelectorAll('[data-toggle-ttransfer]').forEach((b) =>
    b.addEventListener('click', () => {
      const x = t.bankTransfers.find((y) => y.id === b.dataset.toggleTtransfer);
      if (x) {
        x.booked = !x.booked;
        save(); tripDetail(t.id);
        toast(x.booked ? 'Als überwiesen gebucht' : 'Zurück auf geplant');
      }
    })
  );
  document.querySelectorAll('[data-del-ttransfer]').forEach((b) =>
    b.addEventListener('click', () => {
      t.bankTransfers = t.bankTransfers.filter((y) => y.id !== b.dataset.delTtransfer);
      save(); tripDetail(t.id); toast('Überweisung gelöscht');
    })
  );
  const distBtn = document.getElementById('btn-distribute');
  if (distBtn) distBtn.addEventListener('click', () => distributeForm(t.id));
  document.getElementById('td-close').addEventListener('click', closeModal);
  document.getElementById('td-edit').addEventListener('click', () => tripForm(t.id));

  document.querySelectorAll('[data-del-withdraw]').forEach((b) =>
    b.addEventListener('click', () => {
      t.withdrawals = t.withdrawals.filter((w) => w.id !== b.dataset.delWithdraw);
      save(); tripDetail(t.id); toast('Abhebung gelöscht');
    })
  );
  document.querySelectorAll('[data-del-expense]').forEach((b) =>
    b.addEventListener('click', () => {
      t.expenses = t.expenses.filter((e) => e.id !== b.dataset.delExpense);
      save(); tripDetail(t.id); toast('Ausgabe gelöscht');
    })
  );
}

function withdrawForm(tripId) {
  const t = state.trips.find((x) => x.id === tripId);
  openModal(`
    <h2>Abhebung erfassen</h2>
    <div class="sub" style="margin-bottom:12px;">Geld von der Bank abgehoben für „${esc(t.title)}“. Nur zur Info: ändert weder „Noch zu überweisen“ noch den Bankstand.</div>
    <div class="field">
      <label>Betrag (€)</label>
      <input type="number" id="wf-amount" inputmode="decimal" step="0.01" min="0" placeholder="z. B. 200.00">
    </div>
    <div class="field">
      <label>Notiz (optional)</label>
      <input type="text" id="wf-note" placeholder="z. B. Automat Sparkasse">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="wf-cancel">Abbrechen</button>
      <button class="btn" id="wf-save">Speichern</button>
    </div>
  `);
  document.getElementById('wf-cancel').addEventListener('click', closeModal);
  document.getElementById('wf-save').addEventListener('click', () => {
    const amount = parseEuro(document.getElementById('wf-amount').value);
    const note = document.getElementById('wf-note').value.trim();
    if (isNaN(amount) || amount <= 0) { toast('Betrag angeben'); return; }
    t.withdrawals.push({ id: uid(), amount, note });
    save(); closeModal(); tripDetail(t.id); toast('Abhebung erfasst');
  });
}

/* Direkte Überweisung vom Konto für Ausflug-Kosten (z. B. Verkehr, Hotel).
   Mit Haken „überwiesen" zählt sie als abgeflossen (mindert „Noch zu
   überweisen") und taucht in der Überweisungs-Historie auf. */
function tripTransferForm(tripId) {
  const t = state.trips.find((x) => x.id === tripId);
  if (!t) return;
  openModal(`
    <h2>Überweisung erfassen</h2>
    <div class="sub" style="margin-bottom:12px;">Kosten für „${esc(t.title)}“, die vom Konto überwiesen werden (z. B. Bus, Hotel). Ohne Haken gilt sie als geplant. Der Kreis der Stammtisch-Kasse („Noch zu überweisen“) bleibt davon unberührt.</div>
    <div class="field">
      <label>Wofür?</label>
      <input type="text" id="ttf-label" placeholder="z. B. Hotel, Bahnkarten">
    </div>
    <div class="field">
      <label>Betrag (€)</label>
      <input type="number" id="ttf-amount" inputmode="decimal" step="0.01" min="0" placeholder="z. B. 180.00">
    </div>
    <div class="field">
      <label>Datum</label>
      <input type="date" id="ttf-date" value="${todayISO()}">
    </div>
    <div class="check-row">
      <span>Bereits überwiesen</span>
      <input type="checkbox" id="ttf-booked">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="ttf-cancel">Abbrechen</button>
      <button class="btn" id="ttf-save">Speichern</button>
    </div>
  `);
  document.getElementById('ttf-cancel').addEventListener('click', closeModal);
  document.getElementById('ttf-save').addEventListener('click', () => {
    const label = document.getElementById('ttf-label').value.trim();
    const amount = parseEuro(document.getElementById('ttf-amount').value);
    const date = document.getElementById('ttf-date').value;
    const booked = document.getElementById('ttf-booked').checked;
    if (!label || isNaN(amount) || amount <= 0 || !date) {
      toast('Zweck, Betrag und Datum angeben');
      return;
    }
    t.bankTransfers.push({ id: uid(), label, amount, date, booked });
    save(); closeModal(); tripDetail(tripId);
    toast(booked ? 'Überweisung gebucht' : 'Als geplant erfasst');
  });
}

function expenseForm(tripId) {
  const t = state.trips.find((x) => x.id === tripId);
  const activeMembers = state.members.filter((m) => m.active !== false);
  openModal(`
    <h2>Ausgabe erfassen</h2>
    <div class="field">
      <label>Wofür?</label>
      <input type="text" id="ef-label" placeholder="z. B. Grillfleisch, Parkplatz">
    </div>
    <div class="field">
      <label>Betrag (€)</label>
      <input type="number" id="ef-amount" inputmode="decimal" step="0.01" min="0" placeholder="z. B. 45.90">
    </div>
    <div class="field">
      <label>Wer hat gezahlt?</label>
      <select id="ef-paidby">
        <option value="">Aus der Kasse (Bargeld)</option>
        ${activeMembers.map((m) => `<option value="${m.id}">${esc(m.name)} (vorgestreckt)</option>`).join('')}
      </select>
      <div class="sub" style="margin-top:4px;">Vorgestrecktes zählt für die Person wie eine Einzahlung.</div>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="ef-cancel">Abbrechen</button>
      <button class="btn" id="ef-save">Speichern</button>
    </div>
  `);
  document.getElementById('ef-cancel').addEventListener('click', closeModal);
  document.getElementById('ef-save').addEventListener('click', () => {
    const label = document.getElementById('ef-label').value.trim();
    const amount = parseEuro(document.getElementById('ef-amount').value);
    const paidBy = document.getElementById('ef-paidby').value || null;
    if (!label || isNaN(amount) || amount <= 0) { toast('Zweck und Betrag angeben'); return; }
    t.expenses.push({ id: uid(), label, amount, paidBy });
    save(); closeModal(); tripDetail(t.id); toast('Ausgabe erfasst');
  });
}

function distributeForm(tripId) {
  const t = state.trips.find((x) => x.id === tripId);
  const n = tripNumbers(t);
  const fehlbetrag = -n.rest;
  const activeMembers = state.members.filter((m) => m.active !== false);
  if (!activeMembers.length) { toast('Keine aktiven Mitglieder'); return; }

  openModal(`
    <h2>Fehlbetrag verteilen</h2>
    <div class="sub" style="margin-bottom:12px;">${fmt(fehlbetrag)} wird auf die gewählten Mitglieder verteilt. Sie zahlen ihren Anteil, wenn sie das nächste Mal Geld einzahlen.</div>
    <div class="card" style="margin-bottom:12px;">
      ${activeMembers.map((m) => `
        <div class="check-row">
          <span>${esc(m.name)}</span>
          <input type="checkbox" class="dist-check" value="${m.id}" checked>
        </div>`).join('')}
    </div>
    <div class="sub" id="dist-preview" style="margin-bottom:12px;"></div>
    <div class="btn-row">
      <button class="btn secondary" id="df-cancel">Abbrechen</button>
      <button class="btn" id="df-save">Verteilen</button>
    </div>
  `);

  const updatePreview = () => {
    const ids = [...document.querySelectorAll('.dist-check:checked')].map((c) => c.value);
    const el = document.getElementById('dist-preview');
    if (!ids.length) { el.textContent = 'Kein Mitglied gewählt.'; return; }
    const per = Math.round((fehlbetrag / ids.length) * 100) / 100;
    el.textContent = `${fmt(fehlbetrag)} / ${ids.length} = ${fmt(per)} je Person`;
  };
  document.querySelectorAll('.dist-check').forEach((c) => c.addEventListener('change', updatePreview));
  updatePreview();

  document.getElementById('df-cancel').addEventListener('click', closeModal);
  document.getElementById('df-save').addEventListener('click', () => {
    const ids = [...document.querySelectorAll('.dist-check:checked')].map((c) => c.value);
    if (!ids.length) { toast('Mindestens ein Mitglied wählen'); return; }
    const per = Math.round((fehlbetrag / ids.length) * 100) / 100;
    const last = Math.round((fehlbetrag - per * (ids.length - 1)) * 100) / 100;
    ids.forEach((mid, i) => {
      state.dues.push({
        id: uid(), memberId: mid,
        amount: i === ids.length - 1 ? last : per,
        date: t.date, tripId: t.id,
        note: 'Ausflug ' + t.title + ': Fehlbetrag'
      });
    });
    t.distributed = { date: todayISO(), memberIds: ids, perPerson: per, total: fehlbetrag };
    save(); closeModal(); tripDetail(t.id); toast('Fehlbetrag verteilt');
  });
}

/* ================= View: Leute ================= */

function renderMembers() {
  const members = state.members;

  const list = members.length
    ? members.map((m) => {
        const bal = balanceOf(m.id);
        return `
        <div class="row">
          <div>
            <div class="name">${esc(m.name)} ${m.active === false ? '<span class="badge neutral">inaktiv</span>' : ''}</div>
            <div class="sub">Saldo ${fmt(bal)}${unexcusedAbsences(m.id) ? ' · ' + unexcusedAbsences(m.id) + '× gefehlt (unentsch.)' : ''}</div>
          </div>
          <div>
            <button class="btn small secondary" data-detail-member="${m.id}">Verlauf</button>
            <button class="btn small secondary" data-toggle-member="${m.id}">${m.active === false ? 'Aktivieren' : 'Deaktivieren'}</button>
            <button class="btn small danger" data-del-member="${m.id}">×</button>
          </div>
        </div>`;
      }).join('')
    : '<div class="empty">Noch keine Leute angelegt.</div>';

  app.innerHTML = `
    <div class="card">${list}</div>
    <button class="btn full" id="btn-new-member">+ Person hinzufügen</button>
  `;

  document.getElementById('btn-new-member').addEventListener('click', memberForm);
  app.querySelectorAll('[data-detail-member]').forEach((b) =>
    b.addEventListener('click', () => memberDetail(b.dataset.detailMember))
  );
  app.querySelectorAll('[data-del-member]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.delMember;
      const owed = owedByMember(id), paid = paidByMember(id);
      if (owed !== 0 || paid !== 0) {
        if (!confirm(`${memberName(id)} hat Treffen/Sonderumlagen (${fmt(owed)}) und Zahlungen (${fmt(paid)}). Auch alle zugehörigen Daten löschen?`)) return;
        state.meetings.forEach((mt) => { if (mt.attendance) delete mt.attendance[id]; });
        state.trips.forEach((t) => { (t.expenses || []).forEach((e) => { if (e.paidBy === id) e.paidBy = null; }); });
        state.dues = state.dues.filter((d) => d.memberId !== id);
        state.advances = state.advances.filter((a) => a.memberId !== id);
        state.payments = state.payments.filter((p) => p.memberId !== id);
      } else if (!confirm(`${memberName(id)} wirklich löschen?`)) return;
      state.members = state.members.filter((m) => m.id !== id);
      save(); render(); toast('Person gelöscht');
    })
  );
  app.querySelectorAll('[data-toggle-member]').forEach((b) =>
    b.addEventListener('click', () => {
      const m = state.members.find((m) => m.id === b.dataset.toggleMember);
      m.active = m.active === false;
      save(); render();
    })
  );
}

/* Verlauf einer Person: Anwesenheit + Zahlungen + Sonderumlagen */
function memberDetail(memberId) {
  const m = state.members.find((x) => x.id === memberId);
  if (!m) return;

  const anwesenheit = [...state.meetings]
    .filter((mt) => statusOf(mt, memberId))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((mt) => {
      const st = statusOf(mt, memberId);
      const betrag = st === 'absent' ? mt.amount + state.settings.penalty : mt.amount;
      return `
        <div class="row">
          <div>
            <div class="name">${esc(mt.title)}</div>
            <div class="sub">${fmtDate(mt.date)} · fällig ${fmt(betrag)}</div>
          </div>
          <span class="badge ${st === 'present' ? 'pos' : st === 'excused' ? 'neutral' : 'neg'}">${STATUS[st].label}</span>
        </div>`;
    }).join('');

  const zahlungen = [...state.payments]
    .filter((p) => p.memberId === memberId)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((p) => `
      <div class="row">
        <div>
          <div class="name">+${fmt(p.amount)}</div>
          <div class="sub">${fmtDate(p.date)}${p.note ? ' · ' + esc(p.note) : ''}</div>
        </div>
      </div>`).join('');

  const vorgestreckt = state.trips
    .flatMap((t) => (t.expenses || []).filter((e) => e.paidBy === memberId).map((e) => ({ ...e, tripTitle: t.title, tripDate: t.date })))
    .sort((a, b) => b.tripDate.localeCompare(a.tripDate))
    .map((e) => `
      <div class="row">
        <div>
          <div class="name">+${fmt(e.amount)} (Ausflug „${esc(e.tripTitle)}“)</div>
          <div class="sub">${fmtDate(e.tripDate)} · ${esc(e.label)}</div>
        </div>
      </div>`).join('');

  const auslagen = [...state.advances]
    .filter((a) => a.memberId === memberId)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((a) => `
      <div class="row">
        <div>
          <div class="name">+${fmt(a.amount)} (Auslage)</div>
          <div class="sub">${fmtDate(a.date)}${a.note ? ' · ' + esc(a.note) : ''}</div>
        </div>
        <button class="btn small danger" data-del-advance="${a.id}">×</button>
      </div>`).join('');

  const sonderumlagen = [...state.dues]
    .filter((d) => d.memberId === memberId)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((d) => `
      <div class="row">
        <div>
          <div class="name">${esc(d.note)}</div>
          <div class="sub">${fmtDate(d.date)} · fällig ${fmt(d.amount)}</div>
        </div>
        <button class="btn small danger" data-del-due="${d.id}">×</button>
      </div>`).join('');

  openModal(`
    <h2>${esc(m.name)}</h2>
    <div class="sub" style="margin-bottom:4px;">
      Saldo <strong class="${balanceOf(memberId) >= 0 ? 'txt-pos' : 'txt-neg'}">${fmt(balanceOf(memberId))}</strong>
      · gezahlt ${fmt(paidByMember(memberId))} · geschuldet ${fmt(owedByMember(memberId))}
    </div>
    <div class="row" style="border-bottom:1px solid var(--border);">
      <div class="sub">Start-Saldo (vor App-Start): ${m.initialBalance ? fmt(m.initialBalance) : 'keiner'}</div>
      <button class="btn small secondary" id="mdet-initial">Ändern</button>
    </div>
    <div class="section-title">Anwesenheit</div>
    <div class="card">${anwesenheit || '<div class="empty">Noch keine Treffen.</div>'}</div>
    <div class="section-title">Einzahlungen</div>
    <div class="card">${zahlungen || '<div class="empty">Noch keine Einzahlungen.</div>'}</div>
    ${vorgestreckt ? `<div class="section-title">Auf Ausflügen vorgestreckt</div><div class="card">${vorgestreckt}</div>` : ''}
    ${auslagen ? `<div class="section-title">Auslagen für den Stammtisch</div><div class="card">${auslagen}</div>` : ''}
    ${sonderumlagen ? `<div class="section-title">Sonderumlagen</div><div class="card">${sonderumlagen}</div>` : ''}
    <div class="btn-row"><button class="btn secondary full" id="mdet-close">Schließen</button></div>
  `);
  document.getElementById('mdet-close').addEventListener('click', closeModal);
  document.getElementById('mdet-initial').addEventListener('click', () => initialBalanceForm(memberId));
  document.querySelectorAll('[data-del-due]').forEach((b) =>
    b.addEventListener('click', () => {
      if (confirm('Diese Sonderumlage wirklich löschen?')) {
        state.dues = state.dues.filter((d) => d.id !== b.dataset.delDue);
        save(); memberDetail(memberId); toast('Sonderumlage gelöscht');
      }
    })
  );
  document.querySelectorAll('[data-del-advance]').forEach((b) =>
    b.addEventListener('click', () => {
      if (confirm('Diese Auslage wirklich löschen?')) {
        state.advances = state.advances.filter((a) => a.id !== b.dataset.delAdvance);
        save(); memberDetail(memberId); toast('Auslage gelöscht');
      }
    })
  );
}

function memberForm() {
  openModal(`
    <h2>Person hinzufügen</h2>
    <div class="field">
      <label>Name</label>
      <input type="text" id="mb-name" placeholder="z. B. Peter">
    </div>
    <div class="field">
      <label>Start-Saldo (€) – optional</label>
      <input type="number" id="mb-initial" inputmode="decimal" step="0.01" value="0" placeholder="0">
      <div class="sub" style="margin-top:4px;">Bestand vor App-Start: negativ = Person schuldet dem Stammtisch (z. B. -60), positiv = der Stammtisch schuldet ihr.</div>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="mb-cancel">Abbrechen</button>
      <button class="btn" id="mb-save">Speichern</button>
    </div>
  `);
  document.getElementById('mb-name').focus();
  document.getElementById('mb-cancel').addEventListener('click', closeModal);
  document.getElementById('mb-save').addEventListener('click', () => {
    const name = document.getElementById('mb-name').value.trim();
    if (!name) { toast('Name angeben'); return; }
    const initial = parseEuro(document.getElementById('mb-initial').value);
    if (isNaN(initial)) { toast('Start-Saldo angeben (oder 0)'); return; }
    state.members.push({ id: uid(), name, active: true, initialBalance: initial });
    save(); closeModal(); render(); toast('Person angelegt');
  });
}

/* Start-Saldo nachträglich ändern */
function initialBalanceForm(memberId) {
  const m = state.members.find((x) => x.id === memberId);
  if (!m) return;
  openModal(`
    <h2>Start-Saldo: ${esc(m.name)}</h2>
    <div class="field">
      <label>Start-Saldo (€)</label>
      <input type="number" id="ib-amount" inputmode="decimal" step="0.01" value="${m.initialBalance || 0}">
      <div class="sub" style="margin-top:4px;">Negativ = schuldet dem Stammtisch, positiv = Stammtisch schuldet ihm. Wirkt zusätzlich zu Umlagen und Einzahlungen.</div>
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="ib-cancel">Abbrechen</button>
      <button class="btn" id="ib-save">Speichern</button>
    </div>
  `);
  document.getElementById('ib-cancel').addEventListener('click', closeModal);
  document.getElementById('ib-save').addEventListener('click', () => {
    const v = parseEuro(document.getElementById('ib-amount').value);
    if (isNaN(v)) { toast('Betrag angeben (oder 0)'); return; }
    m.initialBalance = v;
    save(); closeModal(); memberDetail(memberId); toast('Start-Saldo geändert');
  });
}

/* ================= View: Zahlungen ================= */

function renderPayments() {
  const payments = [...state.payments].sort((a, b) => b.date.localeCompare(a.date));
  const advances = [...state.advances].sort((a, b) => b.date.localeCompare(a.date));

  const list = payments.length
    ? payments.map((p) => `
      <div class="row">
        <div>
          <div class="name">${esc(memberName(p.memberId))}</div>
          <div class="sub">${fmtDate(p.date)}${p.note ? ' · ' + esc(p.note) : ''}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="badge pos">+${fmt(p.amount)}</span>
          <button class="btn small danger" data-del-payment="${p.id}">×</button>
        </div>
      </div>`).join('')
    : '<div class="empty">Noch keine Einzahlungen erfasst.</div>';

  const advanceList = advances.length
    ? advances.map((a) => `
      <div class="row">
        <div>
          <div class="name">${esc(memberName(a.memberId))}</div>
          <div class="sub">${fmtDate(a.date)}${a.note ? ' · ' + esc(a.note) : ''}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="badge neutral">Auslage ${fmt(a.amount)}</span>
          <button class="btn small danger" data-del-advance="${a.id}">×</button>
        </div>
      </div>`).join('')
    : '<div class="empty">Noch keine Auslagen erfasst.</div>';

  app.innerHTML = `
    <div class="section-title">Einzahlungen (Kasse füllen)</div>
    <div class="card">${list}</div>
    <div class="section-title">Auslagen (jemand hat für den Stammtisch gezahlt)</div>
    <div class="card">${advanceList}</div>
    <div class="btn-row">
      <button class="btn" id="btn-new-payment">+ Einzahlung</button>
      <button class="btn secondary" id="btn-new-advance">+ Auslage</button>
    </div>
  `;

  document.getElementById('btn-new-payment').addEventListener('click', paymentForm);
  document.getElementById('btn-new-advance').addEventListener('click', advanceForm);
  app.querySelectorAll('[data-del-payment]').forEach((b) =>
    b.addEventListener('click', () => {
      if (confirm('Diese Einzahlung wirklich löschen?')) {
        state.payments = state.payments.filter((p) => p.id !== b.dataset.delPayment);
        save(); render(); toast('Einzahlung gelöscht');
      }
    })
  );
  app.querySelectorAll('[data-del-advance]').forEach((b) =>
    b.addEventListener('click', () => {
      if (confirm('Diese Auslage wirklich löschen?')) {
        state.advances = state.advances.filter((a) => a.id !== b.dataset.delAdvance);
        save(); render(); toast('Auslage gelöscht');
      }
    })
  );
}

/* Auslage: Mitglied hat für den Stammtisch gezahlt (z. B. Weihnachtsfeier).
   Zählt wie eine Einzahlung -> Stammtisch geht bei der Person ins Minus. */
function advanceForm() {
  const activeMembers = state.members.filter((m) => m.active !== false);
  if (!activeMembers.length) {
    toast('Erst Leute unter „Leute“ anlegen');
    return;
  }
  openModal(`
    <h2>Auslage erfassen</h2>
    <div class="sub" style="margin-bottom:12px;">Wer hat für den Stammtisch gezahlt? Der Betrag wird seinem Guthaben gutgeschrieben und pro fehlendem Monat um die Umlage reduziert.</div>
    <div class="field">
      <label>Wer hat gezahlt?</label>
      <select id="af-member">${activeMembers.map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
    </div>
    <div class="field">
      <label>Wofür?</label>
      <input type="text" id="af-note" placeholder="z. B. Weihnachtsfeier, Getränke">
    </div>
    <div class="field">
      <label>Betrag (€)</label>
      <input type="number" id="af-amount" inputmode="decimal" step="0.01" min="0" placeholder="z. B. 250.00">
    </div>
    <div class="field">
      <label>Datum</label>
      <input type="date" id="af-date" value="${todayISO()}">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="af-cancel">Abbrechen</button>
      <button class="btn" id="af-save">Speichern</button>
    </div>
  `);
  document.getElementById('af-cancel').addEventListener('click', closeModal);
  document.getElementById('af-save').addEventListener('click', () => {
    const memberId = document.getElementById('af-member').value;
    const note = document.getElementById('af-note').value.trim();
    const amount = parseEuro(document.getElementById('af-amount').value);
    const date = document.getElementById('af-date').value;
    if (!memberId || isNaN(amount) || amount <= 0 || !date) {
      toast('Person, Betrag und Datum angeben');
      return;
    }
    state.advances.push({ id: uid(), memberId, amount, date, note });
    save(); closeModal(); render(); toast('Auslage erfasst');
  });
}

function paymentForm() {
  const activeMembers = state.members.filter((m) => m.active !== false);
  if (!activeMembers.length) {
    toast('Erst Leute unter „Leute“ anlegen');
    return;
  }
  openModal(`
    <h2>Einzahlung erfassen</h2>
    <div class="field">
      <label>Wer zahlt ein?</label>
      <select id="pf-member">${activeMembers.map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
    </div>
    <div class="field">
      <label>Betrag (€)</label>
      <input type="number" id="pf-amount" inputmode="decimal" step="0.01" min="0" placeholder="z. B. 30.00">
    </div>
    <div class="field">
      <label>Datum</label>
      <input type="date" id="pf-date" value="${todayISO()}">
    </div>
    <div class="field">
      <label>Notiz (optional)</label>
      <input type="text" id="pf-note" placeholder="z. B. bar, Überweisung">
    </div>
    <div class="btn-row">
      <button class="btn secondary" id="pf-cancel">Abbrechen</button>
      <button class="btn" id="pf-save">Speichern</button>
    </div>
  `);
  document.getElementById('pf-cancel').addEventListener('click', closeModal);
  document.getElementById('pf-save').addEventListener('click', () => {
    const memberId = document.getElementById('pf-member').value;
    const amount = parseEuro(document.getElementById('pf-amount').value);
    const date = document.getElementById('pf-date').value;
    const note = document.getElementById('pf-note').value.trim();
    if (!memberId || isNaN(amount) || amount <= 0 || !date) {
      toast('Person, Betrag und Datum angeben');
      return;
    }
    state.payments.push({ id: uid(), memberId, amount, date, note });
    save(); closeModal(); render(); toast('Einzahlung erfasst');
  });
}

/* Backup als Datei herunterladen: Dateiname enthält das Tagesdatum,
   gleicher Tag = gleicher Name, neuer Monat = neue Datei */
function exportBackup() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'stt_app_backup_' + todayISO() + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
  state.settings.lastBackup = todayISO();
  save();
  updateBackupStatus();
}

/* Backup-Status: letzte Sicherung + Warnung, wenn zu alt */
function updateBackupStatus() {
  const el = document.getElementById('backup-status');
  if (!el) return;
  const last = state.settings.lastBackup;
  let text = 'Daten liegen in der Datenbank dieses Browsers. ';
  if (last) {
    const days = Math.floor((new Date(todayISO()) - new Date(last)) / 86400000);
    if (days === 0) text += 'Letzte Sicherung: heute. ';
    else if (days === 1) text += 'Letzte Sicherung: gestern. ';
    else text += 'Letzte Sicherung: vor ' + days + ' Tagen. ';
    if (days >= 30) text = '⚠ Letzte Sicherung ist ' + days + ' Tage her — jetzt exportieren! ';
  } else {
    text = '⚠ Noch nie exportiert — bitte jetzt ein Backup machen. ';
  }
  el.textContent = text;
}

/* ================= View: Einstellungen ================= */

function renderSettings() {
  app.innerHTML = `
    <div class="card">
      <div class="name" style="font-weight:600; margin-bottom:4px;">Beträge</div>
      <div class="field" style="margin-top:8px;">
        <label>Umlage pro Treffen (€)</label>
        <input type="number" id="set-dues" inputmode="decimal" step="0.01" min="0" value="${state.settings.dues}">
      </div>
      <div class="field">
        <label>Strafe je unentschuldigtem Fehlen (€)</label>
        <input type="number" id="set-penalty" inputmode="decimal" step="0.01" min="0" value="${state.settings.penalty}">
      </div>
      <button class="btn full" id="set-save">Beträge speichern</button>
      <div class="sub" style="margin-top:8px;">Gilt für neue Treffen. Bereits angelegte Treffen behalten ihre eingetragene Umlage; die Strafe wirkt auf alle unentschuldigten Fehltermine.</div>
    </div>
    <div class="card">
      <div class="name" style="font-weight:600; margin-bottom:4px;">Backup</div>
      <div class="sub" id="backup-status" style="margin-bottom:12px;">Daten liegen in der Datenbank dieses Browsers. Exportiere sie regelmäßig als Datei (z. B. in eine Chat-Gruppe schicken).</div>
      <div class="btn-row">
        <button class="btn secondary" id="btn-export">Exportieren</button>
        <button class="btn secondary" id="btn-import">Importieren</button>
      </div>
    </div>
    <div class="card">
      <div class="name" style="font-weight:600; margin-bottom:4px;">Alles zurücksetzen</div>
      <div class="sub" style="margin-bottom:12px;">Löscht alle Personen, Treffen, Ausflüge und Zahlungen auf diesem Gerät.</div>
      <button class="btn danger full" id="btn-reset">Zurücksetzen</button>
    </div>
    <div class="card">
      <div class="sub">Stammtisch-Kasse · Version 1.7<br>Stand: ${BUILD_STAMP}</div>
    </div>
    <input type="file" id="import-file" accept="application/json" style="display:none">
  `;

  document.getElementById('set-save').addEventListener('click', () => {
    const dues = parseEuro(document.getElementById('set-dues').value);
    const penalty = parseEuro(document.getElementById('set-penalty').value);
    if (isNaN(dues) || dues < 0 || isNaN(penalty) || penalty < 0) {
      toast('Bitte gültige Beträge eingeben');
      return;
    }
    state.settings.dues = dues;
    state.settings.penalty = penalty;
    save(); render(); toast('Beträge gespeichert');
  });

  document.getElementById('btn-export').addEventListener('click', () => {
    exportBackup();
    toast('Backup exportiert');
  });

  updateBackupStatus();

  document.getElementById('btn-import').addEventListener('click', () => {
    document.getElementById('import-file').click();
  });

  document.getElementById('import-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!Array.isArray(data.members) || !Array.isArray(data.meetings) || !Array.isArray(data.payments)) {
          throw new Error('Falsches Format');
        }
        if (!confirm('Vorhandene Daten mit der Datei überschreiben?')) return;
        state = data;
        normalizeState();
        save(); render(); toast('Daten importiert');
      } catch (err) {
        toast('Import fehlgeschlagen: keine gültige Backup-Datei');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  });

  document.getElementById('btn-reset').addEventListener('click', () => {
    if (confirm('Wirklich ALLE Daten löschen? Das kann nicht rückgängig gemacht werden.')) {
      state = { members: [], meetings: [], payments: [], trips: [], transfers: [], dues: [], settings: state.settings };
      save(); render(); toast('Alles gelöscht');
    }
  });
}

/* ================= Start & Service Worker ================= */

loadAsync().then(() => {
  navigate('dashboard');
  // Persistenten Speicher anfragen: Browser darf die Daten dann nicht
  // unter Speicherdruck automatisch löschen
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist();
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) =>
      console.error('Service Worker nicht registriert:', e)
    );
  }
});
