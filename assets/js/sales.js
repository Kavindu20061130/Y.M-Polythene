/* ===== TOTAL SALES, TODAY'S REPORT, CASH DRAWER & REAL-TIME DATABASE MONITOR ===== */
import { db } from './firebase.js';
import * as FS from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const $ = (s) => document.querySelector(s);

const DB_LIMIT_BYTES = 1048576; // 1 MB

let allOrders = [];
let allOrdersRaw = [];
let allPacks = new Map();
let allItems = new Map();
let allStaff = new Map();
let salesReady = false;
let unsubs = [];
let started = false;

/* ---- Staff.Total Orders sync state ---- */
let staffSyncTimer = null;
let staffSyncInFlight = false;
let midnightTimer = null;

/* ---- Orders currently being deleted (prevents double clicks) ---- */
const deletingOrderIds = new Set();

/* ---- Global Print Lock ---- */
let printLock = false;

/* ---- Beautiful notice popup (replaces window.alert) ---- */
function showNotice(message, opts = {}) {
  const dlg = $('#dlgNotice');
  if (!dlg) { window.alert(message); return; } // graceful fallback

  const { title = 'Notice', type = 'info', icon } = opts; // type: info | warn | error
  const iconEl = $('#noticeIcon');
  const titleEl = $('#noticeTitle');
  const msgEl = $('#noticeMsg');
  const okBtn = $('#noticeOk');

  dlg.classList.remove('is-warn', 'is-error');
  if (type === 'warn') dlg.classList.add('is-warn');
  else if (type === 'error') dlg.classList.add('is-error');

  if (iconEl) iconEl.textContent = icon || (type === 'error' ? '⚠️' : type === 'warn' ? '⚠️' : 'ℹ️');
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;

  const close = () => {
    if (dlg.open) dlg.close();
  };
  if (okBtn) {
    okBtn.onclick = close;
    setTimeout(() => okBtn.focus(), 50);
  }
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) close(); // click outside to close
  }, { once: true });
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  }, { once: true });

  dlg.showModal();
}

function toNum(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s || s === 'none' || s === 'null' || s === 'undefined') return 0;
  const n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : 0;
}

const money = (n) => 'Rs. ' + toNum(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtQty = (n) => (Number.isInteger(n) ? n : +n.toFixed(2)).toLocaleString('en-LK');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const formatOrderNo = (id) => 'ON-' + String(id == null ? '' : id).replace(/\D/g, '').padStart(4, '0');

function toDate(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d) ? null : d;
}
const fmtDT = (d) => {
  const x = toDate(d);
  return x ? x.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';
};
const dayKey = (d) => {
  const x = toDate(d);
  if (!x) return '';
  return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
};

const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
function field(data, ...names) {
  if (!data) return undefined;
  const keys = Object.keys(data);
  for (const n of names) {
    const t = norm(n), k = keys.find((x) => norm(x) === t);
    if (k !== undefined && data[k] !== null && data[k] !== undefined && data[k] !== '') return data[k];
  }
  return undefined;
}
function refId(v) {
  if (!v) return '';
  if (typeof v === 'object' && v.id) return String(v.id);
  return String(v).split('/').filter(Boolean).pop() || '';
}
function normStaffId(v) {
  const raw = String(refId(v) || '').trim();
  return /^\d+$/.test(raw) ? raw.padStart(3, '0') : raw;
}

/* Normalize Order documents.
   Completed, Pending AND Processing are kept in the list (never auto-deleted).
   Only Completed orders count toward money totals. */
function mapOrder(d) {
  const x = d.data() || {};
  const raw = String(field(x, 'Status') == null ? '' : field(x, 'Status')).trim();
  const key = raw.toLowerCase();
  const isCompleted = key === 'completed' || key === 'complete';
  const isPending = key === 'pending';
  const isProcessing = key === 'processing';

  const valid = isCompleted || isPending || isProcessing;
  const status = isCompleted ? 'completed' : (isPending ? 'pending' : 'processing');

  const staffId = normStaffId(field(x, 'Staff no'));
  const staffName = allStaff.get(staffId)?.name || staffId || 'N/A';

  const total = toNum(field(x, 'Total order cost'));
  const paid = toNum(field(x, 'Paid amount user', 'Paid amount'));
  const bal = toNum(field(x, 'Balance given'));
  const discount = toNum(field(x, 'discount'));
  const afterDiscount = toNum(field(x, 'after discount price'));

  return {
    id: d.id,
    no: formatOrderNo(d.id),
    customer: String(field(x, 'Customer Name') == null ? '' : field(x, 'Customer Name')).trim(),
    at: toDate(field(x, 'Date and time')),
    status,
    label: isCompleted ? 'Completed' : (isPending ? 'Pending' : 'Processing'),
    valid,
    counted: isCompleted, // only completed orders count toward sales
    total,
    paid,
    balanceGiven: bal,
    discount,
    afterDiscount: afterDiscount > 0 ? afterDiscount : total,
    paymentMethod: String(field(x, 'payment method') || '').trim(),
    walkin: field(x, 'Order walkin') === true || String(field(x, 'Order walkin')).toLowerCase() === 'true',
    staff: staffName,
    staffId,
    packs: Array.isArray(x['Pack no']) ? x['Pack no'] : (field(x, 'Pack no') ? [field(x, 'Pack no')] : []),
  };
}

