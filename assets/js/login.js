/* ===== STAFF LOGIN =====
   Checks the typed staff name + password against the Firestore "Staff" collection
   (fields: Name, password, Total Orders). On success the staff id and name are kept in
   sessionStorage ("ym_session") so the POS knows who is logged in. The password is never stored.
   • Staff name: capital / small letters both accepted.
   • Password: exact match.
   • Unlimited attempts. */
const FIRESTORE_URL = 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js'; // same version as firebase.js
const SESSION_KEY = 'ym_session';

const $ = (s) => document.querySelector(s);

// Only runs while the login screen is showing (index.html adds the "locked" class when nobody is logged in)
if (document.documentElement.classList.contains('locked')) {

function showError(msg) { const b = $('#loginErr'); b.textContent = msg; b.hidden = !msg; }

function friendlyError(err) {
  const c = err && err.code;
  if (c === 'permission-denied') return 'Firestore refused access to the Staff collection. Check your Firestore security rules.';
  if (c === 'unavailable') return 'Cannot reach Firebase. Check the internet connection.';
  return 'Login could not be completed. Check the internet connection and try again.';
}

// Compare without stopping at the first different character
function safeEqual(a, b) {
  const x = String(a), y = String(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Works with the current plain-text password field, and also with a SHA-256 hash if you switch to hashed passwords later
async function passwordMatches(stored, typed) {
  const s = String(stored == null ? '' : stored);
  if (!s || !typed) return false;
  if (/^[a-f0-9]{64}$/i.test(s)) return safeEqual((await sha256Hex(typed)).toLowerCase(), s.toLowerCase());
  return safeEqual(s, typed);
}

// Staff name is matched ignoring capital / small letters ("madushan", "MADUSHAN" and "Madushan" all work)
async function findStaff(fs, db, name, typedPw) {
  const want = name.trim().toLowerCase();
  const snap = await fs.getDocs(fs.collection(db, 'Staff'));
  for (const d of snap.docs) {
    const data = d.data() || {};
    if (String(data.Name == null ? '' : data.Name).trim().toLowerCase() !== want) continue;
    if (await passwordMatches(data.password, typedPw)) return { id: d.id, data };
  }
  return null;
}

$('#pwToggle').addEventListener('click', (e) => {
  const input = $('#staffPw'), show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? 'Hide' : 'Show';
  e.currentTarget.setAttribute('aria-pressed', String(show));
  e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#staffName').value.trim(), pw = $('#staffPw').value, btn = $('#loginBtn');
  showError('');
  if (!name || !pw) return showError('Enter your staff name and password.');

  btn.disabled = true; btn.textContent = 'Checking…';
  try {
    const [{ db }, fs] = await Promise.all([import('./firebase.js'), import(FIRESTORE_URL)]);
    const staff = await findStaff(fs, db, name, pw);
    if (!staff) { $('#staffPw').value = ''; $('#staffPw').focus(); return showError('Incorrect staff name or password. Please try again.'); }
    // Only the id and the name exactly as stored in Firestore are kept; never the password.
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ id: staff.id, name: String(staff.data.Name), at: Date.now() }));
    history.replaceState(null, '', location.pathname + location.search + '#dashboard');
    location.reload(); // reload so the dashboard starts with the logged-in staff member
  } catch (err) {
    console.error('Login failed:', err);
    showError(friendlyError(err));
  } finally {
    btn.disabled = false; btn.textContent = 'Log in';
  }
});

}