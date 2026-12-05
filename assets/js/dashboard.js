/* ===== DASHBOARD (POS) =====
   • Online orders are LIVE from Firestore (collections "Order" and "Pack").
   • Menu items, bill numbers and the staff user are still local.
     Search for "DB:" to find where those database calls can be added later. */
(function () {
  const FIRESTORE_URL = 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js'; // same version as firebase.js

  const $ = (s) => document.querySelector(s);

  /* ---------- helpers ---------- */
  // "3500", "Rs. 4,000.00", 12, null … → number (0 when it cannot be read)
  function toNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
    return isFinite(n) ? n : 0;
  }
  const money = (n) => 'Rs. ' + toNum(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtQty = (n) => (Number.isInteger(n) ? n : +n.toFixed(2)).toLocaleString('en-LK');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clampQty = (v) => Math.max(1, Math.floor(+v) || 1);

  // Firestore Timestamp / Date / number / string → Date (or null)
  function toDate(v) {
    if (!v) return null;
    if (typeof v.toDate === 'function') return v.toDate();
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d) ? null : d;
  }
  // e.g. "05 Dec 2026, 02:06 pm"
  const fmtDT = (d) => {
    const x = toDate(d);
    return x ? x.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';
  };

  // Field lookup that ignores case, spaces and punctuation, so "Quantity " / "Quantity :" / "quantity" all match.
  // Returns undefined when the field is missing or empty.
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
  // DocumentReference, or a "…/Order/00000001" string → "00000001"
  function refId(v) {
    if (!v) return '';
    if (typeof v === 'object' && v.id) return String(v.id);
    return String(v).split('/').filter(Boolean).pop() || '';
  }
  function friendlyError(err) {
    const c = err && err.code;
    if (c === 'permission-denied') return 'Firestore refused access. Check your Firestore security rules.';
    if (c === 'unavailable') return 'Cannot reach Firebase. Check the internet connection.';
    if (c === 'failed-precondition') return 'Firestore needs an index for this query. Open the browser console for the link to create it.';
    return (err && err.message) || 'Unknown error.';
  }

  /* ---------- state ---------- */
  // DB: load menu items
  let menu = [
    { id: 1, name: 'Polythene bag 8x12 (1 kg)', price: 620 },
    { id: 2, name: 'Polythene bag 10x14 (1 kg)', price: 640 },
    { id: 3, name: 'Garbage bag – large (10 pcs)', price: 450 },
    { id: 4, name: 'Lunch sheet roll', price: 380 },
    { id: 5, name: 'Cling wrap 30 m', price: 520 },
    { id: 6, name: 'Shopping bag – medium (50 pcs)', price: 780 },
  ];
  const extra = new Map(); // bill items that come from online-order packs (not in the menu)

  // Online orders (from Firestore)
  let allOrders = [];              // every online order from Firestore
  let orders = [];                 // only TODAY's online orders [{ id, no, customer, phone, at, status, label, total }]
  let ordersState = 'loading';     // 'loading' | 'ready' | 'error'
  let ordersErr = '', packError = '';
  const packsByOrder = new Map();  // orderId → [{ id, data }]
  const packsLoaded = new Set();   // orderIds whose packs have arrived
  const itemCache = new Map();     // Item document path → { name, price } | null
  let packUnsubs = [], packSig = null, FS = null, selected = null;

  let billCounter = 1001; // DB: next bill number
  let bill = { no: '', ref: '', lines: [], discount: 0, state: '' };
  let pickQty = 1;
  // DB: replace with the logged-in user from your login/session
  const user = { name: (window.YM_USER && window.YM_USER.name) || 'Staff User' };

  // NOTE: a PIN kept in browser code can be read by anyone who opens dev tools.
  // When you add the database, move this check to your server.
  const OWNER_PIN = '200633501275', MAX_TRIES = 3, LOCK_MS = 60 * 60 * 1000;
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
    del: (k) => { try { localStorage.removeItem(k); } catch (e) {} },
  };
  const STATUS = { pending: 'Pending', processing: 'Processing', completed: 'Completed', unknown: 'Unknown' };

  // payment: method is '', 'cash', 'card' or 'bank'
  const METHODS = { cash: 'Cash', card: 'Card Payment', bank: 'Bank Transfer' };
  let pay = { method: '', received: 0, cashSet: false };
  const received = () => (pay.method === 'cash' ? pay.received : pay.method ? total() : 0);
  const balance = () => Math.max(0, received() - total());
  const payOK = () => !!pay.method && (pay.method !== 'cash' || (pay.cashSet && pay.received + 1e-9 >= total()));

  const item = (id) => menu.find((m) => String(m.id) === String(id)) || extra.get(String(id));
  const lineItem = (id) => item(id) || { id, name: 'Unknown item', price: 0 };
  const newBillNo = () => 'BILL-' + String(billCounter).padStart(5, '0');
  const subtotal = () => bill.lines.reduce((s, l) => s + lineItem(l.id).price * l.qty, 0);
  const discount = () => Math.min(Math.max(+bill.discount || 0, 0), subtotal());
  const total = () => subtotal() - discount();
  const findOrder = (id) => orders.find((o) => o.id === id);

  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2200);
  }

  /* ---------- Firestore: online orders (real time) ---------- */
  function mapOrder(d) {
    const x = d.data() || {};
    const w = field(x, 'Order walkin');
    if (!(w === false || String(w).trim().toLowerCase() === 'false')) return null; // walk-in (or unknown) → not an online order
    const raw = String(field(x, 'Status') == null ? '' : field(x, 'Status')).trim();
    const key = raw.toLowerCase();
    const known = ['pending', 'processing', 'completed'].includes(key);
    return {
      id: d.id,                                    // keep leading zeros: "00000001"
      no: 'ON-' + d.id,
      customer: String(field(x, 'Customer Name') == null ? '' : field(x, 'Customer Name')).trim(),
      phone: String(field(x, 'Customer phone', 'Phone', 'Phone number', 'Contact', 'Mobile') || '').trim(),
      at: toDate(field(x, 'Date and time')),
      status: known ? key : 'unknown',
      label: known ? STATUS[key] : (raw || STATUS.unknown),
      total: toNum(field(x, 'Total order cost')),
    };
  }

  // Only today's orders are shown (device local date). Orders without a date are not shown.
  const dayKey = (d) => d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
  let todayKey = dayKey(new Date());
  function refreshToday() {
    todayKey = dayKey(new Date());
    orders = allOrders.filter((o) => o.at && dayKey(o.at) === todayKey);
    if (selected && !findOrder(selected)) selected = null;
    watchPacks(orders.map((o) => o.id));
    renderOrders(); renderDetail();
  }

  async function startOrders() {
    ordersState = 'loading'; renderOrders();
    const slow = setTimeout(() => {
      if (ordersState !== 'loading') return;
      ordersState = 'error'; ordersErr = 'Still cannot reach Firebase. Check the internet connection.'; renderOrders();
    }, 12000);
    try {
      // Loaded here (not at the top of the file) so the billing screen keeps working even if Firebase is blocked.
      const [{ db }, fs] = await Promise.all([import('./firebase.js'), import(FIRESTORE_URL)]);
      FS = Object.assign({ db }, fs);
      const q = FS.query(FS.collection(db, 'Order'), FS.where(new FS.FieldPath('Order walkin'), '==', false));
      FS.onSnapshot(q, (snap) => {
        if (snap.metadata && snap.metadata.fromCache && snap.empty && ordersState === 'loading') return; // wait for the server
        clearTimeout(slow);
        const list = [];
        snap.forEach((d) => { const o = mapOrder(d); if (o) list.push(o); });
        list.sort((a, b) => (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0) || (a.id < b.id ? 1 : -1)); // newest first
        allOrders = list; ordersState = 'ready'; ordersErr = '';
        refreshToday();
      }, (err) => {
        clearTimeout(slow); console.error('Online orders listener failed:', err);
        ordersState = 'error'; ordersErr = friendlyError(err); renderOrders(); renderDetail();
      });
    } catch (err) {
      clearTimeout(slow); console.error('Could not start Firebase:', err);
      ordersState = 'error'; ordersErr = 'Firebase could not be loaded. ' + friendlyError(err); renderOrders(); renderDetail();
    }
  }

  // One real-time listener per 30 orders (Firestore "in" limit). Each Pack points to its order through "Order No".
  function watchPacks(ids) {
    const sig = ids.join('|');
    if (sig === packSig) return;
    packSig = sig;
    packUnsubs.forEach((u) => u()); packUnsubs = [];
    const live = new Set(ids);
    [...packsByOrder.keys()].forEach((k) => { if (!live.has(k)) { packsByOrder.delete(k); packsLoaded.delete(k); } });
    for (let i = 0; i < ids.length; i += 30) {
      const chunk = ids.slice(i, i + 30);
      const refs = chunk.map((id) => FS.doc(FS.db, 'Order', id));
      const q = FS.query(FS.collection(FS.db, 'Pack'), FS.where(new FS.FieldPath('Order No'), 'in', refs));
      packUnsubs.push(FS.onSnapshot(q, (snap) => {
        chunk.forEach((id) => packsByOrder.set(id, []));
        snap.forEach((d) => {
          const data = d.data() || {}, oid = refId(field(data, 'Order No'));
          if (packsByOrder.has(oid)) packsByOrder.get(oid).push({ id: d.id, data });
        });
        chunk.forEach((id) => { packsByOrder.get(id).sort((a, b) => (a.id < b.id ? -1 : 1)); packsLoaded.add(id); });
        packError = ''; resolveItems(chunk); renderOrders(); renderDetail();
      }, (err) => {
        console.error('Pack listener failed:', err);
        packError = 'Item counts could not be loaded. ' + friendlyError(err); renderOrders(); renderDetail();
      }));
    }
  }

  // If a Pack's "Item No" is a reference to an Item document, read its name/price (optional extra detail).
  function resolveItems(orderIds) {
    orderIds.forEach((oid) => (packsByOrder.get(oid) || []).forEach((p) => {
      const v = field(p.data, 'Item No');
      if (!v || v.type !== 'document' || !v.path || itemCache.has(v.path)) return;
      itemCache.set(v.path, null);
      FS.getDoc(v).then((s) => {
        if (!s.exists()) return;
        const x = s.data() || {};
        itemCache.set(v.path, { name: String(field(x, 'Item name', 'Name', 'Item') || '').trim(), price: toNum(field(x, 'Price', 'Unit price', 'Item price')) });
        renderDetail();
      }).catch(() => {});
    }));
  }

  const itemCount = (id) => (packsByOrder.get(id) || []).reduce((s, p) => s + toNum(field(p.data, 'Quantity')), 0);

  // Pack documents → bill lines with a unit price.
  // Price order: Pack "Total pack item price" ÷ qty → Item document price → share of the order total (flagged as est).
  function orderLines(o) {
    const lines = (packsByOrder.get(o.id) || []).map((p, i) => {
      const qty = toNum(field(p.data, 'Quantity'));
      const v = field(p.data, 'Item No'), info = v && v.path ? itemCache.get(v.path) : null;
      const packTotal = toNum(field(p.data, 'Total pack item price'));
      const unit = qty > 0 && packTotal > 0 ? packTotal / qty : info && info.price > 0 ? info.price : null;
      return { key: 'pk-' + p.id, name: (info && info.name) || 'Pack ' + (i + 1), qty, unit, est: false };
    }).filter((l) => l.qty > 0);
    const unknown = lines.filter((l) => l.unit === null);
    if (unknown.length && o.total > 0) {
      const known = lines.reduce((s, l) => s + (l.unit !== null ? l.unit * l.qty : 0), 0);
      const q = unknown.reduce((s, l) => s + l.qty, 0), rest = Math.max(0, o.total - known);
      unknown.forEach((l) => { l.unit = q ? rest / q : 0; l.est = true; });
    }
    lines.forEach((l) => { if (l.unit === null) l.unit = 0; l.amount = l.unit * l.qty; });
    return lines;
  }

  /* ---------- Online orders list ---------- */
  function orderCard(o) {
    const items = packsLoaded.has(o.id) ? fmtQty(itemCount(o.id)) : '…';
    return `<button type="button" class="ord ${selected === o.id ? 'sel' : ''}" data-order="${esc(o.id)}">
        <div class="row"><b>${esc(o.no)}</b><span class="tag ${o.status}">${esc(o.label)}</span></div>
        <span class="${o.customer ? '' : 'noname'}">${o.customer ? esc(o.customer) : 'Not mentioned by owner'}</span>
        <div class="row"><span>Total Items: ${items}</span><span>${money(o.total)}</span></div><span class="muted">${fmtDT(o.at)}</span></button>`;
  }
  function renderOrders() {
    const list = $('#orderList'), keep = list.scrollTop;
    $('#orderCount').textContent = ordersState === 'ready' ? orders.filter((o) => o.status !== 'completed').length : '–';
    const err = ordersErr || packError;
    let html;
    if (ordersState === 'loading') html = '<div class="empty" role="status">Loading online orders…</div>';
    else if (!orders.length && ordersState === 'error') html = `<div class="theft ord-msg" role="alert"><b>Online orders could not be loaded.</b><br>${esc(err)}</div>`;
    else if (!orders.length) html = '<div class="empty" role="status">No online orders today. New orders will appear here automatically.</div>';
    else html = (err ? `<div class="theft ord-msg" role="alert">${esc(err)}</div>` : '') + orders.map(orderCard).join('');
    list.innerHTML = html;
    list.scrollTop = keep;
  }

  /* ---------- Selected order → item cards ---------- */
  function renderDetail() {
    const box = $('#orderDetail'), o = findOrder(selected);
    if (!o) { box.innerHTML = '<h2>Order details</h2><div class="empty">Select an online order on the right to see what was ordered.</div>'; return; }
    const loaded = packsLoaded.has(o.id), lines = orderLines(o);
    const name = o.customer ? esc(o.customer) : '<span class="noname">Not mentioned by owner</span>';
    const meta = [o.phone ? esc(o.phone) : '', fmtDT(o.at), money(o.total)].filter(Boolean).join(' · ');
    box.innerHTML = `
      <div class="od-head">
        <div><h2>${esc(o.no)} · ${name}</h2><span class="muted">${meta}</span> <span class="tag ${o.status}">${esc(o.label)}</span></div>
        <button type="button" class="btn sky" data-act="fulfil" ${o.status === 'completed' || !loaded || !lines.length ? 'disabled' : ''}>Fulfil this order</button>
      </div>
      ${!loaded ? '<div class="empty" role="status">Loading items…</div>'
        : !lines.length ? '<div class="empty">No pack items were found for this order.</div>'
        : `<div class="cards">${lines.map((l) => `<div class="icard"><b>${esc(l.name)}</b><span>${fmtQty(l.qty)} × ${money(l.unit)}</span><span class="sum">${money(l.amount)}</span></div>`).join('')}</div>`}
      ${lines.some((l) => l.est) ? '<div class="muted" style="margin-top:.7rem">Pack prices are not stored in the database, so the order total was shared between the items by quantity.</div>' : ''}`;
  }

  /* ---------- Bill ---------- */
  function renderPicker() {
    const cur = $('#pickItem').value;
    $('#pickItem').innerHTML = '<option value="">Select an item…</option>' + menu.map((m) => `<option value="${m.id}">${esc(m.name)} — ${money(m.price)}</option>`).join('');
    $('#pickItem').value = cur;
    updatePickPrice();
  }
  function updatePickPrice() {
    const m = item($('#pickItem').value);
    $('#pickQty').value = pickQty;
    $('#pickPrice').textContent = m ? money(m.price * pickQty) : money(0);
  }
  function renderBill() {
    $('#billNo').textContent = bill.no;
    $('#billRef').textContent = bill.ref || 'Walk-in bill';
    $('#billDate').textContent = fmtDT(Date.now());
    const st = billStatus();
    $('#billStatus').className = 'tag ' + st; $('#billStatus').textContent = STATUS[st];
    $('#lineBody').innerHTML = bill.lines.length ? bill.lines.map((l, i) => {
      const m = lineItem(l.id);
      return `<tr><td>${esc(m.name)}</td><td class="r">${money(m.price)}</td>
        <td class="r"><div class="stp"><button type="button" data-line="${i}" data-d="-1" aria-label="Decrease">−</button><input type="number" min="1" value="${l.qty}" data-qty="${i}" aria-label="Quantity"><button type="button" data-line="${i}" data-d="1" aria-label="Increase">+</button></div></td>
        <td class="r"><b>${money(m.price * l.qty)}</b></td>
        <td><button type="button" class="x" data-rm="${i}" aria-label="Remove item">×</button></td></tr>`;
    }).join('') : '<tr><td colspan="5"><div class="empty">No items yet. Pick an item above or fulfil an online order.</div></td></tr>';
    renderTotals();
  }
  function renderTotals() {
    $('#tSub').textContent = money(subtotal());
    $('#tTotal').textContent = money(total());
    const has = bill.lines.length > 0;
    const st = billStatus(); $('#billStatus').className = 'tag ' + st; $('#billStatus').textContent = STATUS[st];
    renderPay();
    $('#btnPreview').disabled = !(has && payOK()); $('#btnClear').disabled = !has && !bill.ref;
  }

  function renderPay() {
    document.querySelectorAll('[data-pay]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.pay === pay.method));
    $('#pTotal').textContent = money(total());
    $('#pMethod').textContent = METHODS[pay.method] || 'Not selected';
    $('#pRecv').textContent = money(received());
    $('#pBal').textContent = money(balance());
    $('#btnEditCash').hidden = pay.method !== 'cash';
    const hint = $('#payHint'); hint.className = 'pay-hint';
    if (!bill.lines.length) hint.textContent = 'Add items to the bill to take payment.';
    else if (!pay.method) hint.textContent = 'Select a payment method to continue.';
    else if (pay.method === 'cash' && !pay.cashSet) hint.textContent = 'Enter the cash received from the customer.';
    else if (!payOK()) hint.textContent = 'Cash received is less than the final bill amount. Enter a new amount.';
    else { hint.textContent = 'Payment ready. You can preview the bill.'; hint.className = 'pay-hint ok'; }
  }
  function billStatus() {
    if (bill.ref) {
      const o = orders.find((x) => x.no === bill.ref);
      return bill.state || (o ? o.status : 'processing');
    }
    return bill.lines.length ? 'processing' : 'pending';
  }
  function resetBill() {
    bill = { no: newBillNo(), ref: '', lines: [], discount: 0, state: '' };
    pay = { method: '', received: 0, cashSet: false };
    $('#discount').value = '';
    renderBill();
  }
  function addLine(id, qty) {
    const m = item(id); if (!m) return;
    const ex = bill.lines.find((l) => String(l.id) === String(m.id));
    if (ex) ex.qty += qty; else bill.lines.push({ id: m.id, qty });
  }

  /* ---------- Receipt ---------- */
  function receiptHTML() {
    const d = new Date();
    return `<div class="receipt">
      <h3>Y.M POLYTHENE</h3><div class="c">Thank you for your purchase</div><hr>
      <div class="rw"><span>Bill No</span><span>${bill.no}</span></div>
      ${bill.ref ? `<div class="rw"><span>Online order</span><span>${esc(bill.ref)}</span></div>` : ''}
      <div class="rw"><span>Date</span><span>${d.toLocaleDateString('en-GB')} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span></div>
      <div class="rw"><span>Issued by</span><span>${esc(user.name)}</span></div><hr>
      ${bill.lines.map((l) => { const m = lineItem(l.id); return `<div class="it">${esc(m.name)}<div class="rw"><span>${l.qty} × ${m.price.toFixed(2)}</span><span>${(m.price * l.qty).toFixed(2)}</span></div></div>`; }).join('')}<hr>
      <div class="rw"><span>Total Amount</span><span>${subtotal().toFixed(2)}</span></div>
      <div class="rw"><span>Discount</span><span>-${discount().toFixed(2)}</span></div>
      <div class="rw big"><span>FINAL BILL</span><span>Rs. ${total().toFixed(2)}</span></div><hr>
      <div class="rw"><span>Payment Method</span><span>${METHODS[pay.method]}</span></div>
      <div class="rw"><span>Amount Received</span><span>${received().toFixed(2)}</span></div>
      <div class="rw big"><span>Balance to Return</span><span>${balance().toFixed(2)}</span></div><hr>
      <div class="c">Goods once sold cannot be returned</div></div>`;
  }

  /* ---------- Events ---------- */
  document.addEventListener('DOMContentLoaded', () => {
    if (!$('#dashboard')) return;
    $('#issuerName').textContent = user.name;
    setInterval(() => {
      $('#billDate').textContent = fmtDT(Date.now());
      if (ordersState === 'ready' && dayKey(new Date()) !== todayKey) refreshToday(); // a new day started
    }, 30000);

    $('#orderList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-order]'); if (!b) return;
      selected = b.dataset.order; renderOrders(); renderDetail();
      $('#orderDetail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    $('#orderDetail').addEventListener('click', (e) => {
      if (!e.target.closest('[data-act="fulfil"]')) return;
      const o = findOrder(selected); if (!o) return;
      const lines = orderLines(o);
      if (!lines.length) return toast('No pack items found for this order');
      bill.lines = [];
      lines.forEach((l) => { extra.set(l.key, { id: l.key, name: l.name, price: l.unit }); addLine(l.key, l.qty); });
      bill.ref = o.no; bill.state = 'processing';
      // DB: mark the online order as "Processing" here if you want the status saved in Firestore
      renderBill(); toast(o.no + ' loaded into the bill');
      $('#billBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    $('#pickItem').addEventListener('change', updatePickPrice);
    $('#pickQty').addEventListener('input', (e) => { pickQty = clampQty(e.target.value); updatePickPrice(); });
    $('#pickMinus').addEventListener('click', () => { pickQty = clampQty(pickQty - 1); updatePickPrice(); });
    $('#pickPlus').addEventListener('click', () => { pickQty++; updatePickPrice(); });
    $('#btnAdd').addEventListener('click', () => {
      if (!$('#pickItem').value) return toast('Select an item first');
      addLine($('#pickItem').value, pickQty); pickQty = 1; $('#pickItem').value = ''; updatePickPrice(); renderBill();
    });

    $('#lineBody').addEventListener('click', (e) => {
      const s = e.target.closest('[data-line]'), r = e.target.closest('[data-rm]');
      if (s) { const l = bill.lines[s.dataset.line]; l.qty = clampQty(l.qty + +s.dataset.d); renderBill(); }
      if (r) { bill.lines.splice(r.dataset.rm, 1); renderBill(); }
    });
    $('#lineBody').addEventListener('change', (e) => {
      if (e.target.dataset.qty === undefined) return;
      bill.lines[e.target.dataset.qty].qty = clampQty(e.target.value); renderBill();
    });
    $('#discount').addEventListener('input', (e) => { bill.discount = Math.max(0, +e.target.value || 0); renderTotals(); });
    $('#btnClear').addEventListener('click', () => {
      // DB: if the status was saved as "Processing" for bill.ref, set it back to "Pending" here
      resetBill();
    });

    // new menu item (owner PIN required)
    let tick = null;
    const lockLeft = () => {
      const until = +store.get('ym_pin_lock') || 0;
      if (until && until <= Date.now()) { store.del('ym_pin_lock'); store.del('ym_pin_fails'); return 0; }
      return Math.max(0, until - Date.now());
    };
    const mmss = (ms) => { const s = Math.ceil(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
    function pinState(alertMsg) {
      const left = lockLeft(), box = $('#pinAlert');
      $('#pinIn').disabled = $('#pinGo').disabled = left > 0;
      if (left > 0) {
        box.hidden = false;
        box.innerHTML = '<b>Theft alert: too many wrong PINs.</b><br>Adding items is locked. Try again in <b>' + mmss(left) + '</b>.';
      } else if (alertMsg) { box.hidden = false; box.innerHTML = alertMsg; }
      else box.hidden = true;
      clearInterval(tick);
      if (left > 0) tick = setInterval(() => { if (!$('#dlgItem').open) return clearInterval(tick); if (!lockLeft()) { clearInterval(tick); pinState(); } else pinState(); }, 1000);
    }
    $('#btnNewItem').addEventListener('click', () => {
      $('#pinForm').reset(); $('#newItemForm').reset();
      $('#pinForm').hidden = false; $('#newItemForm').hidden = true;
      pinState(); $('#dlgItem').showModal(); if (!lockLeft()) $('#pinIn').focus();
    });
    $('#pinForm').addEventListener('submit', (e) => {
      e.preventDefault();
      if (lockLeft()) return pinState();
      if ($('#pinIn').value === OWNER_PIN) {
        store.del('ym_pin_fails'); $('#pinForm').hidden = true; $('#newItemForm').hidden = false; $('#niName').focus(); return;
      }
      const fails = (+store.get('ym_pin_fails') || 0) + 1;
      store.set('ym_pin_fails', fails); $('#pinIn').value = '';
      // DB: log this attempt (user, time) and notify the owner
      if (fails >= MAX_TRIES) { store.set('ym_pin_lock', Date.now() + LOCK_MS); pinState(); }
      else pinState('<b>Theft alert: wrong owner PIN.</b> Attempt ' + fails + ' of ' + MAX_TRIES + '. The account will be locked for 1 hour after the last attempt.');
    });
    $('#newItemForm').addEventListener('submit', (e) => {
      e.preventDefault();
      if (lockLeft()) return $('#dlgItem').close();
      const name = $('#niName').value.trim(), price = +$('#niPrice').value;
      if (!name || !(price >= 0)) return;
      // DB: insert menu item, use the returned id
      const m = { id: Date.now(), name, price }; menu.push(m);
      $('#dlgItem').close(); renderPicker(); $('#pickItem').value = m.id; updatePickPrice(); toast('Added "' + name + '" to the menu');
    });

    // payment
    document.querySelectorAll('[data-pay]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.pay === 'cash') return openCash();
      pay = { method: b.dataset.pay, received: 0, cashSet: false }; renderPay(); renderTotals();
    }));
    function openCash() {
      if (!bill.lines.length) return toast('Add items to the bill first');
      $('#cashTotal').textContent = money(total());
      $('#cashIn').value = pay.method === 'cash' && pay.cashSet ? pay.received : '';
      cashCheck(); $('#dlgCash').showModal(); $('#cashIn').focus();
    }
    function cashCheck() {
      const v = $('#cashIn').value === '' ? NaN : +$('#cashIn').value, short = total() - v;
      const ok = !isNaN(v) && v >= 0 && short <= 1e-9;
      $('#cashBal').textContent = money(ok ? v - total() : 0);
      $('#cashOk').disabled = !ok;
      const err = $('#cashErr'); err.hidden = isNaN(v) || ok;
      if (!err.hidden) err.textContent = 'Cash received is less than the final bill amount. Short by ' + money(short) + '.';
    }
    $('#cashIn').addEventListener('input', cashCheck);
    $('#cashExact').addEventListener('click', () => { $('#cashIn').value = total().toFixed(2); cashCheck(); });
    $('#btnEditCash').addEventListener('click', openCash);
    $('#cashForm').addEventListener('submit', (e) => {
      e.preventDefault(); cashCheck(); if ($('#cashOk').disabled) return;
      pay = { method: 'cash', received: +$('#cashIn').value, cashSet: true };
      $('#dlgCash').close(); renderTotals();
    });

    // preview & print
    $('#btnPreview').addEventListener('click', () => {
      if (!payOK()) return toast('Complete the payment first');
      $('#previewPaper').innerHTML = receiptHTML(); $('#dlgPreview').showModal();
    });
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
    $('#btnPrint').addEventListener('click', () => {
      if (!payOK()) return toast('Cash received is less than the final bill amount');
      $('#printArea').innerHTML = receiptHTML();
      window.print();
    });
    window.addEventListener('afterprint', () => {
      if (!$('#dlgPreview').open) return;
      // DB: save the finished bill and mark the online order (bill.ref) as "Completed" in Firestore
      billCounter++; $('#dlgPreview').close(); resetBill(); toast('Bill printed');
    });

    resetBill(); renderOrders(); renderDetail(); renderPicker();
    startOrders();
  });
})();