function countPacks() {
  let n = 0;
  allPacks.forEach((arr) => { n += arr.length; });
  return n;
}

/* ---------- Manual Delete (Processing ONLY) — no confirmation popup ---------- */
async function deleteOrderById(orderId) {
  if (!orderId || deletingOrderIds.has(orderId)) return;
  const o = allOrders.find((x) => x.id === orderId);
  if (!o) return;

  if (o.status !== 'processing') {
    showNotice('Only Processing orders can be deleted. Pending and Completed orders are protected.', {
      title: 'Protected Order',
      type: 'warn',
    });
    return;
  }

  deletingOrderIds.add(orderId);
  // Immediately re-render so button shows "Deleting…"
  if (salesReady) renderTodaySales(allOrders.filter((x) => x.valid));

  try {
    const packIds = new Set();

    (o.packs || []).forEach((pRef) => {
      const pid = refId(pRef);
      if (pid) packIds.add(pid);
    });

    (allPacks.get(String(o.id)) || []).forEach((p) => {
      if (p && p.id) packIds.add(p.id);
    });

    const packDeletes = Array.from(packIds).map((pid) =>
      FS.deleteDoc(FS.doc(db, 'Pack', pid)).catch((err) => console.warn('Pack delete failed:', pid, err))
    );
    await Promise.all(packDeletes);

    await FS.deleteDoc(FS.doc(db, 'Order', o.id));
    console.log(`🗑️ Manually deleted Processing order ${o.no} (${o.id})`);
  } catch (err) {
    console.error('Order delete failed:', err);
    showNotice('Could not delete order: ' + (err.message || err), {
      title: 'Delete Failed',
      type: 'error',
    });
  } finally {
    deletingOrderIds.delete(orderId);
    if (salesReady) renderTodaySales(allOrders.filter((x) => x.valid));
  }
}

/* ---------- Delete ALL Processing orders at once (no confirmation popup) ---------- */
async function deleteAllProcessingOrders() {
  const today = dayKey(new Date());
  const targets = allOrders.filter(
    (o) => o.status === 'processing' && o.at && dayKey(o.at) === today
  );

  if (!targets.length) {
    showNotice('There are no Processing orders to delete today.', {
      title: 'Nothing to Delete',
      type: 'info',
      icon: '📦',
    });
    return;
  }

  // Mark all as deleting so buttons show "Deleting…"
  targets.forEach((o) => deletingOrderIds.add(o.id));
  if (salesReady) renderTodaySales(allOrders.filter((x) => x.valid));

  try {
    const packIds = new Set();
    targets.forEach((o) => {
      (o.packs || []).forEach((pRef) => {
        const pid = refId(pRef);
        if (pid) packIds.add(pid);
      });
      (allPacks.get(String(o.id)) || []).forEach((p) => {
        if (p && p.id) packIds.add(p.id);
      });
    });

    const packDeletes = Array.from(packIds).map((pid) =>
      FS.deleteDoc(FS.doc(db, 'Pack', pid)).catch((err) => console.warn('Pack delete failed:', pid, err))
    );
    await Promise.all(packDeletes);

    const orderDeletes = targets.map((o) =>
      FS.deleteDoc(FS.doc(db, 'Order', o.id)).catch((err) => console.warn('Order delete failed:', o.id, err))
    );
    await Promise.all(orderDeletes);

    console.log(`🗑️ Deleted ${targets.length} Processing orders (and ${packIds.size} packs)`);
  } catch (err) {
    console.error('Bulk delete failed:', err);
    showNotice('Could not delete all processing orders: ' + (err.message || err), {
      title: 'Delete Failed',
      type: 'error',
    });
  } finally {
    targets.forEach((o) => deletingOrderIds.delete(o.id));
    if (salesReady) renderTodaySales(allOrders.filter((x) => x.valid));
  }
}

/* ---------- Staff "Total Orders" — Firestore write-back + midnight reset ---------- */
function computeTodayCountsByStaff() {
  const today = dayKey(new Date());
  const counts = new Map();
  allOrders.forEach((o) => {
    if (!o.counted) return; // Completed only
    if (!o.at || dayKey(o.at) !== today) return;
    const sid = String(o.staffId || '').trim();
    if (!sid) return;
    counts.set(sid, (counts.get(sid) || 0) + 1);
  });
  return counts;
}

async function syncStaffTotalOrdersToFirestore() {
  if (staffSyncInFlight) return;
  staffSyncInFlight = true;
  try {
    const counts = computeTodayCountsByStaff();
    const writes = [];

    allStaff.forEach((info, sid) => {
      const newCount = Math.max(0, Math.floor(counts.get(sid) || 0));
      const current = Number(info.totalOrders || 0);
      if (current === newCount) return;

      writes.push(
        FS.updateDoc(FS.doc(db, 'Staff', sid), { 'Total Orders': newCount })
          .then(() => {
            info.totalOrders = newCount;
            console.log(`✅ Staff/${sid} (${info.name}) Total Orders -> ${newCount}`);
          })
          .catch((err) => console.warn(`Staff/${sid} update failed:`, err))
      );
    });

    await Promise.all(writes);
  } finally {
    staffSyncInFlight = false;
  }
}

