/* ===== DAILY CLEANUP: CLICK TIMER → SHOW OLD DETAILS → DOWNLOAD REPORT → DELETE ALL OLD ORDERS & PACKS ===== */
import { db } from './firebase.js';
import * as FS from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const CLEANUP_SKIP_KEY = 'ym_cleanup_skipped_date';
const BATCH_SIZE = 400;

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');

function field(data, ...names) {
  if (!data) return undefined;
  const keys = Object.keys(data);
  for (const n of names) {
    const t = norm(n);
    const k = keys.find((x) => norm(x) === t);
    if (k !== undefined && data[k] !== null && data[k] !== undefined && data[k] !== '') {
      return data[k];
    }
  }
  return undefined;
}

function toDate(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') {
    try { const d = v.toDate(); return isNaN(d) ? null : d; } catch { return null; }
  }
  if (v instanceof Date) return isNaN(v) ? null : v;
  if (typeof v === 'object' && typeof v.seconds === 'number') {
    return new Date(v.seconds * 1000 + (v.nanoseconds || 0) / 1e6);
  }
  const s = String(v).trim();
  if (!s) return null;

  let cleaned = s.replace(/ at /i, ' ');
  let d = new Date(cleaned);
  if (!isNaN(d)) return d;

  cleaned = s.replace(/\s*UTC[+-]\d{1,2}:\d{2}$/i, '');
  d = new Date(cleaned);
  if (!isNaN(d)) return d;

  const m = s.match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})(?:\s+at\s+|\s+)(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)/i);
  if (m) {
    const months = { january:0,february:1,march:2,april:3,may:4,june:5,july:6,august:7,september:8,october:9,november:10,december:11 };
    const mo = months[m[1].toLowerCase()];
    let hr = parseInt(m[4], 10);
    const isPM = /pm/i.test(m[7]);
    if (isPM && hr < 12) hr += 12;
    if (!isPM && hr === 12) hr = 0;
    d = new Date(parseInt(m[3], 10), mo, parseInt(m[2], 10), hr, parseInt(m[5], 10), parseInt(m[6], 10));
    if (!isNaN(d)) return d;
  }
  return null;
}

function dateKey(d) {
  if (!d) return '';
  const x = toDate(d);
  if (!x) return '';
  return (
    x.getFullYear() + '-' +
    String(x.getMonth() + 1).padStart(2, '0') + '-' +
    String(x.getDate()).padStart(2, '0')
  );
}

function todayKey() {
  return dateKey(new Date());
}

function refId(v) {
  if (!v) return '';
  if (typeof v === 'object' && v.id) return String(v.id);
  return String(v).split('/').filter(Boolean).pop() || '';
}

function toNum(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === '' || s === 'none') return 0;
  const n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : 0;
}

const money = (n) =>
  'Rs. ' + toNum(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const fmtDT = (d) => {
  const x = toDate(d);
  return x
    ? x.toLocaleString('en-GB', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: true,
      })
    : '—';
};

