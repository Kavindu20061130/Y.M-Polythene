/* =====================================================
   Y.M POLYTHENE — right-side menu (phones only)
   Opens / closes the drawer that mobile.css builds from
   the existing menu. It only toggles the "menu-open"
   class on <body>; it does not touch Firebase, the POS
   or any other script. On desktop the hamburger button
   is hidden by CSS, so nothing here has any effect.
===================================================== */
(function () {
  'use strict';

  var body = document.body;
  var drawer = document.getElementById('sideMenu');
  var burger = document.getElementById('menuBtn');
  var closeBtn = document.getElementById('menuClose');
  var backdrop = document.getElementById('menuBackdrop');
  if (!drawer || !burger) return;

  // Show who is logged in (same session object the POS already uses)
  var s = window.YM_SESSION;
  if (s && s.name) {
    var n = document.getElementById('menuUserName');
    var a = document.getElementById('menuAvatar');
    if (n) n.textContent = s.name;
    if (a) a.textContent = String(s.name).trim().charAt(0).toUpperCase() || 'Y';
  }

  function isOpen() { return body.classList.contains('menu-open'); }

  function openMenu() {
    body.classList.add('menu-open');
    burger.setAttribute('aria-expanded', 'true');
    if (closeBtn) setTimeout(function () { closeBtn.focus({ preventScroll: true }); }, 50);
  }

  function closeMenu(returnFocus) {
    if (!isOpen()) return;
    body.classList.remove('menu-open');
    burger.setAttribute('aria-expanded', 'false');
    if (returnFocus) burger.focus({ preventScroll: true });
  }

  burger.addEventListener('click', function () { isOpen() ? closeMenu(true) : openMenu(); });
  if (closeBtn) closeBtn.addEventListener('click', function () { closeMenu(true); });
  if (backdrop) backdrop.addEventListener('click', function () { closeMenu(false); });

  // Choosing a page (even the one already open) or logging out closes the menu
  drawer.addEventListener('click', function (e) {
    if (e.target.closest('nav a') || e.target.closest('#logoutBtn')) closeMenu(false);
  });

  window.addEventListener('hashchange', function () { closeMenu(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenu(true); });

  // Rotating to a wide screen: make sure no overlay is left behind
  var wide = window.matchMedia('(min-width: 1001px)');
  var onWide = function (m) { if (m.matches) closeMenu(false); };
  if (wide.addEventListener) wide.addEventListener('change', onWide);
  else if (wide.addListener) wide.addListener(onWide);
})();