function scheduleStaffSync() {
  clearTimeout(staffSyncTimer);
  staffSyncTimer = setTimeout(syncStaffTotalOrdersToFirestore, 800);
}

function scheduleMidnightStaffReset() {
  clearTimeout(midnightTimer);
  const now = new Date();
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  const ms = next.getTime() - now.getTime();

  midnightTimer = setTimeout(async () => {
    try {
      const writes = [];
      allStaff.forEach((info, sid) => {
        if (Number(info.totalOrders || 0) !== 0) {
          info.totalOrders = 0;
          writes.push(
            FS.updateDoc(FS.doc(db, 'Staff', sid), { 'Total Orders': 0 })
              .catch((err) => console.warn('Midnight staff reset failed for', sid, err))
          );
        }
      });
      await Promise.all(writes);
      rebuildOrdersList();
    } finally {
      scheduleMidnightStaffReset();
    }
  }, ms + 1000);
}

function rebuildOrdersList() {
  allOrders = allOrdersRaw.map((d) => mapOrder(d));
  salesReady = true;

  renderTodaySales(allOrders.filter((o) => o.valid));
  updateStorageMonitor(allOrders.filter((o) => o.counted).length, countPacks(), allItems.size);
  scheduleStaffSync();
}

// ---------- Real-Time Listeners ----------
function startSalesListeners() {
  if (started) return;
  started = true;

  const box = $('#salesOrderList');
  if (box && !salesReady) {
    box.innerHTML = '<div class="empty" role="status">Loading today\'s orders…</div>';
  }

  unsubs.push(FS.onSnapshot(FS.collection(db, 'Staff'), (snap) => {
    allStaff.clear();
    snap.forEach((d) => {
      const x = d.data() || {};
      const name = String(field(x, 'Name', 'Staff name', 'Staff Name') || '').trim();
      const rawTotal = field(x, 'Total Orders', 'Total orders', 'totalOrders');
      const parsedTotal = typeof rawTotal === 'string'
        ? parseInt(rawTotal.replace(/[^0-9]/g, ''), 10) || 0
        : toNum(rawTotal);
      allStaff.set(String(d.id), {
        id: String(d.id),
        name: name || String(d.id),
        totalOrders: parsedTotal,
      });
    });
    rebuildOrdersList();
  }, (err) => console.warn('Staff listener error:', err)));

  unsubs.push(FS.onSnapshot(FS.collection(db, 'Item'), (snap) => {
    allItems.clear();
    snap.forEach((d) => {
      const x = d.data() || {};
      allItems.set(String(d.id), {
        name: String(field(x, 'Item name', 'Name', 'Item') || '').trim(),
        price: toNum(field(x, 'item price', 'Price', 'Unit price', 'Item price')),
      });
    });
    rebuildOrdersList();
  }, (err) => console.warn('Item listener error:', err)));

  unsubs.push(FS.onSnapshot(FS.collection(db, 'Pack'), (snap) => {
    allPacks.clear();
    snap.forEach((d) => {
      const data = d.data() || {};
      const oid = String(refId(field(data, 'Order No')));
      if (!allPacks.has(oid)) allPacks.set(oid, []);
      allPacks.get(oid).push({ id: d.id, data });
    });
    rebuildOrdersList();
  }, (err) => console.warn('Pack listener error:', err)));

  unsubs.push(FS.onSnapshot(FS.collection(db, 'Order'), (snap) => {
    if (snap.metadata && snap.metadata.fromCache && snap.empty && !salesReady) return;
    allOrdersRaw = snap.docs;
    rebuildOrdersList();
  }, (err) => {
    console.error('Order listener failed:', err);
    if (box) {
      box.innerHTML = `<div class="theft" role="alert"><b>Could not load orders.</b><br>${esc(err.message || err)}</div>`;
    }
  }));
}

function getOrderLines(order) {
  const packs = allPacks.get(order.id) || [];
  return packs.map((p, i) => {
    const qty = toNum(field(p.data, 'Quantity'));
    const itemRef = field(p.data, 'Item No');
    const itemId = String(refId(itemRef));
    const itemInfo = allItems.get(itemId);
    const packTotal = toNum(field(p.data, 'Total pack item price'));
    const unit = qty > 0 && packTotal > 0 ? packTotal / qty : (itemInfo && itemInfo.price > 0 ? itemInfo.price : 0);
    const name = (itemInfo && itemInfo.name) || `Item ${itemId || i + 1}`;
    return { name, qty, unit, amount: unit * qty };
  }).filter((l) => l.qty > 0);
}

/* Only COMPLETED orders count toward money totals */
function getTodayCountedOrders() {
  const today = dayKey(new Date());
  return allOrders.filter((o) => o.counted && o.at && dayKey(o.at) === today);
}