/* ---------- Fetch old records (Not from today) ---------- */
async function fetchOldRecords() {
  const tKey = todayKey();

  const [staffSnap, itemSnap, orderSnap, packSnap] = await Promise.all([
    FS.getDocs(FS.collection(db, 'Staff')),
    FS.getDocs(FS.collection(db, 'Item')),
    FS.getDocs(FS.collection(db, 'Order')),
    FS.getDocs(FS.collection(db, 'Pack')),
  ]);

  const staffMap = new Map();
  staffSnap.forEach((d) => {
    const x = d.data() || {};
    const name = String(field(x, 'Name', 'Staff name', 'Staff Name') || '').trim();
    staffMap.set(d.id, name || d.id);
  });

  const itemMap = new Map();
  itemSnap.forEach((d) => {
    const x = d.data() || {};
    itemMap.set(d.id, {
      name: String(field(x, 'Item name', 'Name', 'Item') || '').trim(),
      price: toNum(field(x, 'item price', 'Price', 'Unit price', 'Item price')),
    });
  });

  const oldOrderDocs = [];
  const oldOrderIds = new Set();

  orderSnap.forEach((d) => {
    const x = d.data() || {};
    const dt = toDate(field(x, 'Date and time'));
    const oKey = dateKey(dt);
    if (!dt || oKey !== tKey) {
      oldOrderDocs.push(d);
      oldOrderIds.add(d.id);
    }
  });

  const oldPackDocs = [];
  packSnap.forEach((d) => {
    const data = d.data() || {};
    const oid = refId(field(data, 'Order No'));
    const packDate = toDate(field(data, 'Date and time', 'Date', 'Time'));
    const pKey = dateKey(packDate);
    const belongsToOldOrder = oid && oldOrderIds.has(oid);
    const packIsNotToday = packDate && pKey !== tKey;
    if (belongsToOldOrder || packIsNotToday) {
      oldPackDocs.push(d);
    }
  });

  const packsByOrder = new Map();
  oldPackDocs.forEach((d) => {
    const data = d.data() || {};
    const oid = refId(field(data, 'Order No'));
    if (!packsByOrder.has(oid)) packsByOrder.set(oid, []);
    packsByOrder.get(oid).push({ id: d.id, data });
  });

  const orders = oldOrderDocs.map((d) => {
    const x = d.data() || {};
    const rawStatus = String(field(x, 'Status') || '').trim();
    const statusKey = rawStatus.toLowerCase();
    const known = ['pending', 'processing', 'completed'].includes(statusKey);
    const staffId = refId(field(x, 'Staff no'));
    const staffName = staffMap.get(staffId) || staffId || 'N/A';
    const total = toNum(field(x, 'Total order cost'));
    const paid = toNum(field(x, 'Paid amount user', 'Paid amount'));
    const bal = toNum(field(x, 'Balance given'));
    const discount = toNum(field(x, 'discount'));
    const afterDisc = toNum(field(x, 'after discount price'));

    const packs = packsByOrder.get(d.id) || [];
    const lines = packs.map((p, i) => {
      const qty = toNum(field(p.data, 'Quantity'));
      const itemId = refId(field(p.data, 'Item No'));
      const info = itemMap.get(itemId);
      const packTotal = toNum(field(p.data, 'Total pack item price'));
      const unit = qty > 0 && packTotal > 0 ? packTotal / qty : (info && info.price > 0 ? info.price : 0);
      const name = (info && info.name) || `Item ${itemId || i + 1}`;
      return { name, qty, unit, amount: unit * qty };
    }).filter((l) => l.qty > 0);

    return {
      id: d.id, ref: d.ref, no: 'ON-' + d.id,
      customer: String(field(x, 'Customer Name') || '').trim() || 'Not mentioned',
      at: toDate(field(x, 'Date and time')),
      status: known ? statusKey : 'unknown',
      label: known ? statusKey.charAt(0).toUpperCase() + statusKey.slice(1) : rawStatus || 'Unknown',
      total, paid, balanceGiven: bal, discount,
      afterDiscount: afterDisc,
      finalTotal: afterDisc > 0 ? afterDisc : total,
      paymentMethod: String(field(x, 'payment method') || '').trim() || 'N/A',
      staff: staffName, lines,
    };
  }).sort((a, b) => (a.at ? a.at.getTime() : 0) - (b.at ? b.at.getTime() : 0));

  return { orders, packDocs: oldPackDocs, orderDocs: oldOrderDocs };
}

/* ---------- Reports ---------- */
function buildReportRows(orders) {
  const rows = [];
  orders.forEach((o) => {
    if (o.lines.length) {
      o.lines.forEach((l) => rows.push({
        orderNo: o.no, date: fmtDT(o.at), customer: o.customer, status: o.label,
        staff: o.staff, payment: o.paymentMethod, item: l.name, qty: l.qty,
        unitPrice: l.unit, lineTotal: l.amount, discount: o.discount,
        balanceGiven: o.balanceGiven, finalTotal: o.finalTotal,
      }));
    } else {
      rows.push({
        orderNo: o.no, date: fmtDT(o.at), customer: o.customer, status: o.label,
        staff: o.staff, payment: o.paymentMethod, item: '(No pack items)', qty: 0,
        unitPrice: 0, lineTotal: o.finalTotal, discount: o.discount,
        balanceGiven: o.balanceGiven, finalTotal: o.finalTotal,
      });
    }
  });
  return rows;
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
}

