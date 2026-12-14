/* ===== DASHBOARD (POS) =====
   • Item picker is a combobox (type + select) backed by the "Item" collection.
   • Clear button (#pickClear) clears input/selection and reopens full list to select again.
   • New items get sequential 3-digit IDs (001, 002, 003...) via Counters/items.
   • Add to bill updates the UI INSTANTLY (optimistic) and syncs Firestore in the background.
   • One Pack doc per (Order No + Item No): adding the same item again increments Quantity.
   • Print & Confirm writes the completed order to Firestore using setDoc(merge:true).
*/
(function () {
  const FIRESTORE_URL = 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
  const $ = (s) => document.querySelector(s);

  /* ---------- helpers ---------- */
  function toNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
    return isFinite(n) ? n : 0;
  }
  const money = (n) => 'Rs. ' + toNum(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtQty = (n) => (Number.isInteger(n) ? n : +n.toFixed(2)).toLocaleString('en-LK');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clampQty = (v) => Math.max(1, Math.floor(+v) || 1);
  const formatOrderNo = (id) => 'ON-' + String(id == null ? '' : id).replace(/\D/g, '').padStart(8, '0');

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
  function friendlyError(err) {
    const c = err && err.code;
    if (c === 'permission-denied') return 'Firestore refused access. Check your Firestore security rules.';
    if (c === 'unavailable') return 'Cannot reach Firebase. Check the internet connection.';
    if (c === 'failed-precondition') return 'Firestore needs an index for this query. Open the browser console for the link to create it.';
    return (err && err.message) || 'Unknown error.';
  }

  /* ---------- state ---------- */
  let menu = [];
  const extra = new Map();

  let allOrders = [];
  let orders = [];
  let ordersState = 'loading';
  let ordersErr = '', packError = '';
  const packsByOrder = new Map();
  const packsLoaded = new Set();
  const itemCache = new Map();
  let packUnsubs = [], packSig = null, FS = null, selected = null;

  let bill = { no: '', ref: '', orderId: '', at: null, lines: [], discount: 0, state: '', customer: '' };
  let pickQty = 1;
  let pickItem = null;
  let itemList = [];
  let itemsReady = false;
  let comboActive = -1;
  let comboMatches = [];

  let syncChain = Promise.resolve();
  function enqueue(fn) {
    syncChain = syncChain.then(fn).catch((err) => {
      console.warn('Background sync error:', err);
      toast('Sync failed: ' + friendlyError(err));
    });
    return syncChain;
  }

  const user = { id: String((window.YM_SESSION && window.YM_SESSION.id) || ''), name: String((window.YM_SESSION && window.YM_SESSION.name) || '') };

  const OWNER_PIN = '200633501275', MAX_TRIES = 3, LOCK_MS = 60 * 60 * 1000;
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
    del: (k) => { try { localStorage.removeItem(k); } catch (e) {} },
  };
  const STATUS = { pending: 'Pending', processing: 'Processing', completed: 'Completed', unknown: 'Unknown' };
  const METHODS = { cash: 'Cash', card: 'Card Payment', bank: 'Bank Transfer' };

  let pay = { method: '', received: 0, cashSet: false };
  const received = () => (pay.method === 'cash' ? pay.received : pay.method ? total() : 0);
  const balance = () => Math.max(0, received() - total());
  const payOK = () => !!pay.method && (pay.method !== 'cash' || (pay.cashSet && pay.received + 1e-9 >= total()));

  const item = (id) => menu.find((m) => String(m.id) === String(id)) || extra.get(String(id));
  const lineItem = (id) => item(id) || { id, name: 'Unknown item', price: 0 };

  const billNoFor = (orderId) => {
    const d = String(orderId == null ? '' : orderId).replace(/\D/g, '');
    return d ? 'BILL-' + d.padStart(8, '0') : '';
  };

  const subtotal = () => bill.lines.reduce((s, l) => s + lineItem(l.id).price * l.qty, 0);
  const discount = () => Math.min(Math.max(+bill.discount || 0, 0), subtotal());
  const total = () => subtotal() - discount();
  const findOrder = (id) => orders.find((o) => o.id === id);

  const isOnlineBill = () => !!bill.ref;
  const customerDisplay = () => {
    const c = bill.customer && String(bill.customer).trim();
    return c ? c : 'Not mentioned';
  };

  function toast(msg, ms = 2200) {
    const t = $('#toast');
    if (!t) return;
    clearTimeout(toast.t);
    t.classList.remove('show');
    void t.offsetWidth;
    t.textContent = msg;
    t.classList.add('show');
    toast.t = setTimeout(() => t.classList.remove('show'), ms);
  }

  /* ---------- Firestore loading ---------- */
  let fsPromise = null;
  function loadFS() {
    if (!fsPromise) {
      fsPromise = Promise.all([import('./firebase.js'), import(FIRESTORE_URL)])
        .then(([{ db }, fs]) => (FS = Object.assign({ db }, fs)))
        .catch((e) => { fsPromise = null; throw e; });
    }
    return fsPromise;
  }

  /* ---------- ITEM COLLECTION (combobox source) ---------- */
  async function startItems() {
    try {
      await loadFS();
      const q = FS.collection(FS.db, 'Item');
      FS.onSnapshot(q, (snap) => {
        itemList = [];
        snap.forEach((d) => {
          const x = d.data() || {};
          const name = String(field(x, 'Item name', 'Name', 'Item') || '').trim();
          const rawPrice = field(x, 'item price', 'Item price', 'Price', 'Unit price');
          const priceStr = rawPrice == null ? '' : String(rawPrice).trim();
          const priceNum = priceStr === '' ? NaN : Number(priceStr);
          itemList.push({
            id: d.id,
            name: name || d.id,
            priceRaw: priceStr,
            price: isFinite(priceNum) ? priceNum : 0,
            priceValid: priceStr !== '' && isFinite(priceNum),
            ref: d.ref,
          });
        });
        itemList.sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
        itemsReady = true;
        renderItemList($('#pickItemInput') ? $('#pickItemInput').value : '');
        syncPickSelection();
      }, (err) => {
        itemsReady = true;
        toast('Items could not be loaded. ' + friendlyError(err));
      });
    } catch (err) {
      itemsReady = true;
      toast('Firebase could not be loaded. ' + friendlyError(err));
    }
  }

  /* ---------- Combobox rendering ---------- */
  function renderItemList(filterText) {
    const list = $('#pickItemList');
    if (!list) return;
    const q = String(filterText || '').trim().toLowerCase();
    const matches = itemList.filter((it) =>
      !q ||
      it.name.toLowerCase().includes(q) ||
      String(it.id).toLowerCase().includes(q)
    );
    comboMatches = matches;
    comboActive = matches.length ? Math.min(Math.max(comboActive, 0), matches.length - 1) : -1;

    if (!matches.length) {
      list.innerHTML = `<div class="combo-empty">${itemsReady ? 'No matching items — press Enter to add this as a new item' : 'Loading items…'}</div>`;
      list.hidden = false;
      return;
    }

    list.innerHTML = matches.map((it, idx) => {
      const priceTxt = it.priceValid ? money(it.price) : '<span class="combo-warn">No price set</span>';
      return `<button type="button" class="combo-opt ${idx === comboActive ? 'active' : ''}" data-item-id="${esc(it.id)}" data-idx="${idx}">
        <span class="combo-name">${esc(it.name)}</span>
        <span class="combo-meta"><span class="combo-code">${esc(it.id)}</span> · ${priceTxt}</span>
      </button>`;
    }).join('');
    list.hidden = false;
  }

  function hideItemList() {
    const list = $('#pickItemList');
    if (list) list.hidden = true;
    comboActive = -1;
  }

  function syncPickSelection() {
    if (!pickItem) { updatePickPrice(); return; }
    const fresh = itemList.find((it) => String(it.id) === String(pickItem.id));
    if (fresh) pickItem = fresh;
    updatePickPrice();
  }

  function selectItemById(id) {
    const it = itemList.find((x) => String(x.id) === String(id));
    if (!it) return;
    pickItem = it;
    const input = $('#pickItemInput');
    if (input) input.value = it.name;
    hideItemList();
    updatePickPrice();
  }

  function clearPick() {
    pickItem = null;
    pickQty = 1;
    comboActive = -1;
    comboMatches = [];
    const input = $('#pickItemInput');
    if (input) {
      input.value = '';
      input.focus();
    }
    updatePickPrice();
    renderItemList('');
    renderBill();
  }

  function highlightCombo(delta) {
    if (!comboMatches.length) return;
    comboActive = (comboActive + delta + comboMatches.length) % comboMatches.length;
    const list = $('#pickItemList');
    if (!list) return;
    list.querySelectorAll('.combo-opt').forEach((el, i) => el.classList.toggle('active', i === comboActive));
    const active = list.querySelector('.combo-opt.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  function updatePickPrice() {
    const qtyEl = $('#pickQty');
    const priceEl = $('#pickPrice');
    const unitEl = $('#pickUnitPrice');
    const warnEl = $('#pickPriceWarn');
    const addBtn = $('#btnAdd');
    if (qtyEl) qtyEl.value = pickQty;

    const valid = !!pickItem && pickItem.priceValid;
    const unit = valid ? pickItem.price : 0;
    const packTotal = unit * pickQty;

    if (unitEl) unitEl.textContent = valid ? money(unit) : '—';
    if (priceEl) priceEl.textContent = money(packTotal);

    if (warnEl) {
      if (!pickItem) { warnEl.hidden = true; }
      else if (!pickItem.priceValid) {
        warnEl.hidden = false;
        warnEl.textContent = 'This item has no valid "item price" in the Item collection. Set one before adding it to an order.';
      } else { warnEl.hidden = true; }
    }
    if (addBtn) addBtn.disabled = !(pickItem && pickItem.priceValid && pickQty > 0);
  }

  /* ---------- Order / Pack mapping ---------- */
  function mapOrder(d) {
    const x = d.data() || {};
    const w = field(x, 'Order walkin');
    if (!(w === false || String(w).trim().toLowerCase() === 'false')) return null;
    const raw = String(field(x, 'Status') == null ? '' : field(x, 'Status')).trim();
    const key = raw.toLowerCase();
    const known = ['pending', 'processing', 'completed'].includes(key);
    return {
      id: d.id,
      no: formatOrderNo(d.id),
      customer: String(field(x, 'Customer Name') == null ? '' : field(x, 'Customer Name')).trim(),
      phone: String(field(x, 'Customer phone', 'Phone', 'Phone number', 'Contact', 'Mobile') || '').trim(),
      at: toDate(field(x, 'Date and time')),
      status: known ? key : 'unknown',
      label: known ? STATUS[key] : (raw || STATUS.unknown),
      total: toNum(field(x, 'Total order cost')),
    };
  }

  function refreshToday() {
    orders = [...allOrders];
    orders.sort((a, b) => {
      const aDone = a.status === 'completed';
      const bDone = b.status === 'completed';
      if (aDone !== bDone) return aDone ? 1 : -1;
      return (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0) || (a.id < b.id ? 1 : -1);
    });
    if (selected && !findOrder(selected)) selected = null;
    watchPacks(orders.map((o) => o.id));
    renderOrders(); renderDetail();
  }

  async function ensureCounterInitialized() {
    await loadFS();
    const counterRef = FS.doc(FS.db, 'Counters', 'orders');
    const counterSnap = await FS.getDoc(counterRef);
    if (!counterSnap.exists()) {
      let maxExisting = 0;
      try {
        const orderSnap = await FS.getDocs(FS.collection(FS.db, 'Order'));
        orderSnap.forEach((d) => { if (/^\d+$/.test(d.id)) maxExisting = Math.max(maxExisting, parseInt(d.id, 10)); });
      } catch (e) {}
      allOrders.forEach((o) => { if (/^\d+$/.test(o.id)) maxExisting = Math.max(maxExisting, parseInt(o.id, 10)); });
      await FS.setDoc(counterRef, { lastNumber: maxExisting }, { merge: true });
    }
  }

  async function createOrderDocument(customerName) {
    await loadFS();
    await ensureCounterInitialized();
    const db = FS.db;
    const counterRef = FS.doc(db, 'Counters', 'orders');
    let newId = '';
    await FS.runTransaction(db, async (tx) => {
      const snap = await tx.get(counterRef);
      const current = snap.exists() ? Number(snap.data().lastNumber || 0) : 0;
      const nextNum = current + 1;
      newId = String(nextNum).padStart(8, '0');
      const orderRef = FS.doc(db, 'Order', newId);
      tx.set(orderRef, {
        'Order walkin': true,
        'Status': 'Processing',
        'Date and time': FS.serverTimestamp(),
        'Staff no': FS.doc(db, 'Staff', user.id),
        'Customer Name': customerName || 'Not mentioned',
        'Total order cost': '0',
        'Balance given': '0',
        'discount': 'none',
        'after discount price': 'none',
        'payment method': '',
      });
      tx.set(counterRef, { lastNumber: nextNum }, { merge: true });
    });
    return newId;
  }

  async function startOrders() {
    ordersState = 'loading'; renderOrders();
    const slow = setTimeout(() => {
      if (ordersState !== 'loading') return;
      ordersState = 'error'; ordersErr = 'Still cannot reach Firebase. Check the internet connection.'; renderOrders();
    }, 12000);
    try {
      await loadFS();
      const db = FS.db;
      const q = FS.query(FS.collection(db, 'Order'), FS.where(new FS.FieldPath('Order walkin'), '==', false));
      FS.onSnapshot(q, (snap) => {
        if (snap.metadata && snap.metadata.fromCache && snap.empty && ordersState === 'loading') return;
        clearTimeout(slow);
        const list = [];
        snap.forEach((d) => { const o = mapOrder(d); if (o) list.push(o); });
        allOrders = list; ordersState = 'ready'; ordersErr = '';
        refreshToday();
      }, (err) => {
        clearTimeout(slow);
        ordersState = 'error'; ordersErr = friendlyError(err); renderOrders(); renderDetail();
      });
    } catch (err) {
      clearTimeout(slow);
      ordersState = 'error'; ordersErr = 'Firebase could not be loaded. ' + friendlyError(err); renderOrders(); renderDetail();
    }
  }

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
        packError = 'Item counts could not be loaded. ' + friendlyError(err); renderOrders(); renderDetail();
      }));
    }
  }

  function resolveItems(orderIds) {
    orderIds.forEach((oid) => (packsByOrder.get(oid) || []).forEach((p) => {
      const v = field(p.data, 'Item No');
      if (!v || v.type !== 'document' || !v.path || itemCache.has(v.path)) return;
      itemCache.set(v.path, null);
      FS.getDoc(v).then((s) => {
        if (!s.exists()) return;
        const x = s.data() || {};
        itemCache.set(v.path, {
          name: String(field(x, 'Item name', 'Name', 'Item') || '').trim(),
          price: toNum(field(x, 'item price', 'Item price', 'Price', 'Unit price')),
        });
        renderDetail();
      }).catch(() => {});
    }));
  }

  const itemCount = (id) => (packsByOrder.get(id) || []).reduce((s, p) => s + toNum(field(p.data, 'Quantity')), 0);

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
    else if (!orders.length) html = '<div class="empty" role="status">No online orders. New orders will appear here automatically.</div>';
    else html = (err ? `<div class="theft ord-msg" role="alert">${esc(err)}</div>` : '') + orders.map(orderCard).join('');
    list.innerHTML = html;
    list.scrollTop = keep;
  }

  function renderDetail() {
    const box = $('#orderDetail'), o = findOrder(selected);
    if (!o) { box.innerHTML = '<h2>Order details</h2><div class="empty">Select an online order on the right to see what was ordered.</div>'; return; }
    const loaded = packsLoaded.has(o.id), lines = orderLines(o);
    const name = o.customer ? esc(o.customer) : '<span class="noname">Not mentioned</span>';
    const meta = [o.phone ? esc(o.phone) : '', fmtDT(o.at), money(o.total)].filter(Boolean).join(' · ');
    box.innerHTML = `
      <div class="od-head">
        <div><h2>${esc(o.no)} · ${name}</h2><span class="muted">${meta}</span> <span class="tag ${o.status}">${esc(o.label)}</span></div>
        <div style="display:flex; gap:10px;">
            <button type="button" class="btn" data-act="clear">Clear bill</button>
            <button type="button" class="btn sky" data-act="fulfil" ${o.status === 'completed' || !loaded || !lines.length ? 'disabled' : ''}>Fulfil this order</button>
        </div>
      </div>
      ${!loaded ? '<div class="empty" role="status">Loading items…</div>'
        : !lines.length ? '<div class="empty">No pack items were found for this order.</div>'
        : `<div class="cards">${lines.map((l) => `<div class="icard"><b>${esc(l.name)}</b><span>${fmtQty(l.qty)} × ${money(l.unit)}</span><span class="sum">${money(l.amount)}</span></div>`).join('')}</div>`}
      ${lines.some((l) => l.est) ? '<div class="muted" style="margin-top:.7rem">Pack prices are not stored in the database, so the order total was shared between the items by quantity.</div>' : ''}`;
  }

  /* ---------- Bill rendering ---------- */
  const billDateText = () => fmtDT(bill.ref ? bill.at : Date.now());

  function syncCustomerInput() {
    const row = $('#customerNameRow');
    const input = $('#customerName');
    if (!row || !input) return;
    if (isOnlineBill()) row.hidden = true;
    else {
      row.hidden = false;
      if (document.activeElement !== input) input.value = bill.customer || '';
    }
  }

  function renderBill() {
    const billNoEl = $('#billNo');
    const billRefEl = $('#billRef');
    const billDateEl = $('#billDate');
    const billStatusEl = $('#billStatus');
    if (billNoEl) billNoEl.textContent = bill.no || '…';
    if (billRefEl) billRefEl.textContent = bill.ref || (bill.err ? 'Bill number not loaded: ' + bill.err : 'Walk-in bill');
    if (billDateEl) billDateEl.textContent = billDateText();
    const st = billStatus();
    if (billStatusEl) { billStatusEl.className = 'tag ' + st; billStatusEl.textContent = STATUS[st]; }
    syncCustomerInput();
    const lineBody = $('#lineBody');
    if (lineBody) {
      lineBody.innerHTML = bill.lines.length ? bill.lines.map((l, i) => {
        const m = lineItem(l.id);
        return `<tr><td>${esc(m.name)}</td><td class="r">${money(m.price)}</td>
          <td class="r"><div class="stp"><button type="button" data-line="${i}" data-d="-1" aria-label="Decrease">−</button><input type="number" min="1" value="${l.qty}" data-qty="${i}" aria-label="Quantity"><button type="button" data-line="${i}" data-d="1" aria-label="Increase">+</button></div></td>
          <td class="r"><b>${money(m.price * l.qty)}</b></td>
          <td><button type="button" class="x" data-rm="${i}" aria-label="Remove item">×</button></td></tr>`;
      }).join('') : '<tr><td colspan="5"><div class="empty">No items yet. Pick an item above or fulfil an online order.</div></td></tr>';
    }
    renderTotals();
  }

  function renderTotals() {
    const tSub = $('#tSub'), tTotal = $('#tTotal'), statusEl = $('#billStatus');
    if (tSub) tSub.textContent = money(subtotal());
    if (tTotal) tTotal.textContent = money(total());
    const has = bill.lines.length > 0;
    const st = billStatus();
    if (statusEl) { statusEl.className = 'tag ' + st; statusEl.textContent = STATUS[st]; }
    renderPay();
    const btnPreview = $('#btnPreview'), btnClear = $('#btnClear');
    if (btnPreview) btnPreview.disabled = !(has && payOK());
    if (btnClear) btnClear.disabled = !has && !bill.ref;
  }

  function renderPay() {
    document.querySelectorAll('[data-pay]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.pay === pay.method));
    const pTotal = $('#pTotal'), pMethod = $('#pMethod'), pRecv = $('#pRecv'), pBal = $('#pBal'), btnEditCash = $('#btnEditCash'), hint = $('#payHint');
    if (pTotal) pTotal.textContent = money(total());
    if (pMethod) pMethod.textContent = METHODS[pay.method] || 'Not selected';
    if (pRecv) pRecv.textContent = money(received());
    if (pBal) pBal.textContent = money(balance());
    if (btnEditCash) btnEditCash.hidden = pay.method !== 'cash';
    if (!hint) return;
    hint.className = 'pay-hint';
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
    bill = { no: '', ref: '', orderId: '', at: null, lines: [], discount: 0, state: '', customer: '' };
    pay = { method: '', received: 0, cashSet: false };
    const d = $('#discount'); if (d) d.value = '';
    const input = $('#customerName'); if (input) input.value = '';
    renderBill();
  }

  function addLine(id, qty, meta) {
    const m = item(id); if (!m) return;
    const ex = bill.lines.find((l) => String(l.id) === String(m.id));
    if (ex) {
      ex.qty += qty;
      if (meta) Object.assign(ex, meta);
    } else {
      bill.lines.push(Object.assign({ id: m.id, qty }, meta || {}));
    }
  }

  /* ---------- Receipt + share text ---------- */
  function receiptHTML() {
    const d = bill.ref && bill.at ? bill.at : new Date();
    return `<div class="receipt">
      <h3>Y.M POLYTHENE</h3><div class="c">Thank you for your purchase</div><hr>
      <div class="rw"><span>Bill No</span><span>${esc(bill.no)}</span></div>
      ${bill.ref ? `<div class="rw"><span>Online order</span><span>${esc(bill.ref)}</span></div>` : ''}
      <div class="rw"><span>Customer</span><span>${esc(customerDisplay())}</span></div>
      <div class="rw"><span>Date</span><span>${d.toLocaleDateString('en-GB')} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span></div>
      <div class="rw"><span>Issued by</span><span>${esc(user.name)}</span></div><hr>
      ${bill.lines.map((l) => { const m = lineItem(l.id); return `<div class="it">${esc(m.name)}<div class="rw"><span>${l.qty} × ${m.price.toFixed(2)}</span><span>${(m.price * l.qty).toFixed(2)}</span></div></div>`; }).join('')}<hr>
      <div class="rw"><span>Total Amount</span><span>${subtotal().toFixed(2)}</span></div>
      <div class="rw"><span>Discount</span><span>-${discount().toFixed(2)}</span></div>
      <div class="rw big"><span>FINAL BILL</span><span>Rs. ${total().toFixed(2)}</span></div><hr>
      <div class="rw"><span>Payment Method</span><span>${METHODS[pay.method] || ''}</span></div>
      <div class="rw"><span>Amount Received</span><span>${received().toFixed(2)}</span></div>
      <div class="rw big"><span>Balance to Return</span><span>${balance().toFixed(2)}</span></div><hr>
      <div class="c">Goods once sold cannot be returned</div></div>`;
  }

  function buildShareText() {
    const d = bill.ref && bill.at ? bill.at : new Date();
    const lines = bill.lines.map((l) => {
      const m = lineItem(l.id);
      return `${m.name}  ${l.qty} x ${m.price.toFixed(2)} = ${(m.price * l.qty).toFixed(2)}`;
    });
    return [
      'Y.M POLYTHENE',
      `Bill No: ${bill.no}`,
      bill.ref ? `Online order: ${bill.ref}` : '',
      `Customer: ${customerDisplay()}`,
      `Date: ${d.toLocaleDateString('en-GB')} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`,
      `Issued by: ${user.name}`,
      '------------------------------',
      ...lines,
      '------------------------------',
      `Total Amount: Rs. ${subtotal().toFixed(2)}`,
      `Discount: Rs. ${discount().toFixed(2)}`,
      `FINAL BILL: Rs. ${total().toFixed(2)}`,
      `Payment Method: ${METHODS[pay.method] || ''}`,
      `Amount Received: Rs. ${received().toFixed(2)}`,
      `Balance to Return: Rs. ${balance().toFixed(2)}`,
      'Goods once sold cannot be returned',
      'Thank you for your purchase!',
    ].filter(Boolean).join('\n');
  }

  /* ---------- SAVE: create/UPDATE single Pack + link to Order + recalc totals ---------- */
  async function recalcOrderTotals(orderDocId) {
    await loadFS();
    const db = FS.db;
    const orderRef = FS.doc(db, 'Order', orderDocId);
    const packsSnap = await FS.getDocs(
      FS.query(FS.collection(db, 'Pack'), FS.where(new FS.FieldPath('Order No'), '==', orderRef))
    );
    let totalCost = 0;
    packsSnap.forEach((d) => { totalCost += toNum(field(d.data() || {}, 'Total pack item price')); });
    const orderSnap = await FS.getDoc(orderRef);
    const oData = orderSnap.exists() ? (orderSnap.data() || {}) : {};
    const paid = toNum(field(oData, 'Paid amount user'));
    const balGiven = Math.max(0, paid - totalCost);
    await FS.setDoc(orderRef, {
      'Total order cost': String(totalCost),
      'Balance given': String(balGiven),
    }, { merge: true });
    return totalCost;
  }

  async function findExistingPack(orderRef, itemDocRef) {
    await loadFS();
    const packsSnap = await FS.getDocs(
      FS.query(FS.collection(FS.db, 'Pack'), FS.where(new FS.FieldPath('Order No'), '==', orderRef))
    );
    let found = null;
    packsSnap.forEach((d) => {
      if (found) return;
      const v = field(d.data() || {}, 'Item No');
      const id = refId(v);
      if (id && itemDocRef && id === String(itemDocRef.id)) {
        found = { id: d.id, data: d.data() || {} };
      }
    });
    return found;
  }

  async function addOrUpdatePackAndLink(orderDocId, itemDocRef, addQty, unitPrice) {
    await loadFS();
    const db = FS.db;
    const orderRef = FS.doc(db, 'Order', orderDocId);

    const existing = await findExistingPack(orderRef, itemDocRef);
    let packId = '';
    if (existing) {
      const prevQty = toNum(field(existing.data, 'Quantity'));
      const newQty = prevQty + addQty;
      const newTotal = unitPrice * newQty;
      await FS.updateDoc(FS.doc(db, 'Pack', existing.id), {
        'Quantity': String(newQty),
        'Total pack item price ': String(newTotal),
      });
      packId = existing.id;
    } else {
      const packRef = FS.doc(FS.collection(db, 'Pack'));
      await FS.setDoc(packRef, {
        'Item No': itemDocRef,
        'Order No': orderRef,
        'Quantity': String(addQty),
        'Total pack item price ': String(unitPrice * addQty),
      });
      const orderSnap = await FS.getDoc(orderRef);
      const oData = orderSnap.exists() ? (orderSnap.data() || {}) : {};
      const existingPacks = field(oData, 'Pack no');
      await FS.setDoc(orderRef, {
        'Pack no': Array.isArray(existingPacks) ? FS.arrayUnion(packRef) : packRef,
      }, { merge: true });
      packId = packRef.id;
    }

    await recalcOrderTotals(orderDocId);
    return packId;
  }

  async function updatePackAndOrder(line) {
    if (!line.packId || !bill.orderId) return;
    await loadFS();
    const db = FS.db;
    const packRef = FS.doc(db, 'Pack', line.packId);
    const m = lineItem(line.id);
    const packTotal = m.price * line.qty;
    await FS.updateDoc(packRef, {
      'Quantity': String(line.qty),
      'Total pack item price ': String(packTotal),
    });
    await recalcOrderTotals(bill.orderId);
  }

  async function deletePack(line) {
    if (!line.packId) return;
    await loadFS();
    const db = FS.db;
    const packRef = FS.doc(db, 'Pack', line.packId);
    await FS.deleteDoc(packRef);
    if (bill.orderId) {
      const orderRef = FS.doc(db, 'Order', bill.orderId);
      try {
        await FS.setDoc(orderRef, { 'Pack no': FS.arrayRemove(packRef) }, { merge: true });
      } catch (e) {}
      await recalcOrderTotals(bill.orderId);
    }
  }

  /* ---------- NEW ITEM ID: 001, 002, 003... (permanent Counters/items) ---------- */
  async function createItemDocumentWithNextId(name, price) {
    await loadFS();
    const db = FS.db;
    const counterRef = FS.doc(db, 'Counters', 'items');
    const counterSnap = await FS.getDoc(counterRef);

    if (!counterSnap.exists()) {
      let maxExisting = 0;
      try {
        const itemsSnap = await FS.getDocs(FS.collection(db, 'Item'));
        itemsSnap.forEach((d) => {
          if (/^\d+$/.test(d.id)) {
            const n = parseInt(d.id, 10);
            if (isFinite(n)) maxExisting = Math.max(maxExisting, n);
          }
        });
      } catch (e) {}
      await FS.setDoc(counterRef, { lastNumber: maxExisting }, { merge: true });
    }

    let newId = '';
    await FS.runTransaction(db, async (tx) => {
      const snap = await tx.get(counterRef);
      let current = snap.exists() ? Number(snap.data().lastNumber || 0) : 0;
      let candidate = current + 1;
      let itemSnap = null;
      do {
        const candId = String(candidate).padStart(3, '0');
        itemSnap = await tx.get(FS.doc(db, 'Item', candId));
        if (!itemSnap.exists()) {
          newId = candId;
          break;
        }
        candidate++;
      } while (candidate < current + 1000);

      if (!newId) throw new Error('No free item number could be found.');
      const newItemRef = FS.doc(db, 'Item', newId);
      tx.set(newItemRef, {
        'Item name': name,
        'item price': String(price),
      });
      tx.set(counterRef, { lastNumber: candidate }, { merge: true });
    });

    return newId;
  }

  /* ---------- Combobox event wiring (type + select dropdown + clear) ---------- */
  function wireCombobox() {
    const input = $('#pickItemInput');
    const list = $('#pickItemList');
    const clearBtn = $('#pickClear');
    if (!input || !list) return;

    input.addEventListener('focus', () => {
      renderItemList(input.value);
    });
    input.addEventListener('click', () => {
      renderItemList(input.value);
    });

    input.addEventListener('input', () => {
      pickItem = null;
      comboActive = -1;
      updatePickPrice();
      renderItemList(input.value);
    });

    if (clearBtn) {
      clearBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        clearPick();
      });
      clearBtn.addEventListener('click', (e) => {
        e.preventDefault();
        clearPick();
      });
    }

    list.addEventListener('mousedown', (e) => {
      const btn = e.target.closest('[data-item-id]');
      if (!btn) return;
      e.preventDefault();
      selectItemById(btn.dataset.itemId);
    });

    input.addEventListener('blur', () => {
      setTimeout(() => {
        if (!list.contains(document.activeElement)) hideItemList();
      }, 120);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (list.hidden) renderItemList(input.value);
        highlightCombo(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.hidden) renderItemList(input.value);
        highlightCombo(-1);
      } else if (e.key === 'Escape') {
        hideItemList();
      } else if (e.key === 'Enter') {
        if (!list.hidden) {
          e.preventDefault();
          if (comboActive >= 0 && comboMatches[comboActive]) {
            selectItemById(comboMatches[comboActive].id);
          } else {
            const first = list.querySelector('[data-item-id]');
            if (first) selectItemById(first.dataset.itemId);
          }
        }
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!$('#dashboard')) return;
    if (!user.id) return;

    const issuerName = $('#issuerName'); if (issuerName) issuerName.textContent = user.name;
    setInterval(() => { const bd = $('#billDate'); if (bd) bd.textContent = billDateText(); }, 30000);

    const customerInput = $('#customerName');
    if (customerInput) {
      customerInput.addEventListener('input', () => {
        if (!isOnlineBill()) bill.customer = customerInput.value;
      });
    }

    const orderList = $('#orderList');
    if (orderList) {
      orderList.addEventListener('click', (e) => {
        const b = e.target.closest('[data-order]'); if (!b) return;
        const oid = b.dataset.order;
        const order = findOrder(oid);

        if (order && order.status === 'completed') {
          const cNo = $('#compOrderNo'), cCust = $('#compCustomer'), cTot = $('#compTotal'), cDate = $('#compDate'), dlg = $('#dlgCompleted');
          if (cNo) cNo.textContent = order.no;
          if (cCust) cCust.textContent = order.customer || 'Not mentioned';
          if (cTot) cTot.textContent = money(order.total);
          if (cDate) cDate.textContent = fmtDT(order.at);
          if (dlg) dlg.showModal();
          return;
        }

        selected = oid; renderOrders(); renderDetail();
        const detail = $('#orderDetail');
        if (detail) detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }

    const orderDetail = $('#orderDetail');
    if (orderDetail) {
      orderDetail.addEventListener('click', (e) => {
        if (e.target.closest('[data-act="clear"]')) {
          resetBill(); selected = null; renderOrders(); renderDetail(); return;
        }
        if (!e.target.closest('[data-act="fulfil"]')) return;
        const o = findOrder(selected); if (!o) return;
        const lines = orderLines(o);
        if (!lines.length) return toast('No pack items found for this order');
        bill.lines = [];
        lines.forEach((l) => { extra.set(l.key, { id: l.key, name: l.name, price: l.unit }); addLine(l.key, l.qty); });
        bill.ref = o.no; bill.state = 'processing';
        bill.orderId = o.id; bill.no = billNoFor(o.id); bill.at = o.at;
        bill.customer = o.customer || '';
        renderBill(); toast(o.no + ' loaded into the bill');
        const billBox = $('#billBox');
        if (billBox) billBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    /* ---------- Picker wiring ---------- */
    wireCombobox();

    const pickQtyEl = $('#pickQty');
    if (pickQtyEl) pickQtyEl.addEventListener('input', (e) => { pickQty = clampQty(e.target.value); updatePickPrice(); });
    const pickMinusEl = $('#pickMinus');
    if (pickMinusEl) pickMinusEl.addEventListener('click', () => { pickQty = clampQty(pickQty - 1); updatePickPrice(); });
    const pickPlusEl = $('#pickPlus');
    if (pickPlusEl) pickPlusEl.addEventListener('click', () => { pickQty++; updatePickPrice(); });

    const btnAdd = $('#btnAdd');
    if (btnAdd) {
      btnAdd.addEventListener('click', () => {
        if (!pickItem) return toast('Select an item first');
        if (!pickItem.priceValid) return toast('This item has no valid price in the Item collection');
        if (!(pickQty > 0)) return toast('Quantity must be greater than 0');

        const chosen = pickItem;
        const qty = clampQty(pickQty);
        const lineId = 'itm-' + chosen.id;
        extra.set(lineId, { id: lineId, name: chosen.name, price: chosen.price });

        const ex = bill.lines.find((l) => String(l.id) === String(lineId));
        let targetLine;
        if (ex) {
          ex.qty += qty;
          targetLine = ex;
        } else {
          targetLine = { id: lineId, qty, itemDocId: chosen.id, itemDocRef: chosen.ref, packId: '' };
          bill.lines.push(targetLine);
        }

        pickQty = 1;
        const input = $('#pickItemInput');
        if (input) input.value = '';
        pickItem = null;
        hideItemList();
        updatePickPrice();
        renderBill();
        toast('Added to bill');

        const itemRef = chosen.ref;
        const unitPrice = chosen.price;
        enqueue(async () => {
          if (!bill.orderId) {
            const id = await createOrderDocument(bill.customer || 'Not mentioned');
            if (!bill.orderId) {
              bill.orderId = id;
              bill.no = billNoFor(id);
              renderBill();
            }
          }
          const orderIdAtAdd = bill.orderId;
          if (itemRef && orderIdAtAdd) {
            const packId = await addOrUpdatePackAndLink(orderIdAtAdd, itemRef, qty, unitPrice);
            targetLine.packId = packId;
          }
        });
      });
    }

    /* ---------- BILL TABLE QUANTITY / AMOUNT EDITING ---------- */
    const lineBody = $('#lineBody');
    if (lineBody) {
      lineBody.addEventListener('click', (e) => {
        const step = e.target.closest('[data-line]');
        const rm = e.target.closest('[data-rm]');
        if (step) {
          const idx = +step.dataset.line;
          const line = bill.lines[idx];
          if (!line) return;
          line.qty = clampQty(line.qty + (+step.dataset.d));
          renderBill();
          enqueue(() => updatePackAndOrder(line));
          return;
        }
        if (rm) {
          const idx = +rm.dataset.rm;
          const line = bill.lines[idx];
          if (line) {
            bill.lines.splice(idx, 1);
            renderBill();
            enqueue(() => deletePack(line));
          }
        }
      });

      lineBody.addEventListener('change', (e) => {
        const input = e.target.closest('[data-qty]');
        if (!input) return;
        const idx = +input.dataset.qty;
        const line = bill.lines[idx];
        if (!line) return;
        line.qty = clampQty(input.value);
        renderBill();
        enqueue(() => updatePackAndOrder(line));
      });
    }

    const discountEl = $('#discount');
    if (discountEl) {
      discountEl.addEventListener('input', (e) => {
        bill.discount = Math.max(0, +e.target.value || 0);
        renderTotals();
      });
    }

    const btnClear = $('#btnClear');
    if (btnClear) btnClear.addEventListener('click', () => { resetBill(); });

    /* ---------- New menu item ---------- */
    let tick = null;
    let savingItem = false;
    const lockLeft = () => {
      const until = +store.get('ym_pin_lock') || 0;
      if (until && until <= Date.now()) { store.del('ym_pin_lock'); store.del('ym_pin_fails'); return 0; }
      return Math.max(0, until - Date.now());
    };
    const mmss = (ms) => { const s = Math.ceil(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
    function pinState(alertMsg) {
      const left = lockLeft(), box = $('#pinAlert');
      const pinIn = $('#pinIn'), pinGo = $('#pinGo');
      if (pinIn) pinIn.disabled = left > 0;
      if (pinGo) pinGo.disabled = left > 0;
      if (box) {
        if (left > 0) {
          box.hidden = false;
          box.innerHTML = '<b>Theft alert: too many wrong PINs.</b><br>Adding items is locked. Try again in <b>' + mmss(left) + '</b>.';
        } else if (alertMsg) { box.hidden = false; box.innerHTML = alertMsg; }
        else box.hidden = true;
      }
      clearInterval(tick);
      if (left > 0) tick = setInterval(() => {
        const dlg = $('#dlgItem');
        if (!dlg || !dlg.open) return clearInterval(tick);
        if (!lockLeft()) { clearInterval(tick); pinState(); } else pinState();
      }, 1000);
    }
    const btnNewItem = $('#btnNewItem');
    if (btnNewItem) {
      btnNewItem.addEventListener('click', () => {
        const pf = $('#pinForm'), nf = $('#newItemForm'), dlg = $('#dlgItem');
        if (pf) pf.reset();
        if (nf) nf.reset();
        if (pf) pf.hidden = false;
        if (nf) nf.hidden = true;
        pinState();
        if (dlg) dlg.showModal();
        const pinIn = $('#pinIn');
        if (pinIn && !lockLeft()) pinIn.focus();
      });
    }
    const pinForm = $('#pinForm');
    if (pinForm) {
      pinForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (lockLeft()) return pinState();
        const pinIn = $('#pinIn');
        if (pinIn && pinIn.value === OWNER_PIN) {
          store.del('ym_pin_fails');
          const pf = $('#pinForm'), nf = $('#newItemForm'), niName = $('#niName');
          if (pf) pf.hidden = true;
          if (nf) nf.hidden = false;
          if (niName) niName.focus();
          return;
        }
        const fails = (+store.get('ym_pin_fails') || 0) + 1;
        store.set('ym_pin_fails', fails);
        if (pinIn) pinIn.value = '';
        if (fails >= MAX_TRIES) { store.set('ym_pin_lock', Date.now() + LOCK_MS); pinState(); }
        else pinState('<b>Theft alert: wrong owner PIN.</b> Attempt ' + fails + ' of ' + MAX_TRIES + '. The account will be locked for 1 hour after the last attempt.');
      });
    }
    const newItemForm = $('#newItemForm');
    if (newItemForm) {
      newItemForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (savingItem) return;
        const dlg = $('#dlgItem');
        if (lockLeft()) { if (dlg) dlg.close(); return; }

        const nameEl = $('#niName'), priceEl = $('#niPrice');
        const name = nameEl ? nameEl.value.trim() : '';
        const price = priceEl ? +priceEl.value : NaN;
        if (!name || !(price >= 0)) return;

        savingItem = true;
        const saveBtn = newItemForm.querySelector('button[type="submit"]');
        const prevLabel = saveBtn ? saveBtn.textContent : '';
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

        try {
          const newId = await createItemDocumentWithNextId(name, price);
          if (dlg) dlg.close();
          toast('Added "' + name + '" as Item ' + newId);
          setTimeout(() => selectItemById(newId), 350);
        } catch (err) {
          toast('Could not save item: ' + friendlyError(err));
        } finally {
          savingItem = false;
          if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = prevLabel || 'Save item'; }
        }
      });
    }

    /* ---------- Payment ---------- */
    document.querySelectorAll('[data-pay]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.pay === 'cash') return openCash();
      pay = { method: b.dataset.pay, received: 0, cashSet: false }; renderPay(); renderTotals();
    }));

    function openCash() {
      if (!bill.lines.length) return toast('Add items to the bill first');
      const ct = $('#cashTotal'), ci = $('#cashIn'), dlg = $('#dlgCash');
      if (ct) ct.textContent = money(total());
      if (ci) ci.value = pay.method === 'cash' && pay.cashSet ? pay.received : '';
      cashCheck();
      if (dlg) dlg.showModal();
      if (ci) ci.focus();
    }
    function cashCheck() {
      const ci = $('#cashIn'), cb = $('#cashBal'), okBtn = $('#cashOk'), err = $('#cashErr');
      const v = ci && ci.value !== '' ? +ci.value : NaN, short = total() - v;
      const ok = !isNaN(v) && v >= 0 && short <= 1e-9;
      if (cb) cb.textContent = money(ok ? v - total() : 0);
      if (okBtn) okBtn.disabled = !ok;
      if (err) {
        err.hidden = isNaN(v) || ok;
        if (!err.hidden) err.textContent = 'Cash received is less than the final bill amount. Short by ' + money(short) + '.';
      }
    }
    const cashIn = $('#cashIn');
    if (cashIn) cashIn.addEventListener('input', cashCheck);
    const cashExact = $('#cashExact');
    if (cashExact) cashExact.addEventListener('click', () => { if (cashIn) cashIn.value = total().toFixed(2); cashCheck(); });
    const btnEditCash = $('#btnEditCash');
    if (btnEditCash) btnEditCash.addEventListener('click', openCash);
    const cashForm = $('#cashForm');
    if (cashForm) {
      cashForm.addEventListener('submit', (e) => {
        e.preventDefault(); cashCheck();
        const okBtn = $('#cashOk');
        if (okBtn && okBtn.disabled) return;
        pay = { method: 'cash', received: +($('#cashIn') ? $('#cashIn').value : 0), cashSet: true };
        const dlg = $('#dlgCash'); if (dlg) dlg.close();
        renderTotals();
      });
    }

    /* ---------- Bill preview ---------- */
    let isPrintingFromPreview = false;

    const btnPreview = $('#btnPreview');
    if (btnPreview) {
      btnPreview.addEventListener('click', async () => {
        if (!payOK()) return toast('Complete the payment first');
        try { await syncChain; } catch (e) { console.warn(e); }
        if (!bill.orderId) {
          try {
            const id = await createOrderDocument(bill.customer || 'Not mentioned');
            bill.orderId = id;
            bill.no = billNoFor(id);
            renderBill();
          } catch (err) {
            return toast('Could not create order: ' + friendlyError(err));
          }
        }
        const pp = $('#previewPaper'), dlg = $('#dlgPreview');
        if (pp) pp.innerHTML = receiptHTML();
        if (dlg) dlg.showModal();
      });
    }

    const ignoreBtn = $('#btnIgnoreBill');
    if (ignoreBtn) {
      ignoreBtn.addEventListener('click', () => {
        const c = $('#dlgNoBillConfirm'), p = $('#dlgPreview');
        if (c) c.close();
        if (p) p.close();
        resetBill();
        toast('Bill ignored and cleared');
      });
    }

    const btnShareBill = $('#btnShareBill');
    if (btnShareBill) {
      btnShareBill.addEventListener('click', async () => {
        const text = buildShareText();
        if (navigator.share) {
          try {
            await navigator.share({ title: 'Y.M Polythene Bill ' + bill.no, text });
            toast('Bill shared');
            return;
          } catch (err) { if (err && err.name === 'AbortError') return; }
        }
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            toast('Bill copied to clipboard');
            return;
          }
        } catch (e) {}
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed'; ta.style.left = '-9999px';
        document.body.appendChild(ta); ta.select();
        try {
          const ok = document.execCommand('copy');
          if (ok) toast('Bill copied to clipboard');
          else window.prompt('Copy the bill text below:', text);
        } catch (e2) { window.prompt('Copy the bill text below:', text); }
        document.body.removeChild(ta);
      });
    }

    const btnPreviewBack = $('#btnPreviewBack');
    if (btnPreviewBack) btnPreviewBack.addEventListener('click', () => { const p = $('#dlgPreview'), c = $('#dlgNoBillConfirm'); if (p) p.close(); if (c) c.showModal(); });
    const noBillCancel = $('#noBillCancel');
    if (noBillCancel) noBillCancel.addEventListener('click', () => { const c = $('#dlgNoBillConfirm'), p = $('#dlgPreview'); if (c) c.close(); if (p) p.showModal(); });
    const noBillConfirm = $('#noBillConfirm');
    if (noBillConfirm) {
      noBillConfirm.addEventListener('click', () => {
        const c = $('#dlgNoBillConfirm'), p = $('#dlgPreview');
        if (c) c.close();
        if (p) p.close();
        resetBill();
        toast('Bill closed without printing');
      });
    }

    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => {
      const p = b.closest('#dlgPreview');
      if (p) { const pdlg = $('#dlgPreview'), c = $('#dlgNoBillConfirm'); if (pdlg) pdlg.close(); if (c) c.showModal(); }
      else { const d = b.closest('dialog'); if (d) d.close(); }
    }));

    /* ---------- PRINT: fills printArea, hides modal, prints, then finalizes order ---------- */
    const btnPrint = $('#btnPrint');
    if (btnPrint) {
      btnPrint.addEventListener('click', () => {
        if (!payOK()) return toast('Cash received is less than the final bill amount');

        const pa = $('#printArea');
        if (pa) pa.innerHTML = receiptHTML();

        const dlg = $('#dlgPreview');
        if (dlg && dlg.open) dlg.close();

        isPrintingFromPreview = true;
        document.body.classList.add('printing');

        requestAnimationFrame(() => {
          setTimeout(() => window.print(), 50);
        });
      });
    }

    window.addEventListener('afterprint', async () => {
      if (!isPrintingFromPreview) return;
      isPrintingFromPreview = false;
      document.body.classList.remove('printing');

      try { await syncChain; } catch (e) { console.warn('syncChain failed:', e); }

      if (bill.orderId) {
        try {
          await loadFS();
          const db = FS.db;
          const orderRef = FS.doc(db, 'Order', bill.orderId);
          const update = {
            'Status': 'Completed',
            'Total order cost': String(subtotal()),
            'discount': discount() > 0 ? String(discount()) : 'none',
            'after discount price': discount() > 0 ? String(total()) : 'none',
            'payment method': METHODS[pay.method] || pay.method || '',
            'Paid amount user': String(received()),
            'Balance given': String(balance()),
          };
          await FS.setDoc(orderRef, update, { merge: true });
        } catch (err) {
          toast('Order could not be finalized: ' + friendlyError(err));
        }
      }

      resetBill();
    });

    /* ---------- Confirm bill (save without printing) ---------- */
    const btnConfirmBill = $('#btnConfirmBill');
    if (btnConfirmBill) {
      btnConfirmBill.addEventListener('click', async () => {
        if (!bill.lines.length) return toast('Add items to the bill first');
        if (!payOK()) return toast('Cash received is less than the final bill amount');
        try { await syncChain; } catch (e) { console.warn('syncChain failed:', e); }
        try {
          await loadFS();
          const db = FS.db;
          if (!bill.orderId) {
            const id = await createOrderDocument(bill.customer || 'Not mentioned');
            bill.orderId = id;
            bill.no = billNoFor(id);
            renderBill();
          }
          const orderRef = FS.doc(db, 'Order', bill.orderId);
          const update = {
            'Status': 'Completed',
            'Total order cost': String(subtotal()),
            'discount': discount() > 0 ? String(discount()) : 'none',
            'after discount price': discount() > 0 ? String(total()) : 'none',
            'payment method': METHODS[pay.method] || pay.method || '',
            'Paid amount user': String(received()),
            'Balance given': String(balance()),
          };
          await FS.setDoc(orderRef, update, { merge: true });
          const dlg = $('#dlgPreview'); if (dlg) dlg.close();
          resetBill();
          toast('Bill confirmed and order completed');
        } catch (err) {
          toast('Could not confirm bill: ' + friendlyError(err));
        }
      });
    }

    renderOrders(); renderDetail(); updatePickPrice();
    startOrders(); startItems();
  });
})();