/* ---------- Staff Sales Summary (Completed only) ---------- */
function renderStaffSalesSummary() {
  const box = $('#staffSalesSummary');
  if (!box) return;

  const today = dayKey(new Date());
  const counts = new Map();
  const totals = new Map();

  allOrders.forEach((o) => {
    if (!o.counted) return; // Completed only
    if (!o.at || dayKey(o.at) !== today) return;
    const sid = String(o.staffId || '').trim();
    if (!sid) return;
    counts.set(sid, (counts.get(sid) || 0) + 1);
    totals.set(sid, (totals.get(sid) || 0) + o.afterDiscount);
  });

  const rows = [];
  allStaff.forEach((info, sid) => {
    rows.push({
      id: sid,
      name: info.name || sid,
      totalOrdersToday: counts.get(sid) || 0,
      total: totals.get(sid) || 0,
    });
  });

  counts.forEach((count, sid) => {
    if (!allStaff.has(sid)) {
      rows.push({ id: sid, name: sid, totalOrdersToday: count, total: totals.get(sid) || 0 });
    }
  });

  if (!rows.length) {
    box.innerHTML = '<div class="empty">No staff data yet.</div>';
    return;
  }

  rows.sort((a, b) => b.total - a.total);

  box.innerHTML = rows.map((r) => `
    <div class="sales-staff-item">
      <span class="s-name">${esc(r.name)}</span>
      <span class="s-id">Staff ID: ${esc(r.id)}</span>
      <div class="s-meta">
        <span>Total Orders: <b>${esc(r.totalOrdersToday)}</b></span>
        <span class="s-money">${money(r.total)}</span>
      </div>
    </div>`).join('');
}

// ---------- Render Total Sales ----------
function renderTodaySales(validOrders) {
  if (!salesReady) return;
  const listSource = validOrders || allOrders.filter((o) => o.valid);
  const todayOrders = listSource.filter((o) => o.at && dayKey(o.at) === dayKey(new Date()));

  // Only Completed orders count toward money totals
  const countedOrders = todayOrders.filter((o) => o.counted);
  const totalVal = countedOrders.reduce((s, o) => s + o.afterDiscount, 0);
  const pendingCount = todayOrders.filter((o) => o.status === 'pending').length;
  const completedCount = countedOrders.length;

  const statTotalOrders = $('#statTotalOrders');
  const statTotalSales = $('#statTotalSales');
  const statPending = $('#statPending');
  const statCompleted = $('#statCompleted');

  if (statTotalOrders) statTotalOrders.textContent = countedOrders.length;
  if (statTotalSales) statTotalSales.textContent = money(totalVal);
  if (statPending) statPending.textContent = pendingCount;
  if (statCompleted) statCompleted.textContent = completedCount;

  renderStaffSalesSummary();

  // Enable/disable the "Delete All Processing" button based on whether any Processing orders exist today
  const delAllBtn = $('#btnDeleteAllProcessing');
  if (delAllBtn) {
    const hasProcessing = todayOrders.some((o) => o.status === 'processing');
    delAllBtn.disabled = !hasProcessing;
    delAllBtn.style.opacity = hasProcessing ? '' : '.55';
    delAllBtn.style.cursor = hasProcessing ? '' : 'not-allowed';
  }

  const q = ($('#salesSearch')?.value || '').trim().toLowerCase();
  const sortBy = $('#salesSort')?.value || 'newest';
  const timeFrom = $('#salesTimeFrom')?.value || '';
  const timeTo = $('#salesTimeTo')?.value || '';

  let list = [...todayOrders];

  // Status filter options
  if (sortBy === 'completedOnly') list = list.filter((o) => o.status === 'completed');
  else if (sortBy === 'processingOnly') list = list.filter((o) => o.status === 'processing');
  else if (sortBy === 'pendingOnly') list = list.filter((o) => o.status === 'pending');

  if (timeFrom || timeTo) {
    list = list.filter((o) => {
      if (!o.at) return false;
      const hhmm = String(o.at.getHours()).padStart(2, '0') + ':' + String(o.at.getMinutes()).padStart(2, '0');
      if (timeFrom && hhmm < timeFrom) return false;
      if (timeTo && hhmm > timeTo) return false;
      return true;
    });
  }

  if (q) {
    list = list.filter((o) =>
      o.no.toLowerCase().includes(q) ||
      o.customer.toLowerCase().includes(q) ||
      o.label.toLowerCase().includes(q) ||
      String(o.staff || '').toLowerCase().includes(q)
    );
  }

  // Sorting
  if (sortBy === 'newest' || sortBy === 'completedOnly' || sortBy === 'processingOnly' || sortBy === 'pendingOnly') {
    list.sort((a, b) => (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0));
  } else if (sortBy === 'oldest') {
    list.sort((a, b) => (a.at ? a.at.getTime() : 0) - (b.at ? b.at.getTime() : 0));
  } else if (sortBy === 'highest') {
    list.sort((a, b) => b.total - a.total);
  } else if (sortBy === 'lowest') {
    list.sort((a, b) => a.total - b.total);
  } else if (sortBy === 'completedFirst') {
    list.sort((a, b) => {
      const rank = (s) => (s === 'completed' ? 0 : s === 'processing' ? 1 : 2);
      const d = rank(a.status) - rank(b.status);
      if (d !== 0) return d;
      return (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0);
    });
  } else if (sortBy === 'processingFirst') {
    list.sort((a, b) => {
      const rank = (s) => (s === 'processing' ? 0 : s === 'pending' ? 1 : 2);
      const d = rank(a.status) - rank(b.status);
      if (d !== 0) return d;
      return (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0);
    });
  } else if (sortBy === 'pendingFirst') {
    list.sort((a, b) => {
      const rank = (s) => (s === 'pending' ? 0 : s === 'processing' ? 1 : 2);
      const d = rank(a.status) - rank(b.status);
      if (d !== 0) return d;
      return (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0);
    });
  }

  const countEl = $('#salesTodayCount');
  if (countEl) countEl.textContent = list.length;

  const box = $('#salesOrderList');
  if (!box) return;

  if (!list.length) {
    box.innerHTML = '<div class="empty">No orders found for today.</div>';
    return;
  }

  const openIds = new Set();
  box.querySelectorAll('.sales-card.open').forEach((el) => openIds.add(el.dataset.orderId));

  box.innerHTML = list.map((o) => {
    const lines = getOrderLines(o);
    const itemTotal = lines.reduce((s, l) => s + l.amount, 0);
    const isOpen = openIds.has(o.id);
    const canDelete = o.status === 'processing'; // ONLY Processing orders can be deleted
    const isDeleting = deletingOrderIds.has(o.id);

    return `<div class="sales-card ${isOpen ? 'open' : ''}" data-order-id="${esc(o.id)}">
      <div class="sales-card-head">
        <div>
          <div class="sales-order-no">${esc(o.no)} ${o.walkin ? '<span class="tag pending">Walk-in</span>' : ''}</div>
          <div class="sales-meta">${esc(o.customer || 'Not mentioned')} · ${fmtDT(o.at)} · Staff: <b>${esc(o.staff || 'N/A')}</b></div>
        </div>
        <div class="sales-badges">
          <span class="tag ${o.status}">${esc(o.label)}</span>
          <b>${money(o.total)}</b>
          ${canDelete ? `<button type="button" class="sales-delete-btn" data-del="${esc(o.id)}" ${isDeleting ? 'disabled' : ''}>${isDeleting ? 'Deleting…' : 'Delete'}</button>` : ''}
          <span class="sales-chevron">▼</span>
        </div>
      </div>
      <div class="sales-details">
        ${lines.length ? `<table class="sales-items-table">
          <thead>
            <tr>
              <th>Item</th><th class="r">Qty</th><th class="r">Unit Price</th><th class="r">Total</th>
            </tr>
          </thead>
          <tbody>
            ${lines.map((l) => `<tr>
              <td>${esc(l.name)}</td>
              <td class="r">${fmtQty(l.qty)}</td>
              <td class="r">${money(l.unit)}</td>
              <td class="r"><b>${money(l.amount)}</b></td>
            </tr>`).join('')}
          </tbody>
        </table>` : '<div class="muted" style="margin-bottom:8px">No pack items recorded for this order.</div>'}
        <div class="sales-summary">
          <div><span>Items Total:</span> <b>${money(itemTotal || o.total)}</b></div>
          <div><span>Discount:</span> <b>${o.discount > 0 ? money(o.discount) : 'None'}</b></div>
          <div><span>Final Total:</span> <b>${money(o.afterDiscount)}</b></div>
          <div><span>Payment:</span> <b>${esc(o.paymentMethod || 'Not recorded')}</b></div>
          <div><span>Staff:</span> <b>${esc(o.staff || 'N/A')}</b></div>
        </div>
        ${canDelete ? `<div class="sales-detail-actions">
          <button type="button" class="sales-delete-btn" data-del="${esc(o.id)}" ${isDeleting ? 'disabled' : ''}>${isDeleting ? 'Deleting…' : 'Delete this order'}</button>
        </div>` : ''}
      </div>
    </div>`;
  }).join('');
}