function exportOldOrdersExcel(orders) {
  if (!orders.length) return;
  const rows = buildReportRows(orders);
  const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8"></head><body>
    <table border="1"><thead><tr>
      <th>Order No</th><th>Date &amp; Time</th><th>Customer</th><th>Status</th><th>Staff</th>
      <th>Payment</th><th>Item</th><th>Qty</th><th>Unit Price</th><th>Line Total</th>
      <th>Order Discount</th><th>Balance Given</th><th>Final Total</th>
    </tr></thead><tbody>${rows.map((r) => `<tr>
      <td>${esc(r.orderNo)}</td><td>${esc(r.date)}</td><td>${esc(r.customer)}</td>
      <td>${esc(r.status)}</td><td>${esc(r.staff)}</td><td>${esc(r.payment)}</td>
      <td>${esc(r.item)}</td><td>${r.qty}</td><td>${r.unitPrice.toFixed(2)}</td>
      <td>${r.lineTotal.toFixed(2)}</td><td>${r.discount.toFixed(2)}</td><td>${r.balanceGiven.toFixed(2)}</td>
      <td>${r.finalTotal.toFixed(2)}</td></tr>`).join('')}</tbody></table>
  </body></html>`;
  const blob = new Blob([html], { type: 'application/vnd.ms-excel;charset=utf-8' });
  triggerDownload(blob, `old-orders-${todayKey()}.xls`);
}

function exportOldOrdersPDF(orders) {
  if (!orders.length) return;

  const sections = orders.map((o) => `
      <div class="order-block">
        <h2>${esc(o.no)} — ${esc(o.customer)}</h2>
        <div class="meta">
          Date: ${fmtDT(o.at)} | Status: ${esc(o.label)} | Staff: ${esc(o.staff)} | Payment: ${esc(o.paymentMethod)} | Balance Given: ${(o.balanceGiven || 0).toFixed(2)}
        </div>
        <table><thead><tr><th>Item</th><th class="r">Qty</th><th class="r">Unit Price</th><th class="r">Line Total</th></tr></thead>
          <tbody>${o.lines.length ? o.lines.map((l) => `<tr>
            <td>${esc(l.name)}</td><td class="r">${l.qty}</td>
            <td class="r">${l.unit.toFixed(2)}</td><td class="r">${l.amount.toFixed(2)}</td>
          </tr>`).join('') : '<tr><td colspan="4">No pack items recorded</td></tr>'}</tbody>
        </table>
        <div class="totals"><span>Discount: ${(o.discount || 0).toFixed(2)}</span>
          <span><b>Final Total: Rs. ${o.finalTotal.toFixed(2)}</b></span></div>
      </div>`).join('<hr class="sep">');

  const html = `<!DOCTYPE html><html><head><title>Old Orders Report</title>
    <style>
      body { font-family: Arial, sans-serif; padding: 20px; color: #0f172a; font-size: 12px; }
      h1 { font-size: 18px; margin-bottom: 4px; }
      .order-block { margin-bottom: 14px; page-break-inside: avoid; }
      .order-block h2 { font-size: 14px; margin: 0 0 4px 0; }
      .meta { color: #475569; font-size: 11px; margin-bottom: 6px; }
      table { width: 100%; border-collapse: collapse; margin-bottom: 6px; }
      th, td { border: 1px solid #cbd5e1; padding: 5px 6px; text-align: left; }
      th { background: #f1f5f9; } td.r, th.r { text-align: right; }
      .totals { display: flex; justify-content: space-between; font-size: 12px; }
      .sep { border: none; border-top: 2px dashed #94a3b8; margin: 16px 0; }
    </style></head><body>
    <h1>Y.M Polythene – Old Orders Report (Before ${todayKey()})</h1>
    <p>Generated: ${new Date().toLocaleString('en-GB')} · Total orders: ${orders.length}</p>
    ${sections}
  </body></html>`;

  let iframe = document.getElementById('cleanupPrintIframe');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = 'cleanupPrintIframe';
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(iframe);
  }
  const doc = iframe.contentWindow.document;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    try { iframe.contentWindow.focus(); iframe.contentWindow.print(); } catch (e) {}
  }, 300);
}

/* ---------- Modal + Old Details List + Deletion ---------- */
function ensureCleanupModal() {
  if ($('#dlgCleanupConfirm')) return;
  const dlg = document.createElement('dialog');
  dlg.id = 'dlgCleanupConfirm';
  dlg.style.width = 'min(94vw, 580px)';
  dlg.innerHTML = `
    <div class="dlg" style="max-height:85vh; overflow:auto;">
      <h2>⚠️ Old Data Cleanup Request</h2>
      <p class="muted" style="margin-top:0">
        The system found <b>old orders/packs from previous days</b>. Please review, download a report if needed,
        and <b>delete them</b> so the database resets for today.
      </p>

      <div id="cleanupSummary" class="pay-sum" style="margin-bottom:12px;">
        <div><span>Old Orders</span><b id="cuOrderCount">0</b></div>
        <div><span>Old Packs</span><b id="cuPackCount">0</b></div>
        <div><span>Total Old Sales</span><b id="cuTotalSales">Rs. 0.00</b></div>
      </div>

      <div class="muted" style="font-weight:700; margin-bottom:6px;">Old Orders Details:</div>
      <div id="cuOldList" class="cleanup-old-list"></div>

      <div class="theft" role="alert" style="margin-bottom:14px;">
        <b>Please delete old records now.</b> This action cannot be undone after confirmation.
      </div>

      <div class="actions" style="flex-wrap:wrap; gap:8px;">
        <button type="button" class="btn sky" id="cuDownloadXls">Download Excel Report</button>
        <button type="button" class="btn sky" id="cuDownloadPdf">Print / Save PDF</button>
        <button type="button" class="btn" id="cuSkip">Keep for Today</button>
        <button type="button" class="btn danger" id="cuDeleteNow">Delete Old Orders Now</button>
      </div>
    </div>`;
  document.body.appendChild(dlg);
}

let pendingOrders = [];
let pendingPackDocs = [];
let pendingOrderDocs = [];

function showCleanupModal(orders, packDocs, orderDocs) {
  ensureCleanupModal();
  pendingOrders = orders;
  pendingPackDocs = packDocs;
  pendingOrderDocs = orderDocs;

  const totalSales = orders.reduce((s, o) => s + o.finalTotal, 0);
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('#cuOrderCount', orders.length);
  set('#cuPackCount', packDocs.length);
  set('#cuTotalSales', money(totalSales));

  const listEl = $('#cuOldList');
  if (listEl) {
    if (!orders.length) {
      listEl.innerHTML = '<div class="muted">No old orders found (only old packs may exist).</div>';
    } else {
      listEl.innerHTML = orders.map((o) => `
        <div class="cleanup-old-item">
          <div class="cleanup-old-top">
            <span>${esc(o.no)} — ${esc(o.customer)}</span>
            <span>${money(o.finalTotal)}</span>
          </div>
          <div class="cleanup-old-meta">
            ${esc(fmtDT(o.at))} · Status: <b>${esc(o.label)}</b> · Staff: ${esc(o.staff)} · Payment: ${esc(o.paymentMethod)}
          </div>
        </div>
      `).join('');
    }
  }

  $('#cuDownloadXls').onclick = () => exportOldOrdersExcel(orders);
  $('#cuDownloadPdf').onclick = () => exportOldOrdersPDF(orders);
  $('#cuSkip').onclick = () => {
    localStorage.setItem(CLEANUP_SKIP_KEY, todayKey());
    closeCleanupModal();
    updateResetTimerUI();
  };
  $('#cuDeleteNow').onclick = () => performDeletion();

  const dlg = $('#dlgCleanupConfirm');
  if (dlg && !dlg.open) dlg.showModal();
}

function closeCleanupModal() {
  const d = $('#dlgCleanupConfirm');
  if (d && d.open) d.close();
}

/* ---------- DELETE ALL OLD ORDERS & PACKS + REFRESH UI ---------- */
async function performDeletion() {
  closeCleanupModal();

  const refs = [
    ...pendingPackDocs.map((d) => d.ref),
    ...pendingOrderDocs.map((d) => d.ref),
  ];

  if (!refs.length) {
    showToast('No old records to delete.');
    return;
  }

  try {
    let deleted = 0;
    for (let i = 0; i < refs.length; i += BATCH_SIZE) {
      const chunk = refs.slice(i, i + BATCH_SIZE);
      const batch = FS.writeBatch(db);
      chunk.forEach((r) => batch.delete(r));
      await batch.commit();
      deleted += chunk.length;
    }

    pendingOrders = [];
    pendingPackDocs = [];
    pendingOrderDocs = [];
    lastOldData = { orders: [], packDocs: [], orderDocs: [] };

    localStorage.removeItem(CLEANUP_SKIP_KEY);

    showToast(`Resetting: deleted ${deleted} old record(s).`);
    updateResetTimerUI();

    // Tell sales.js to refresh the history/sales view immediately
    window.dispatchEvent(new CustomEvent('ym:cleanup-done', { detail: { deleted } }));
  } catch (err) {
    console.error('[Cleanup] Deletion failed:', err);
    showToast('Cleanup failed: ' + (err.message || err));
  }
}

function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3200);
}

/* ---------- RESET TIMER + CLICK TO OPEN POPUP ---------- */
let timerInterval = null;
let lastOldData = { orders: [], packDocs: [], orderDocs: [] };

function msUntilMidnight() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5, 0);
  return Math.max(0, next.getTime() - now.getTime());
}

function updateResetTimerUI() {
  const el = $('#systemResetTimer');
  const statusEl = $('#systemResetStatus');
  if (!el) return;

  const ms = msUntilMidnight();
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  el.textContent = `${String(hrs).padStart(2, '0')}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;

  if (statusEl) {
    const skipped = localStorage.getItem(CLEANUP_SKIP_KEY) === todayKey();
    if (lastOldData.orders.length || lastOldData.packDocs.length) {
      statusEl.textContent = `${lastOldData.orders.length} old order(s) waiting — click to view & delete`;
    } else if (skipped) {
      statusEl.textContent = 'Auto-reset paused for today — click to review old orders';
    } else {
      statusEl.textContent = 'System resets automatically at 12:00 AM — click to view old orders';
    }
  }
}

async function openOldDetailsFromBar() {
  try {
    const data = await fetchOldRecords();
    lastOldData = data;
    if (!data.orders.length && !data.packDocs.length) {
      showToast('No old orders from previous days. Database is clean.');
      updateResetTimerUI();
      return;
    }
    showCleanupModal(data.orders, data.packDocs, data.orderDocs);
  } catch (err) {
    console.error('[Cleanup] Could not load old details:', err);
    showToast('Could not load old details.');
  }
}

function bindResetBarClick() {
  const bar = $('#resetTimerBar');
  if (!bar || bar.dataset.bound) return;
  bar.dataset.bound = '1';

  bar.addEventListener('click', openOldDetailsFromBar);
  bar.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openOldDetailsFromBar();
    }
  });
}

export function startResetTimerUI() {
  bindResetBarClick();
  if (!$('#systemResetTimer')) return;
  updateResetTimerUI();
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = setInterval(updateResetTimerUI, 1000);
}

/* ---------- Public entry ---------- */
export async function runDailyCleanup() {
  const tKey = todayKey();
  try {
    const data = await fetchOldRecords();
    lastOldData = data;
    updateResetTimerUI();

    if (!data.orders.length && !data.packDocs.length) return;

    if (localStorage.getItem(CLEANUP_SKIP_KEY) === tKey) {
      console.log('[Cleanup] Skipped today, old records remain. User can click timer bar to delete.');
      return;
    }

    showCleanupModal(data.orders, data.packDocs, data.orderDocs);
  } catch (err) {
    console.error('[Cleanup] Failed to fetch old records:', err);
  }
}

export function scheduleMidnightCleanup() {
  const ms = msUntilMidnight();
  setTimeout(async () => {
    localStorage.removeItem(CLEANUP_SKIP_KEY);
    await runDailyCleanup();
    updateResetTimerUI();
    scheduleMidnightCleanup();
  }, ms);
}

/* ---------- Auto-start ---------- */
bindResetBarClick();
runDailyCleanup().then(() => {
  scheduleMidnightCleanup();
  startResetTimerUI();
});