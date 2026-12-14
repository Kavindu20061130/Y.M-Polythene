// Open the first page by default so the menu highlight shows
if (!location.hash) location.hash = '#sales';

/* ===== Session guard + Logout =====
   index.html hides the whole app and shows the login screen while there is no staff session.
   The session lives only in memory (window.YM_SESSION): a refresh or a closed tab asks for name + password again. */
const hasSession = () => !!(window.YM_SESSION && window.YM_SESSION.id);

function logout() {
  window.YM_SESSION = null;
  try { sessionStorage.removeItem('ym_session'); } catch (e) {}
  try { history.replaceState(null, '', location.pathname + location.search + '#dashboard'); } catch (e) {}
  location.reload(); // no session → the login screen shows
}

// Page restored from the back/forward cache without a session → check again
window.addEventListener('pageshow', (e) => { if (e.persisted && !hasSession()) location.reload(); });

// Logout button
document.addEventListener('click', (e) => { if (e.target.closest('#logoutBtn')) logout(); });

/* ===== Total Sales: Pending vs Completed pie chart =====
   Reads the existing #statPending and #statCompleted numbers (filled by sales.js)
   and redraws the pie whenever they change. */
(function initSalesPie() {
  const pend = document.getElementById('statPending');
  const comp = document.getElementById('statCompleted');
  const pie  = document.getElementById('salesPie');
  if (!pend || !comp || !pie) return;

  const num = (el) => parseInt(el.textContent.replace(/[^0-9]/g, ''), 10) || 0;
  const setText = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };

  function updatePie() {
    const p = num(pend);
    const c = num(comp);
    const t = p + c;
    const pendingPct = t ? Math.round((p / t) * 100) : 0;

    pie.classList.toggle('empty', t === 0);
    pie.style.setProperty('--p', (t ? (p / t) * 100 : 0) + '%');

    setText('pieTotal', t);
    setText('pieCountPending', p);
    setText('pieCountCompleted', c);
    setText('piePctPending', pendingPct + '%');
    setText('piePctCompleted', (t ? 100 - pendingPct : 0) + '%');
  }

  const obs = new MutationObserver(updatePie);
  [pend, comp].forEach((el) =>
    obs.observe(el, { childList: true, characterData: true, subtree: true })
  );
  updatePie();
})();