// ---------- Cash Drawer Calculation (Completed only) ----------
function computeCashDrawer() {
  const todayOrders = getTodayCountedOrders();
  let cashTotal = 0;
  let bankTotal = 0;
  let cardTotal = 0;
  let balanceGivenTotal = 0;
  let theftShortage = 0;
  let finalSalesTotal = 0;

  todayOrders.forEach((o) => {
    const finalAmt = o.afterDiscount;
    finalSalesTotal += finalAmt;
    balanceGivenTotal += o.balanceGiven || 0;

    const method = String(o.paymentMethod || '').toLowerCase();
    const paid = o.paid || finalAmt;

    if (method.includes('cash')) {
      cashTotal += paid;
    } else if (method.includes('bank')) {
      bankTotal += paid;
    } else if (method.includes('card')) {
      cardTotal += paid;
    } else {
      if (paid < finalAmt) theftShortage += (finalAmt - paid);
    }

    if (method.includes('cash') && (o.paid || finalAmt) - (o.balanceGiven || 0) < finalAmt - 0.01) {
      theftShortage += Math.max(0, finalAmt - ((o.paid || finalAmt) - (o.balanceGiven || 0)));
    }
  });

  return {
    orderCount: todayOrders.length,
    finalSalesTotal,
    cashTotal,
    bankTotal,
    cardTotal,
    balanceGivenTotal,
    theftShortage,
  };
}

