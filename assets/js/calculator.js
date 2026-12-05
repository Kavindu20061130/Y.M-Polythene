/* =====================================================
   Y.M POLYTHENE — SCIENTIFIC CALCULATOR (logic only)
   File: assets/js/calculator.js
   - Mouse, touch and keyboard supported
   - No eval(): uses its own safe expression parser
===================================================== */

(function () {
  'use strict';

  var root = document.getElementById('calc');
  if (!root) return;

  var exprEl   = root.querySelector('.calc-expr');
  var resultEl = root.querySelector('.calc-result');
  var toastEl  = root.querySelector('.calc-toast');
  var display  = root.querySelector('.calc-display');

  var state = {
    expr: '',
    ans: 0,
    deg: true,
    inv: false,
    done: false,       // true right after pressing "="
    lastPreview: '0'
  };


  /* ---------------------------------------------------
     1. EXPRESSION PARSER
  --------------------------------------------------- */

  var TOKEN_RE = /\s*(\d+\.?\d*(?:E[+-]?\d+)?|\.\d+(?:E[+-]?\d+)?|sin⁻¹\(|cos⁻¹\(|tan⁻¹\(|sin\(|cos\(|tan\(|ln\(|log\(|√\(|Ans|π|e|[+\-−×÷^()!%])/y;

  function tokenize(src) {
    var tokens = [];
    var pos = 0;
    TOKEN_RE.lastIndex = 0;
    while (pos < src.length) {
      TOKEN_RE.lastIndex = pos;
      var m = TOKEN_RE.exec(src);
      if (!m) throw new Error('syntax');
      pos = TOKEN_RE.lastIndex;
      tokens.push(m[1]);
    }
    return tokens;
  }

  function clean(v) {
    return parseFloat(v.toPrecision(15));
  }

  function factorial(n) {
    if (n < 0 || n !== Math.floor(n) || n > 170) throw new Error('domain');
    var r = 1;
    for (var i = 2; i <= n; i++) r *= i;
    return r;
  }

  function applyFn(name, x) {
    var toRad = function (v) { return state.deg ? v * Math.PI / 180 : v; };
    var fromRad = function (v) { return state.deg ? v * 180 / Math.PI : v; };
    switch (name) {
      case 'sin(': return Math.sin(toRad(x));
      case 'cos(': return Math.cos(toRad(x));
      case 'tan(':
        if (Math.abs(Math.cos(toRad(x))) < 1e-12) throw new Error('domain');
        return Math.tan(toRad(x));
      case 'sin⁻¹(': return fromRad(Math.asin(x));
      case 'cos⁻¹(': return fromRad(Math.acos(x));
      case 'tan⁻¹(': return fromRad(Math.atan(x));
      case 'ln(':  return Math.log(x);
      case 'log(': return Math.log10(x);
      case '√(':   return Math.sqrt(x);
    }
    throw new Error('syntax');
  }

  function evaluate(src) {
    var t = tokenize(src);
    if (!t.length) throw new Error('empty');
    var p = 0;

    var peek = function () { return t[p]; };
    var isNum = function (s) { return s !== undefined && /^[\d.]/.test(s); };
    var isFn  = function (s) { return s !== undefined && /\($/.test(s) && s !== '('; };
    var startsValue = function (s) {
      return isNum(s) || isFn(s) || s === '(' || s === 'π' || s === 'e' || s === 'Ans';
    };

    function parseExpr() {
      var v = parseTerm();
      while (peek() === '+' || peek() === '−' || peek() === '-') {
        var op = t[p++];
        var startP = p;
        var r = parseTerm();
        // "200 + 10%" means 200 + 10% of 200
        if (t[p - 1] === '%' && p - startP === 2 && isNum(t[startP])) r = v * r;
        v = op === '+' ? v + r : v - r;
      }
      return v;
    }

    function parseTerm() {
      var v = parseUnary();
      for (;;) {
        var s = peek();
        if (s === '×') { p++; v *= parseUnary(); }
        else if (s === '÷') {
          p++;
          var d = parseUnary();
          if (d === 0) throw new Error('div0');
          v /= d;
        }
        else if (startsValue(s)) { v *= parseUnary(); }   // 2π, 3(4+1), 2sin(30)
        else break;
      }
      return v;
    }

    function parseUnary() {
      if (peek() === '−' || peek() === '-') { p++; return -parseUnary(); }
      if (peek() === '+') { p++; return parseUnary(); }
      return parsePower();
    }

    function parsePower() {
      var b = parsePostfix();
      if (peek() === '^') {
        p++;
        return Math.pow(b, parseUnary());
      }
      return b;
    }

    function parsePostfix() {
      var v = parsePrimary();
      while (peek() === '!' || peek() === '%') {
        v = t[p++] === '!' ? factorial(v) : v / 100;
      }
      return v;
    }

    function parsePrimary() {
      var s = t[p++];
      if (s === undefined) throw new Error('syntax');
      if (isNum(s)) return parseFloat(s);
      if (s === 'π') return Math.PI;
      if (s === 'e') return Math.E;
      if (s === 'Ans') return state.ans;
      if (s === '(') {
        var v = parseExpr();
        if (peek() === ')') p++;          // missing ")" is closed automatically
        return v;
      }
      if (isFn(s)) {
        var arg = parseExpr();
        if (peek() === ')') p++;
        return clean(applyFn(s, arg));
      }
      throw new Error('syntax');
    }

    var out = parseExpr();
    if (p < t.length) throw new Error('syntax');
    if (!isFinite(out) || isNaN(out)) throw new Error('math');
    return clean(out);
  }


  /* ---------------------------------------------------
     2. FORMATTING
  --------------------------------------------------- */

  function formatNumber(n) {
    if (Object.is(n, -0)) n = 0;
    var abs = Math.abs(n);
    if (abs !== 0 && (abs >= 1e15 || abs < 1e-7)) {
      return n.toExponential(9)
        .replace(/\.?0+e/, 'e')
        .replace('e+', 'E')
        .replace('e-', 'E-');
    }
    return String(parseFloat(n.toPrecision(15)));
  }

  function withCommas(s) {
    if (/[E]|[A-Za-z]/.test(s)) return s;
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }

  function prettyExpr(s) {
    return s.replace(/([0-9)!%πes])([+−×÷])/g, '$1 $2 ');
  }

  function fitResult() {
    resultEl.style.fontSize = '';
    var size = parseFloat(getComputedStyle(resultEl).fontSize);
    while (resultEl.scrollWidth > resultEl.clientWidth && size > 18) {
      size -= 2;
      resultEl.style.fontSize = size + 'px';
    }
  }


  /* ---------------------------------------------------
     3. RENDER
  --------------------------------------------------- */

  function render(error) {
    exprEl.textContent = prettyExpr(state.expr);
    exprEl.scrollLeft = exprEl.scrollWidth;

    resultEl.classList.remove('is-error');

    if (error) {
      resultEl.textContent = error;
      resultEl.classList.add('is-error');
    } else if (state.done) {
      resultEl.textContent = withCommas(formatNumber(state.ans));
    } else if (!state.expr) {
      state.lastPreview = '0';
      resultEl.textContent = '0';
    } else {
      try {
        state.lastPreview = formatNumber(evaluate(state.expr));
      } catch (e) { /* keep the last valid preview while typing */ }
      resultEl.textContent = withCommas(state.lastPreview);
    }
    fitResult();

  }


  /* ---------------------------------------------------
     4. KEY ACTIONS
  --------------------------------------------------- */

  // Functions that change when "Inv" is on
  var FN = {
    sin:  { label: 'sin',  invLabel: 'sin<sup>−1</sup>', text: 'sin(',  invText: 'sin⁻¹(' },
    cos:  { label: 'cos',  invLabel: 'cos<sup>−1</sup>', text: 'cos(',  invText: 'cos⁻¹(' },
    tan:  { label: 'tan',  invLabel: 'tan<sup>−1</sup>', text: 'tan(',  invText: 'tan⁻¹(' },
    ln:   { label: 'ln',   invLabel: 'e<sup>x</sup>',    text: 'ln(',   invText: 'e^(' },
    log:  { label: 'log',  invLabel: '10<sup>x</sup>',   text: 'log(',  invText: '10^(' },
    sqrt: { label: '√',    invLabel: 'x<sup>2</sup>',    text: '√(',    invText: '^2' }
  };

  var OPERATORS = ['+', '−', '×', '÷', '^'];
  var BACK_TOKENS = /(sin⁻¹\(|cos⁻¹\(|tan⁻¹\(|sin\(|cos\(|tan\(|ln\(|log\(|√\(|Ans|E[+-]?|.)$/;

  // Begin a new calculation after "=" (numbers/functions) or continue from the answer (operators)
  function prepare(kind) {
    if (!state.done) return;
    state.expr = (kind === 'operator') ? 'Ans' : '';
    state.done = false;
  }

  function add(text, kind) {
    prepare(kind);
    state.expr += text;
    render();
  }

  function addOperator(op) {
    prepare('operator');
    var e = state.expr;
    if (!e) {
      if (op === '+' || op === '−') { state.expr = op; render(); }
      else { state.expr = '0' + op; render(); }
      return;
    }
    var last = e.slice(-1);
    if (OPERATORS.indexOf(last) !== -1) {
      // replace the previous operator (but allow a minus sign after × ÷ ^)
      if (op === '−' && (last === '×' || last === '÷' || last === '^')) e += op;
      else e = e.slice(0, -1) + op;
      state.expr = e;
    } else if (last === '(' && (op !== '−' && op !== '+')) {
      return;
    } else {
      state.expr += op;
    }
    render();
  }

  function addDecimal() {
    prepare('number');
    var tail = state.expr.match(/[0-9.]*$/)[0];
    if (tail.indexOf('.') !== -1) return;
    state.expr += tail === '' ? '0.' : '.';
    render();
  }

  function backspace() {
    if (state.done) { state.done = false; state.expr = ''; render(); return; }
    state.expr = state.expr.replace(BACK_TOKENS, '');
    render();
  }

  function clearAll() {
    state.expr = '';
    state.done = false;
    state.inv = false;
    render();
  }

  function equals() {
    if (!state.expr || state.done) return;
    try {
      var v = evaluate(state.expr);
      // keep a readable "expression =" on the top line
      var open = (state.expr.match(/\(/g) || []).length - (state.expr.match(/\)/g) || []).length;
      state.expr = state.expr + ')'.repeat(Math.max(0, open)) + ' =';
      state.ans = v;
      state.done = true;
      render();
    } catch (e) {
      var msg = e.message === 'div0' ? "Can't divide by 0" : 'Error';
      render(msg);
    }
  }

  function press(key) {
    if (navigator.vibrate) navigator.vibrate(6);

    if (/^[0-9]$/.test(key)) {
      prepare('number');
      if (/(^|[^0-9.])0$/.test(state.expr)) state.expr = state.expr.slice(0, -1);
      return add(key, 'number');
    }

    switch (key) {
      case '.': return addDecimal();
      case '+': case '−': case '×': case '÷': case '^': return addOperator(key);
      case '(': return add('(', 'number');
      case ')': return add(')', 'close');
      case '%': prepare('operator'); return add('%', 'operator');
      case '!': prepare('operator'); return add('!', 'operator');
      case 'π': return add('π', 'number');
      case 'e': return add('e', 'number');
      case 'Ans': return add('Ans', 'number');
      case 'EXP': return add('E', 'number');
      case 'pow': return addOperator('^');
      case 'eq': return equals();
      case 'ac': return clearAll();
      case 'back': return backspace();
      case 'deg':
        state.deg = !state.deg;
        return render();
      case 'inv':
        state.inv = !state.inv;
        return render();
    }

    if (FN[key]) {
      var f = FN[key];
      var text = state.inv ? f.invText : f.text;
      state.inv = false;
      if (text === '^2') {                         // Inv + √ = x²
        if (!state.expr && !state.done) return;    // needs a number first
        addOperator('^');
        return add('2', 'number');
      }
      return add(text, 'function');
    }
  }


  /* ---------------------------------------------------
     5. MOUSE + TOUCH
  --------------------------------------------------- */

  root.querySelectorAll('[data-key]').forEach(function (btn) {
    // keep keyboard focus off the buttons so Enter never fires twice
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    btn.addEventListener('click', function () { press(btn.dataset.key); });
  });

  // Tap the result to copy it
  resultEl.addEventListener('click', function () {
    var text = resultEl.textContent.replace(/,/g, '');
    if (!text || resultEl.classList.contains('is-error')) return;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () { showToast('Copied'); });
    }
  });

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast.t);
    showToast.t = setTimeout(function () { toastEl.classList.remove('show'); }, 1100);
  }

  // Swipe left or right across the display to delete the last entry
  var startX = null;
  display.addEventListener('touchstart', function (e) {
    startX = e.touches[0].clientX;
  }, { passive: true });
  display.addEventListener('touchend', function (e) {
    if (startX === null) return;
    var dx = e.changedTouches[0].clientX - startX;
    startX = null;
    if (Math.abs(dx) > 50) press('back');
  }, { passive: true });


  /* ---------------------------------------------------
     6. KEYBOARD
  --------------------------------------------------- */

  var KEYMAP = {
    '0': '0', '1': '1', '2': '2', '3': '3', '4': '4',
    '5': '5', '6': '6', '7': '7', '8': '8', '9': '9',
    '.': '.', ',': '.',
    '+': '+', '-': '−', '*': '×', 'x': '×', 'X': '×', '/': '÷',
    '^': '^', '(': '(', ')': ')', '%': '%', '!': '!',
    'Enter': 'eq', '=': 'eq',
    'Backspace': 'back', 'Escape': 'ac', 'Delete': 'ac'
  };

  function calcIsVisible() {
    return location.hash === '#calculator';
  }

  document.addEventListener('keydown', function (e) {
    if (!calcIsVisible()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;

    var key = KEYMAP[e.key];
    if (!key) return;

    e.preventDefault();
    press(key);

    // flash the matching on-screen key
    var btn = root.querySelector('[data-key="' + key + '"]') ||
              root.querySelector('[data-fn="' + key + '"]');
    if (btn) {
      btn.classList.add('is-pressed');
      setTimeout(function () { btn.classList.remove('is-pressed'); }, 110);
    }
  });

  render();
})();