function renderCashDrawerModal() {
  const d = computeCashDrawer();
  const set = (id, val) => { const el = $(id); if (el) el.textContent = val; };
  set('#cdCash', money(d.cashTotal));
  set('#cdBank', money(d.bankTotal));
  set('#cdCard', money(d.cardTotal));
  set('#cdBalanceGiven', money(d.balanceGivenTotal));
  set('#cdTheft', money(d.theftShortage));
  set('#cdTotalSales', money(d.finalSalesTotal));
}

// ---------- Thermal Receipt / Breakdown Preview + Print ----------
function buildThermalCashDrawerHTML() {
  const d = computeCashDrawer();
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-GB') + ' ' + now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  return `<div class="receipt thermal-receipt">
    <h3>Y.M POLYTHENE</h3>
    <div class="c">Cash Drawer &amp; Payment Breakdown</div>
    <div class="c">${esc(dateStr)}</div>
    <hr>
    <div class="rw"><span>Today's Orders</span><span>${d.orderCount}</span></div>
    <div class="rw"><span>Cash in Drawer</span><span>Rs. ${d.cashTotal.toFixed(2)}</span></div>
    <div class="rw"><span>Bank Transfer</span><span>Rs. ${d.bankTotal.toFixed(2)}</span></div>
    <div class="rw"><span>Card Payments</span><span>Rs. ${d.cardTotal.toFixed(2)}</span></div>
    <div class="rw"><span>Balance Given</span><span>Rs. ${d.balanceGivenTotal.toFixed(2)}</span></div>
    <div class="rw"><span>Theft / Shortage</span><span>Rs. ${d.theftShortage.toFixed(2)}</span></div>
    <hr>
    <div class="rw big"><span>Total Final Sales</span><span>Rs. ${d.finalSalesTotal.toFixed(2)}</span></div>
    <hr>
    <div class="c">Thank you!</div>
  </div>`;
}

function buildThermalReceiptDocument() {
  const body = buildThermalCashDrawerHTML();
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Thermal Report</title>
    <style>
      @page { size: 80mm auto; margin: 3mm; }
      body { font-family: 'Courier New', monospace; font-size: 11px; color: #000; margin: 0; padding: 0; }
      .receipt { width: 74mm; margin: 0 auto; }
      .receipt h3 { text-align: center; margin: 0 0 4px; font-size: 13px; }
      .c { text-align: center; }
      hr { border: none; border-top: 1px dashed #000; margin: 6px 0; }
      .rw { display: flex; justify-content: space-between; gap: 6px; margin: 2px 0; }
      .rw.big { font-weight: 700; font-size: 12px; }
    </style></head><body>${body}</body></html>`;
}

function openThermalPreviewForCashDrawer() {
  const preview = $('#thermalPreviewPaper');
  if (preview) preview.innerHTML = buildThermalCashDrawerHTML();
  $('#dlgThermalPreview')?.showModal();
}

function printThermalCashDrawer() {
  if (printLock) return;
  const html = buildThermalReceiptDocument();
  printHTMLViaIframe(html);
}

// ---------- Export Helpers ----------
function buildExportRows(orders) {
  const rows = [];
  orders.forEach((o) => {
    const lines = getOrderLines(o);
    const finalTotal = o.afterDiscount;
    if (lines.length) {
      lines.forEach((l) => {
        rows.push({
          orderNo: o.no, date: fmtDT(o.at), customer: o.customer || 'Not mentioned',
          status: o.label, staff: o.staff || 'N/A', payment: o.paymentMethod || 'N/A',
          item: l.name, qty: l.qty, unitPrice: l.unit, lineTotal: l.amount,
          discount: o.discount || 0, balanceGiven: o.balanceGiven || 0, finalTotal,
        });
      });
    } else {
      rows.push({
        orderNo: o.no, date: fmtDT(o.at), customer: o.customer || 'Not mentioned',
        status: o.label, staff: o.staff || 'N/A', payment: o.paymentMethod || 'N/A',
        item: '(No pack items)', qty: 0, unitPrice: 0, lineTotal: finalTotal,
        discount: o.discount || 0, balanceGiven: o.balanceGiven || 0, finalTotal,
      });
    }
  });
  return rows;
}

function printHTMLViaIframe(html) {
  if (printLock) return;
  printLock = true;

  let iframe = document.getElementById('salesPrintIframe');
  if (iframe) iframe.remove();

  iframe = document.createElement('iframe');
  iframe.id = 'salesPrintIframe';
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow.document;
  doc.open();
  doc.write(html);
  doc.close();

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    printLock = false;
    setTimeout(() => {
      if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
    }, 500);
  };

  iframe.onload = () => {
    setTimeout(() => {
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } catch (e) {
        console.warn('Print failed:', e);
        cleanup();
      }
    }, 200);
  };

  iframe.contentWindow.addEventListener('afterprint', cleanup, { once: true });

  setTimeout(() => {
    if (printLock) cleanup();
  }, 8000);
}

function exportOrdersExcel(orders, filename) {
  if (!orders.length) return;
  const rows = buildExportRows(orders);
  const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8"></head><body>
    <table border="1">
      <thead><tr>
        <th>Order No</th><th>Date & Time</th><th>Customer</th><th>Status</th><th>Staff</th>
        <th>Payment</th><th>Item</th><th>Qty</th><th>Unit Price</th><th>Line Total</th>
        <th>Order Discount</th><th>Balance Given</th><th>Final Total</th>
      </tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td>${esc(r.orderNo)}</td><td>${esc(r.date)}</td><td>${esc(r.customer)}</td>
        <td>${esc(r.status)}</td><td>${esc(r.staff)}</td><td>${esc(r.payment)}</td>
        <td>${esc(r.item)}</td><td>${r.qty}</td><td>${r.unitPrice.toFixed(2)}</td>
        <td>${r.lineTotal.toFixed(2)}</td><td>${r.discount.toFixed(2)}</td><td>${r.balanceGiven.toFixed(2)}</td>
        <td>${r.finalTotal.toFixed(2)}</td></tr>`).join('')}</tbody>
    </table>
  </body></html>`;
  const blob = new Blob([html], { type: 'application/vnd.ms-excel;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || `todays-orders-${new Date().toISOString().slice(0, 10)}.xls`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportOrdersPDF(orders, titleSuffix) {
  if (!orders.length) return;

  const sections = orders.map((o) => {
    const lines = getOrderLines(o);
    const finalTotal = o.afterDiscount;
    return `
      <div class="order-block">
        <h2>${esc(o.no)} — ${esc(o.customer || 'Not mentioned')}</h2>
        <div class="meta">
          Date: ${fmtDT(o.at)} | Status: ${esc(o.label)} | Staff: ${esc(o.staff || 'N/A')} | Payment: ${esc(o.paymentMethod || 'N/A')} | Balance Given: ${(o.balanceGiven || 0).toFixed(2)}
        </div>
        <table>
          <thead><tr><th>Item</th><th class="r">Qty</th><th class="r">Unit Price</th><th class="r">Line Total</th></tr></thead>
          <tbody>${lines.length ? lines.map((l) => `<tr>
            <td>${esc(l.name)}</td><td class="r">${fmtQty(l.qty)}</td>
            <td class="r">${l.unit.toFixed(2)}</td><td class="r">${l.amount.toFixed(2)}</td>
          </tr>`).join('') : '<tr><td colspan="4">No pack items recorded</td></tr>'}</tbody>
        </table>
        <div class="totals">
          <span>Discount: ${(o.discount || 0).toFixed(2)}</span>
          <span><b>Final Total: Rs. ${finalTotal.toFixed(2)}</b></span>
        </div>
      </div>`;
  }).join('<hr class="sep">');

  const html = `<!DOCTYPE html><html><head><title>Orders Report</title>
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
    <h1>Y.M Polythene – ${esc(titleSuffix || "Today's Orders Report")}</h1>
    <p>Generated: ${new Date().toLocaleString('en-GB')} · Total orders: ${orders.length}</p>
    ${sections}
  </body></html>`;

  printHTMLViaIframe(html);
}

function exportCashDrawerPDF() {
  const d = computeCashDrawer();
  const html = `<!DOCTYPE html><html><head><title>Cash Drawer Report</title>
    <style>
      body { font-family: Arial, sans-serif; padding: 24px; color: #0f172a; font-size: 13px; }
      h1 { font-size: 18px; margin-bottom: 4px; }
      table { width: 100%; border-collapse: collapse; margin-top: 14px; max-width: 520px; }
      th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; }
      th { background: #f1f5f9; width: 60%; }
      td { text-align: right; font-weight: 700; }
    </style></head><body>
    <h1>Y.M Polythene – Cash Drawer & Payment Breakdown</h1>
    <p>Generated: ${new Date().toLocaleString('en-GB')} · Today's Orders: ${d.orderCount}</p>
    <table>
      <tr><th>Total Cash in Drawer</th><td>Rs. ${d.cashTotal.toFixed(2)}</td></tr>
      <tr><th>Total Bank Transfer</th><td>Rs. ${d.bankTotal.toFixed(2)}</td></tr>
      <tr><th>Total Card Payments</th><td>Rs. ${d.cardTotal.toFixed(2)}</td></tr>
      <tr><th>Total Balance Given to Customers</th><td>Rs. ${d.balanceGivenTotal.toFixed(2)}</td></tr>
      <tr><th>Theft / Shortage (if any)</th><td>Rs. ${d.theftShortage.toFixed(2)}</td></tr>
      <tr><th>Total Final Sales</th><td>Rs. ${d.finalSalesTotal.toFixed(2)}</td></tr>
    </table>
  </body></html>`;

  printHTMLViaIframe(html);
}

function exportCashDrawerExcel() {
  const d = computeCashDrawer();
  const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8"></head><body>
    <table border="1">
      <tr><th colspan="2">Y.M Polythene – Cash Drawer & Payment Breakdown (${new Date().toLocaleDateString('en-GB')})</th></tr>
      <tr><td>Today's Orders</td><td>${d.orderCount}</td></tr>
      <tr><td>Total Cash in Drawer</td><td>${d.cashTotal.toFixed(2)}</td></tr>
      <tr><td>Total Bank Transfer</td><td>${d.bankTotal.toFixed(2)}</td></tr>
      <tr><td>Total Card Payments</td><td>${d.cardTotal.toFixed(2)}</td></tr>
      <tr><td>Total Balance Given to Customers</td><td>${d.balanceGivenTotal.toFixed(2)}</td></tr>
      <tr><td>Theft / Shortage</td><td>${d.theftShortage.toFixed(2)}</td></tr>
      <tr><td>Total Final Sales</td><td>${d.finalSalesTotal.toFixed(2)}</td></tr>
    </table>
  </body></html>`;
  const blob = new Blob([html], { type: 'application/vnd.ms-excel;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `cash-drawer-${new Date().toISOString().slice(0, 10)}.xls`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function updateStorageMonitor(orderCount, packCount, itemCount) {
  const serialized = JSON.stringify({
    orders: allOrders.filter((o) => o.valid),
    packs: Array.from(allPacks.values()),
    items: Array.from(allItems.values()),
  });
  const usedBytes = new Blob([serialized]).size || 0;
  const pct = Math.min(100, Math.round((usedBytes / DB_LIMIT_BYTES) * 100));

  const fill = $('#dbProgressFill');
  const label = $('#dbStorageLabel');
  const popup = $('#dbFullPopup');

  if (fill) {
    fill.style.width = pct + '%';
    fill.classList.toggle('warn', pct >= 70 && pct < 100);
    fill.classList.toggle('full', pct >= 100);
  }

  const kbUsed = (usedBytes / 1024).toFixed(1);
  const kbLimit = (DB_LIMIT_BYTES / 1024).toFixed(0);
  if (label) {
    label.textContent = `Database Storage: ${pct}% (${kbUsed} KB / ${kbLimit} KB) · ${orderCount} orders · ${packCount} packs · ${itemCount} items`;
  }

  if (pct >= 100) {
    if (popup) popup.classList.add('show');
  } else {
    if (popup) popup.classList.remove('show');
  }
}

function initSales() {
  if (!$('#sales')) return;

  $('#salesSearch')?.addEventListener('input', () => renderTodaySales());
  $('#salesSort')?.addEventListener('change', () => renderTodaySales());
  $('#salesTimeFrom')?.addEventListener('change', () => renderTodaySales());
  $('#salesTimeTo')?.addEventListener('change', () => renderTodaySales());
  $('#salesTimeClear')?.addEventListener('click', () => {
    if ($('#salesTimeFrom')) $('#salesTimeFrom').value = '';
    if ($('#salesTimeTo')) $('#salesTimeTo').value = '';
    renderTodaySales();
  });

  $('#salesRefresh')?.addEventListener('click', () => {
    if (!started) startSalesListeners();
    else rebuildOrdersList();
  });

  $('#salesTodayPdfBtn')?.addEventListener('click', () => {
    const todayOrders = getTodayCountedOrders();
    if (!todayOrders.length) return;
    exportOrdersPDF(todayOrders, "Today's Orders Report");
  });
  $('#salesTodayXlsBtn')?.addEventListener('click', () => {
    const todayOrders = getTodayCountedOrders();
    if (!todayOrders.length) return;
    exportOrdersExcel(todayOrders, `todays-orders-${new Date().toISOString().slice(0, 10)}.xls`);
  });

  // Delete All Processing button
  $('#btnDeleteAllProcessing')?.addEventListener('click', () => {
    deleteAllProcessingOrders();
  });

  $('#btnCashDrawer')?.addEventListener('click', () => {
    renderCashDrawerModal();
    $('#dlgCashDrawer')?.showModal();
  });

  $('#cdPrintThermal')?.addEventListener('click', openThermalPreviewForCashDrawer);
  $('#btnThermalPrintConfirm')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (printLock) return;
    $('#dlgThermalPreview')?.close();
    setTimeout(() => {
      printThermalCashDrawer();
    }, 150);
  });

  $('#cdDownloadPdf')?.addEventListener('click', exportCashDrawerPDF);
  $('#cdDownloadXls')?.addEventListener('click', exportCashDrawerExcel);

  document.querySelectorAll('[data-close]').forEach((b) =>
    b.addEventListener('click', () => b.closest('dialog').close())
  );

  const listEl = $('#salesOrderList');
  if (listEl && !listEl.dataset.bound) {
    listEl.dataset.bound = '1';
    listEl.addEventListener('click', (e) => {
      // Delete button click — stop propagation so card does not toggle
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) {
        e.preventDefault();
        e.stopPropagation();
        deleteOrderById(delBtn.dataset.del);
        return;
      }

      const head = e.target.closest('.sales-card-head');
      const card = e.target.closest('.sales-card');
      if (!card) return;
      if (head || (!e.target.closest('table') && !e.target.closest('.sales-summary'))) {
        card.classList.toggle('open');
      }
    });
  }

  $('#dbFullClose')?.addEventListener('click', () => $('#dbFullPopup')?.classList.remove('show'));

  window.addEventListener('ym:cleanup-done', () => {
    rebuildOrdersList();
  });

  startSalesListeners();
  scheduleMidnightStaffReset();
}

document.addEventListener('DOMContentLoaded', initSales);
if (document.readyState === 'interactive' || document.readyState === 'complete') initSales();