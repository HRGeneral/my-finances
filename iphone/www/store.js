// On-device copy of the Electron ledger. Money is handled in cents, same as the Mac app.
const LEGACY_STORAGE_KEY = 'my-finances-iphone-v1';
const OWNER_KEY = 'my-finances-device-owner';

const toCents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => c / 100;
const today = () => new Date().toLocaleDateString('en-CA');

let data = null;

function blank() {
  return { transactions: [], budgets: {}, buckets: [], savings: [], settings: { currency: 'USD' } };
}

const META_KEY = 'my-finances-firebase-meta';
const AUTH_KEY = 'my-finances-firebase-auth';
const storageKey = (uid) => `${LEGACY_STORAGE_KEY}:${uid}`;
const metaKey = (uid) => `${META_KEY}:${uid}`;
const FIREBASE = {
  apiKey: 'AIzaSyDy3M42ImI58-AiKEV6Er2yIhHvuHZikSo',
  databaseURL: 'https://finances-20c47-default-rtdb.firebaseio.com',
};

let applyingRemote = false;
let cloudUid = null;
let statusText = 'Cloud: connecting…';
let statusCb = () => {};
let remoteCb = () => {};
const ownWrites = new Set();

function setStatus(text) {
  statusText = text;
  statusCb(text);
}

function currentAuth() {
  try { return JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); } catch { return null; }
}

function saveAuth(auth) {
  if (auth) localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
  else localStorage.removeItem(AUTH_KEY);
}

function signedInAuth() {
  const auth = currentAuth();
  return auth?.email && auth?.refreshToken && auth?.uid ? auth : null;
}

function deviceOwnerUid() {
  const saved = localStorage.getItem(OWNER_KEY);
  if (saved) return saved;
  const auth = currentAuth();
  if (auth?.uid) {
    localStorage.setItem(OWNER_KEY, auth.uid);
    return auth.uid;
  }
  return null;
}

function saveLocal() {
  const uid = signedInAuth()?.uid || cloudUid;
  if (!uid || !data) return;
  localStorage.setItem(storageKey(uid), JSON.stringify(data));
}

function persist() {
  saveLocal();
  if (!applyingRemote) schedulePush();
}

function authError(message) {
  const text = String(message || '');
  if (text.includes('PASSWORD_LOGIN_DISABLED') || text.includes('OPERATION_NOT_ALLOWED')) {
    return 'Turn on Email/Password sign-in in Firebase Authentication, then try again.';
  }
  if (text.includes('EMAIL_EXISTS')) return 'That email already has an account. Sign in instead.';
  if (text.includes('EMAIL_NOT_FOUND') || text.includes('INVALID_LOGIN_CREDENTIALS') || text.includes('INVALID_PASSWORD')) {
    return 'Email or password is incorrect.';
  }
  if (text.includes('INVALID_EMAIL')) return 'Enter a valid email address.';
  if (text.includes('WEAK_PASSWORD')) return 'Use a password with at least 6 characters.';
  if (text.includes('TOO_MANY_ATTEMPTS')) return 'Too many tries. Wait a bit and try again.';
  if (text.includes('CREDENTIAL_TOO_OLD_LOGIN_AGAIN')) return 'Enter your current password and try again.';
  return text || 'Account request failed.';
}

function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new Error('Enter a valid email address.');
  return value;
}

function normalizePassword(password) {
  const value = String(password || '');
  if (value.length < 6) throw new Error('Use a password with at least 6 characters.');
  return value;
}

async function firebasePost(path, body) {
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/${path}?key=${FIREBASE.apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(authError(result.error?.message));
  return result;
}

function sessionFrom(result, email) {
  return {
    uid: result.localId,
    email: result.email || email,
    refreshToken: result.refreshToken,
    idToken: result.idToken,
    expiresAt: Date.now() + Number(result.expiresIn) * 1000,
  };
}

async function refreshAuth(auth) {
  const response = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE.apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(auth.refreshToken)}`,
  });
  const refreshed = await response.json();
  if (!response.ok) throw new Error(authError(refreshed.error?.message || 'Cloud sign-in failed'));
  return {
    ...auth,
    uid: refreshed.user_id,
    refreshToken: refreshed.refresh_token || auth.refreshToken,
    idToken: refreshed.id_token,
    expiresAt: Date.now() + Number(refreshed.expires_in) * 1000,
  };
}

async function cloudAuth() {
  let auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  if (!(auth.idToken && auth.expiresAt > Date.now() + 60_000)) auth = await refreshAuth(auth);
  saveAuth(auth);
  cloudUid = auth.uid;
  return auth.idToken;
}

async function accountStatus() {
  let auth = currentAuth();
  if (!auth?.refreshToken) return { signedIn: false, email: null, canKeepDeviceData: false };
  try {
    if (!(auth.idToken && auth.expiresAt > Date.now() + 60_000)) auth = await refreshAuth(auth);
    const looked = await firebasePost('accounts:lookup', { idToken: auth.idToken });
    const email = looked.users?.[0]?.email || auth.email || null;
    auth = { ...auth, email };
    saveAuth(auth);
    return {
      signedIn: !!email,
      email,
      canKeepDeviceData: !email,
    };
  } catch {
    return { signedIn: !!auth.email, email: auth.email || null, canKeepDeviceData: !auth.email };
  }
}

function loadUserData(uid) {
  const saved = localStorage.getItem(storageKey(uid))
    || (deviceOwnerUid() === uid ? localStorage.getItem(LEGACY_STORAGE_KEY) : null);
  data = saved ? normalize(JSON.parse(saved)) : blank();
  saveLocal();
}

async function enterAccount(auth) {
  closeCloudSource();
  saveAuth(auth);
  cloudUid = auth.uid;
  loadUserData(auth.uid);
  await connectCloud();
  return { ok: true, email: auth.email };
}

function ledgerUrl(token) {
  return `${FIREBASE.databaseURL}/users/${cloudUid}/ledger.json?auth=${encodeURIComponent(token)}`;
}

function asList(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    return Object.keys(value).sort((a, b) => Number(a) - Number(b)).map((key) => value[key]);
  }
  return [];
}

function normalize(raw) {
  const next = { ...blank(), ...(raw || {}) };
  next.transactions = asList(next.transactions);
  next.buckets = asList(next.buckets).map((bucket) => ({ ...bucket, history: asList(bucket.history) }));
  next.savings = asList(next.savings).map((jar) => ({ ...jar, history: asList(jar.history) }));
  delete next.wallets;
  next.budgets = next.budgets && typeof next.budgets === 'object' && !Array.isArray(next.budgets) ? next.budgets : {};
  next.settings = { currency: 'USD', ...(next.settings || {}) };
  return next;
}

function applyLedger(ledger, updatedAt, writeId) {
  applyingRemote = true;
  data = normalize(ledger);
  saveLocal();
  localStorage.setItem(metaKey(cloudUid), JSON.stringify({ updatedAt, writeId }));
  applyingRemote = false;
  remoteCb();
}

async function pushOnce() {
  const token = await cloudAuth();
  const writeId = crypto.randomUUID();
  ownWrites.add(writeId);
  const response = await fetch(ledgerUrl(token), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ writeId, updatedAt: { '.sv': 'timestamp' }, ledger: data }),
  });
  const written = await response.json();
  if (!response.ok) throw new Error(written.error || 'Cloud save failed');
  localStorage.setItem(metaKey(cloudUid), JSON.stringify({ updatedAt: written.updatedAt, writeId }));
  setStatus('Cloud: synced');
}

let pushTimer = null;
let pushing = false;
let pushAgain = false;
function schedulePush() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    if (pushing) { pushAgain = true; return; }
    pushing = true;
    setStatus('Cloud: syncing…');
    try {
      do {
        pushAgain = false;
        await pushOnce();
      } while (pushAgain);
    } catch (err) {
      console.error(err);
      setStatus('Cloud: offline');
    } finally {
      pushing = false;
    }
  }, 400);
}

let cloudSource = null;
let offlineTimer = null;
let reconnectTimer = null;

function closeCloudSource() {
  if (!cloudSource) return;
  const source = cloudSource;
  cloudSource = null;
  source.onerror = null;
  source.onopen = null;
  source.close();
}

function markCloudSynced() {
  clearTimeout(offlineTimer);
  setStatus('Cloud: synced');
}

function scheduleCloudReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectCloud().catch((err) => {
      console.error(err);
      setStatus('Cloud: offline');
      scheduleCloudReconnect();
    });
  }, 2000);
}

function listen(token) {
  closeCloudSource();
  cloudSource = new EventSource(ledgerUrl(token));
  cloudSource.addEventListener('put', (event) => {
    const payload = JSON.parse(event.data);
    if (payload.path !== '/' || !payload.data?.ledger) return;
    const remote = payload.data;
    if (ownWrites.has(remote.writeId)) return;
    const meta = JSON.parse(localStorage.getItem(metaKey(cloudUid)) || '{}');
    if (meta.writeId === remote.writeId) return;
    if (meta.updatedAt && Number(remote.updatedAt) <= Number(meta.updatedAt)) return;
    applyLedger(remote.ledger, remote.updatedAt, remote.writeId);
    markCloudSynced();
  });
  const source = cloudSource;
  source.onopen = () => {
    if (cloudSource === source) markCloudSynced();
  };
  source.onerror = () => {
    if (cloudSource !== source) return;
    // EventSource drops and reconnects on its own. Only show offline if it stays down.
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(() => {
      if (!cloudSource || cloudSource.readyState !== EventSource.OPEN) setStatus('Cloud: offline');
    }, 3000);
    if (source.readyState === EventSource.CLOSED) scheduleCloudReconnect();
  };
}

async function fetchWithTimeout(url, options, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function connectCloud() {
  if (statusText !== 'Cloud: synced' && statusText !== 'Cloud: syncing…') {
    setStatus('Cloud: connecting…');
  }
  const token = await cloudAuth();
  const response = await fetchWithTimeout(ledgerUrl(token));
  const remote = await response.json();
  if (!response.ok) throw new Error(remote.error || 'Cloud read failed');
  const meta = JSON.parse(localStorage.getItem(metaKey(cloudUid)) || '{}');
  const remoteAt = Number(remote?.updatedAt) || 0;
  const localAt = Number(meta.updatedAt) || 0;
  const localEmpty = !data.transactions.length && !data.buckets.length && !(data.savings || []).length;
  if (remote?.ledger && (localEmpty || remoteAt >= localAt)) {
    applyLedger(remote.ledger, remote.updatedAt, remote.writeId);
    setStatus('Cloud: synced');
  } else {
    await pushOnce();
  }
  markCloudSynced();
  listen(token);
}

function requirePositiveCents(n, label) {
  const cents = toCents(n);
  if (!Number.isFinite(cents) || cents <= 0) throw new Error(`${label} must be greater than 0`);
  return cents;
}

function normalizePercent(percent) {
  if (percent === null || percent === undefined || percent === '') return null;
  const p = Number(percent);
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new Error('Percent must be between 0 and 100');
  return p;
}

function normalizeGoal(target, deadline) {
  const hasTarget = target !== null && target !== undefined && target !== '';
  if (!hasTarget) return { target: null, deadline: null };
  const date = deadline ? String(deadline) : null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid goal date');
  return { target: fromCents(requirePositiveCents(target, 'Goal amount')), deadline: date };
}

function summary() {
  const income = data.transactions.filter((t) => t.type === 'income').reduce((s, t) => s + toCents(t.amount), 0);
  const expenses = data.transactions.filter((t) => t.type === 'expense').reduce((s, t) => s + toCents(t.amount), 0);
  const inBuckets = data.buckets.reduce((s, b) => s + toCents(b.balance), 0);
  const inSavings = (data.savings || []).reduce((s, jar) => s + toCents(jar.balance), 0);
  const cash = income - expenses;
  return {
    cash: fromCents(cash),
    inBuckets: fromCents(inBuckets),
    inSavings: fromCents(inSavings),
    available: fromCents(cash - inBuckets - inSavings),
  };
}

function requireAvailable(cents) {
  if (cents > toCents(summary().available)) {
    throw new Error(
      `You only have ${Math.max(0, summary().available).toFixed(2)} unassigned. Add income, or take money out of a bucket or savings first.`,
    );
  }
}

function bucketById(id) {
  const bucket = data.buckets.find((b) => b.id === id);
  if (!bucket) throw new Error('Bucket not found');
  return bucket;
}

function adjustBucket(id, deltaCents, date, note) {
  const bucket = bucketById(id);
  const next = toCents(bucket.balance) + deltaCents;
  if (next < 0) throw new Error(`"${bucket.name}" only has ${bucket.balance.toFixed(2)} in it`);
  bucket.balance = fromCents(next);
  bucket.history.push({ date, amount: fromCents(deltaCents), note });
}

function savingsById(id) {
  const jar = (data.savings || []).find((s) => s.id === id);
  if (!jar) throw new Error('Savings not found');
  return jar;
}

function adjustSavings(id, deltaCents, date, note) {
  const jar = savingsById(id);
  const next = toCents(jar.balance) + deltaCents;
  if (next < 0) throw new Error(`"${jar.name}" only has ${jar.balance.toFixed(2)} in it`);
  jar.balance = fromCents(next);
  jar.history.push({ date, amount: fromCents(deltaCents), note });
}

function view() {
  return { ...structuredClone(data), summary: summary() };
}

const ready = Promise.resolve().then(() => {
  const auth = signedInAuth();
  if (auth) {
    cloudUid = auth.uid;
    loadUserData(auth.uid);
  } else {
    data = blank();
  }
});

ready.then(() => {
  if (!signedInAuth()) return;
  connectCloud().catch((err) => {
    console.error(err);
    setStatus('Cloud: offline');
  });
});

const UNLOCK_KEY = 'my-finances-unlocked';
const PASSKEY_KEY = 'my-finances-passkeys';
const PIN_KEY = 'my-finances-unlock-pin';
const LOCK_KEY = 'my-finances-lock-settings';

function lockPrefs() {
  try { return JSON.parse(localStorage.getItem(LOCK_KEY) || '{}'); } catch { return {}; }
}

function saveLockPrefs(next) {
  localStorage.setItem(LOCK_KEY, JSON.stringify({ ...lockPrefs(), ...next }));
}

function biometricEnabled() {
  return lockPrefs().biometricEnabled !== false;
}

function pinTurnedOff() {
  return lockPrefs().pinOff === true;
}

function readPinRecord() {
  try {
    const saved = JSON.parse(localStorage.getItem(PIN_KEY) || 'null');
    return saved?.salt && saved?.hash ? saved : null;
  } catch {
    return null;
  }
}

function normalizePin(pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4,6}$/.test(value)) throw new Error('Use a PIN with 4 to 6 digits.');
  return value;
}

async function hashPin(pin, salt) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations: 120000, hash: 'SHA-256' },
    key,
    256,
  );
  return [...new Uint8Array(bits)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function pinMatches(pin) {
  const saved = readPinRecord();
  if (!saved) return false;
  return (await hashPin(pin, saved.salt)) === saved.hash;
}

async function writePin(pin) {
  const salt = crypto.randomUUID();
  localStorage.setItem(PIN_KEY, JSON.stringify({ salt, hash: await hashPin(pin, salt) }));
  saveLockPrefs({ pinOff: false });
}

async function savePin(pin, confirm) {
  const clean = normalizePin(pin);
  if (clean !== normalizePin(confirm)) throw new Error('Those PINs do not match.');
  await writePin(clean);
}

function markUnlocked() {
  sessionStorage.setItem(UNLOCK_KEY, '1');
}

function biometricPlugin() {
  return new Promise((resolve) => {
    let tries = 0;
    const look = () => {
      const plugin = window.Capacitor?.Plugins?.Biometric;
      if (plugin?.unlock) resolve(plugin);
      else if (tries++ > 30) resolve(null);
      else setTimeout(look, 50);
    };
    look();
  });
}

async function unlockStatus() {
  const plugin = await biometricPlugin();
  const status = {
    faceId: !!plugin && biometricEnabled(),
    biometricAvailable: !!plugin,
    biometricEnabled: biometricEnabled(),
    hasPin: !!readPinRecord(),
  };
  if (!status.faceId && !status.hasPin && ((!status.biometricEnabled && status.biometricAvailable) || pinTurnedOff())) {
    markUnlocked();
    return { ...status, skip: true };
  }
  return status;
}

async function unlock() {
  const plugin = await biometricPlugin();
  if (!plugin || !biometricEnabled()) {
    sessionStorage.removeItem(UNLOCK_KEY);
    if (!readPinRecord() && (!plugin || !biometricEnabled() || pinTurnedOff())) {
      if (!plugin && !pinTurnedOff() && biometricEnabled()) {
        return { ok: false, needsPin: true, hasPin: false, unavailable: true, error: 'Face ID is not available in this app.' };
      }
      markUnlocked();
      return { ok: true };
    }
    return { ok: false, needsPin: true, hasPin: !!readPinRecord(), unavailable: true, error: 'Face ID is not available in this app.' };
  }
  try {
    const result = await plugin.unlock();
    if (result?.ok && !result.unavailable) {
      markUnlocked();
      return { ok: true };
    }
    sessionStorage.removeItem(UNLOCK_KEY);
    if (result?.unavailable) {
      if (!readPinRecord() && pinTurnedOff()) {
        markUnlocked();
        return { ok: true };
      }
      return {
        ok: false,
        needsPin: true,
        hasPin: !!readPinRecord(),
        unavailable: true,
        error: result?.error || 'Face ID is not available on this iPhone.',
      };
    }
    return {
      ok: false,
      unavailable: false,
      hasPin: !!readPinRecord(),
      error: result?.error || 'cancelled',
    };
  } catch {
    sessionStorage.removeItem(UNLOCK_KEY);
    return { ok: false, error: 'cancelled', hasPin: !!readPinRecord() };
  }
}

async function unlockPin(pin) {
  if (!readPinRecord()) throw new Error('Create a PIN first.');
  if (!(await pinMatches(normalizePin(pin)))) return { ok: false, error: 'That PIN is incorrect.' };
  markUnlocked();
  return { ok: true };
}

async function setPin(pin, confirm) {
  if (readPinRecord()) throw new Error('A PIN is already set.');
  await savePin(pin, confirm);
  markUnlocked();
  return { ok: true };
}

if (location.pathname.endsWith('app.html') && (sessionStorage.getItem(UNLOCK_KEY) !== '1' || !signedInAuth())) {
  location.replace('index.html');
}

let leftApp = false;
document.addEventListener('visibilitychange', () => {
  if (!location.pathname.endsWith('app.html')) return;
  if (document.visibilityState === 'hidden') {
    leftApp = true;
    sessionStorage.removeItem(UNLOCK_KEY);
  } else if (leftApp) {
    location.replace('index.html');
  }
});

function readLocalPasskeys() {
  try { return JSON.parse(localStorage.getItem(PASSKEY_KEY) || '[]'); } catch { return []; }
}

function writeLocalPasskeys(passkeys) {
  localStorage.setItem(PASSKEY_KEY, JSON.stringify(passkeys));
}

async function passkeyStatus() {
  const plugin = await biometricPlugin();
  if (plugin?.passkeyStatus) {
    const status = await plugin.passkeyStatus();
    return { hasPasskey: !!status.hasPasskey, email: status.email || null };
  }
  const passkeys = readLocalPasskeys();
  return { hasPasskey: passkeys.length > 0, email: passkeys.at(-1)?.email || null };
}

async function confirmLocalPasskey(reason) {
  const plugin = await biometricPlugin();
  if (!plugin?.unlock) return;
  const result = await plugin.unlock();
  if (!result?.ok) throw new Error(result?.error === 'cancelled' ? 'Passkey was cancelled.' : (result?.error || reason));
}

async function addPasskey() {
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  const plugin = await biometricPlugin();
  if (plugin?.savePasskey) {
    const result = await plugin.savePasskey(auth);
    if (!result?.ok) throw new Error(result?.error === 'cancelled' ? 'Passkey was cancelled.' : (result?.error || 'Could not add a passkey.'));
    return passkeyStatus();
  }
  await confirmLocalPasskey('Add a passkey for My Finances');
  const next = readLocalPasskeys().filter((item) => item.uid !== auth.uid);
  next.push(auth);
  writeLocalPasskeys(next);
  return passkeyStatus();
}

async function signInPasskey(email) {
  const wanted = String(email || '').trim().toLowerCase();
  const plugin = await biometricPlugin();
  let match = null;
  if (plugin?.loadPasskey) {
    const result = await plugin.loadPasskey({ email: wanted });
    if (!result?.ok) throw new Error(result?.error === 'cancelled' ? 'Passkey was cancelled.' : (result?.error || 'Could not use that passkey.'));
    match = result;
  } else {
    const passkeys = readLocalPasskeys();
    match = wanted
      ? passkeys.find((item) => String(item.email).toLowerCase() === wanted)
      : passkeys.at(-1);
    if (!match) throw new Error('Add a passkey in Settings after you sign in with email.');
    await confirmLocalPasskey('Sign in to My Finances');
  }
  const refreshed = await refreshAuth(match);
  return enterAccount(refreshed);
}

async function removePasskey() {
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  const plugin = await biometricPlugin();
  if (plugin?.clearPasskey) {
    const result = await plugin.clearPasskey({ uid: auth.uid });
    if (!result?.ok) throw new Error(result?.error === 'cancelled' ? 'Passkey was cancelled.' : (result?.error || 'Could not remove the passkey.'));
    return passkeyStatus();
  }
  await confirmLocalPasskey('Remove the passkey for My Finances');
  writeLocalPasskeys(readLocalPasskeys().filter((item) => item.uid !== auth.uid));
  return passkeyStatus();
}

function download(filename, contents, type) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

async function rememberAccount(auth) {
  saveAuth(auth);
  const plugin = await biometricPlugin();
  if (plugin?.refreshPasskey) await plugin.refreshPasskey(auth);
  writeLocalPasskeys(readLocalPasskeys().map((item) => (
    item.uid === auth.uid ? { ...item, ...auth } : item
  )));
}

window.api = {
  unlock,
  unlockStatus,
  unlockPin,
  setPin,
  pinStatus: async () => {
    const plugin = await biometricPlugin();
    return {
      hasPin: !!readPinRecord(),
      biometricAvailable: !!plugin,
      biometricEnabled: biometricEnabled(),
    };
  },
  removePin: async () => {
    if (!readPinRecord()) throw new Error('No PIN is set.');
    localStorage.removeItem(PIN_KEY);
    saveLockPrefs({ pinOff: true });
    return window.api.pinStatus();
  },
  setBiometric: async (enabled) => {
    saveLockPrefs({ biometricEnabled: !!enabled });
    return window.api.pinStatus();
  },
  addPin: async (pin, confirm) => {
    if (readPinRecord()) throw new Error('A PIN is already set. Change it instead.');
    await savePin(pin, confirm);
    return { hasPin: true };
  },
  changePin: async (current, pin, confirm) => {
    if (!readPinRecord()) throw new Error('Add a PIN first.');
    if (!(await pinMatches(normalizePin(current)))) throw new Error('That PIN is incorrect.');
    await savePin(pin, confirm);
    return { hasPin: true };
  },
  accountStatus,
  account: async () => {
    const auth = signedInAuth();
    if (!auth) throw new Error('Sign in first');
    return { email: auth.email };
  },
  signUp: async (email, password) => {
    const cleanEmail = normalizeEmail(email);
    const created = await firebasePost('accounts:signUp', {
      email: cleanEmail,
      password: normalizePassword(password),
      returnSecureToken: true,
    });
    return enterAccount(sessionFrom(created, cleanEmail));
  },
  signIn: async (email, password) => {
    const cleanEmail = normalizeEmail(email);
    const signed = await firebasePost('accounts:signInWithPassword', {
      email: cleanEmail,
      password: String(password || ''),
      returnSecureToken: true,
    });
    return enterAccount(sessionFrom(signed, cleanEmail));
  },
  linkAccount: async (email, password) => {
    let auth = currentAuth();
    if (!auth?.refreshToken) throw new Error('There is no device data to attach to an account.');
    if (!(auth.idToken && auth.expiresAt > Date.now() + 60_000)) auth = await refreshAuth(auth);
    const cleanEmail = normalizeEmail(email);
    const linked = await firebasePost('accounts:update', {
      idToken: auth.idToken,
      email: cleanEmail,
      password: normalizePassword(password),
      returnSecureToken: true,
    });
    return enterAccount(sessionFrom({ ...linked, localId: linked.localId || auth.uid }, cleanEmail));
  },
  resetPassword: async (email) => {
    await firebasePost('accounts:sendOobCode', { requestType: 'PASSWORD_RESET', email: normalizeEmail(email) });
    return { ok: true };
  },
  changeEmail: async (currentPassword, newEmail) => {
    const auth = signedInAuth();
    if (!auth) throw new Error('Sign in first');
    const cleanEmail = normalizeEmail(newEmail);
    if (cleanEmail === String(auth.email || '').trim().toLowerCase()) throw new Error('That is already your email.');
    const fresh = sessionFrom(await firebasePost('accounts:signInWithPassword', {
      email: auth.email,
      password: String(currentPassword || ''),
      returnSecureToken: true,
    }), auth.email);
    const updated = await firebasePost('accounts:update', {
      idToken: fresh.idToken,
      email: cleanEmail,
      returnSecureToken: true,
    });
    const next = sessionFrom({ ...updated, localId: updated.localId || fresh.uid }, cleanEmail);
    await rememberAccount(next);
    return { ok: true, email: next.email };
  },
  changePassword: async (currentPassword, newPassword) => {
    const auth = signedInAuth();
    if (!auth) throw new Error('Sign in first');
    const nextPassword = normalizePassword(newPassword);
    if (nextPassword === String(currentPassword || '')) throw new Error('Choose a different password.');
    const fresh = sessionFrom(await firebasePost('accounts:signInWithPassword', {
      email: auth.email,
      password: String(currentPassword || ''),
      returnSecureToken: true,
    }), auth.email);
    const updated = await firebasePost('accounts:update', {
      idToken: fresh.idToken,
      password: nextPassword,
      returnSecureToken: true,
    });
    await rememberAccount(sessionFrom({ ...updated, localId: updated.localId || fresh.uid }, fresh.email));
    return { ok: true };
  },
  passkeyStatus,
  addPasskey,
  signInPasskey,
  removePasskey,
  signOut: async () => {
    closeCloudSource();
    saveAuth(null);
    cloudUid = null;
    data = blank();
    sessionStorage.removeItem(UNLOCK_KEY);
    location.replace('index.html');
    return { ok: true };
  },
  load: async () => {
    await ready;
    if (!signedInAuth()) throw new Error('Sign in first');
    return view();
  },
  addTransaction: async (t) => {
    await ready;
    if (!['income', 'expense'].includes(t.type)) throw new Error('Invalid transaction type');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date)) throw new Error('Invalid date');
    const cents = requirePositiveCents(t.amount, 'Amount');
    const bucketId = t.type === 'expense' && t.bucketId ? String(t.bucketId) : null;
    data.transactions.push({
      id: crypto.randomUUID(),
      type: t.type,
      amount: fromCents(cents),
      category: String(t.category),
      date: t.date,
      note: String(t.note || ''),
      bucketId,
    });
    if (bucketId) {
      adjustBucket(bucketId, -cents, t.date, `Spent: ${t.category}${t.note ? ` (${t.note})` : ''}`);
    }
    persist();
  },
  deleteTransactions: async (ids) => {
    await ready;
    let count = 0;
    for (const id of ids) {
      const tx = data.transactions.find((item) => item.id === id);
      if (!tx) continue;
      if (tx.bucketId && data.buckets.some((b) => b.id === tx.bucketId)) {
        adjustBucket(tx.bucketId, toCents(tx.amount), today(), `Refund: deleted ${tx.category} expense`);
      }
      data.transactions = data.transactions.filter((item) => item.id !== id);
      count += 1;
    }
    persist();
    return count;
  },
  setBudget: async (category, limit) => {
    await ready;
    data.budgets[String(category)] = fromCents(requirePositiveCents(limit, 'Budget limit'));
    persist();
  },
  deleteBudget: async (category) => {
    await ready;
    delete data.budgets[String(category)];
    persist();
  },
  setSetting: async (key, value) => {
    await ready;
    data.settings[String(key)] = String(value);
    persist();
  },
  addBucket: async (b) => {
    await ready;
    const name = String(b.name || '').trim();
    if (!name) throw new Error('Bucket name is required');
    const goal = normalizeGoal(b.target, b.deadline);
    data.buckets.push({
      id: crypto.randomUUID(),
      name,
      balance: 0,
      percent: normalizePercent(b.percent),
      target: goal.target,
      deadline: goal.deadline,
      history: [],
    });
    persist();
  },
  setBucketGoal: async (id, target, deadline) => {
    await ready;
    const bucket = bucketById(String(id));
    const goal = normalizeGoal(target, deadline);
    bucket.target = goal.target;
    bucket.deadline = goal.deadline;
    persist();
  },
  setBucketPercent: async (id, percent) => {
    await ready;
    bucketById(String(id)).percent = normalizePercent(percent);
    persist();
  },
  deleteBucket: async (id) => {
    await ready;
    data.buckets = data.buckets.filter((b) => b.id !== id);
    persist();
  },
  adjustBucket: async (id, amount, date) => {
    await ready;
    const cents = toCents(amount);
    if (!Number.isFinite(cents) || cents === 0) throw new Error('Enter an amount');
    if (cents > 0) requireAvailable(cents);
    adjustBucket(String(id), cents, date, cents > 0 ? 'Added' : 'Moved back to unassigned');
    persist();
  },
  transferBucket: async (fromId, toId, amount, date) => {
    await ready;
    if (fromId === toId) throw new Error('Pick two different buckets');
    const cents = requirePositiveCents(amount, 'Amount');
    const from = bucketById(String(fromId));
    const to = bucketById(String(toId));
    adjustBucket(from.id, -cents, date, `Moved to ${to.name}`);
    adjustBucket(to.id, cents, date, `Moved from ${from.name}`);
    persist();
  },
  addSavings: async (s) => {
    await ready;
    const name = String(s.name || '').trim();
    if (!name) throw new Error('Savings name is required');
    const goal = normalizeGoal(s.target, s.deadline);
    data.savings.push({
      id: crypto.randomUUID(),
      name,
      balance: 0,
      percent: normalizePercent(s.percent),
      target: goal.target,
      deadline: goal.deadline,
      history: [],
    });
    persist();
  },
  setSavingsPercent: async (id, percent) => {
    await ready;
    savingsById(String(id)).percent = normalizePercent(percent);
    persist();
  },
  setSavingsGoal: async (id, target, deadline) => {
    await ready;
    const jar = savingsById(String(id));
    const goal = normalizeGoal(target, deadline);
    jar.target = goal.target;
    jar.deadline = goal.deadline;
    persist();
  },
  deleteSavings: async (id) => {
    await ready;
    data.savings = data.savings.filter((s) => s.id !== id);
    persist();
  },
  adjustSavings: async (id, amount, date) => {
    await ready;
    const cents = toCents(amount);
    if (!Number.isFinite(cents) || cents === 0) throw new Error('Enter an amount');
    if (cents > 0) requireAvailable(cents);
    adjustSavings(String(id), cents, date, cents > 0 ? 'Added' : 'Taken out');
    persist();
  },
  splitIntoSavings: async (amount, date, note, savingsIds) => {
    await ready;
    const cents = requirePositiveCents(amount, 'Amount');
    let targets = (data.savings || []).filter((s) => s.percent > 0).sort((a, b) => b.percent - a.percent);
    const selected = Array.isArray(savingsIds);
    if (selected) {
      const wanted = new Set(savingsIds.map(String));
      targets = targets.filter((s) => wanted.has(s.id));
      if (!targets.length) throw new Error('Tick at least one savings jar to split into');
    } else if (!targets.length) {
      throw new Error('Give at least one savings jar a percent first');
    }
    const totalPercent = targets.reduce((sum, s) => sum + s.percent, 0);
    if (!selected && totalPercent > 100.0001) {
      throw new Error(`Savings percents add up to ${totalPercent}%, which is over 100%`);
    }
    const allocated = Math.round((cents * Math.min(totalPercent, 100)) / 100);
    const base = selected ? Math.max(totalPercent, 100) : 100;
    const shares = targets.map((s) => Math.floor((cents * s.percent) / base));
    shares[0] += allocated - shares.reduce((a, s) => a + s, 0);
    requireAvailable(allocated);
    targets.forEach((s, i) => {
      if (shares[i] > 0) adjustSavings(s.id, shares[i], date, note || 'Split');
    });
    persist();
    return { allocated: fromCents(allocated), unassigned: fromCents(cents - allocated) };
  },
  splitIntoBuckets: async (amount, date, note, bucketIds) => {
    await ready;
    const cents = requirePositiveCents(amount, 'Amount');
    let targets = data.buckets.filter((b) => b.percent > 0).sort((a, b) => b.percent - a.percent);
    const selected = Array.isArray(bucketIds);
    if (selected) {
      const wanted = new Set(bucketIds.map(String));
      targets = targets.filter((b) => wanted.has(b.id));
      if (!targets.length) throw new Error('Tick at least one bucket to split into');
    } else if (!targets.length) {
      throw new Error('Give at least one bucket a percent first');
    }
    const totalPercent = targets.reduce((sum, b) => sum + b.percent, 0);
    if (!selected && totalPercent > 100.0001) {
      throw new Error(`Bucket percents add up to ${totalPercent}%, which is over 100%`);
    }
    const allocated = Math.round((cents * Math.min(totalPercent, 100)) / 100);
    const base = selected ? Math.max(totalPercent, 100) : 100;
    const shares = targets.map((b) => Math.floor((cents * b.percent) / base));
    shares[0] += allocated - shares.reduce((a, s) => a + s, 0);
    requireAvailable(allocated);
    targets.forEach((b, i) => {
      if (shares[i] > 0) adjustBucket(b.id, shares[i], date, note || 'Split');
    });
    persist();
    return { allocated: fromCents(allocated), unassigned: fromCents(cents - allocated) };
  },
  exportBackup: async () => {
    await ready;
    download(`finances-backup-${today()}.json`, JSON.stringify(view(), null, 2), 'application/json');
    return true;
  },
  exportCsv: async () => {
    await ready;
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [...data.transactions]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((t) => [t.date, t.type, t.category, t.amount.toFixed(2), t.note].map(cell).join(','));
    download(`transactions-${today()}.csv`, ['Date,Type,Category,Amount,Note', ...rows].join('\n'), 'text/csv');
    return true;
  },
  importBackup: async () => {
    await ready;
    const file = await new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'application/json,.json';
      input.onchange = () => resolve(input.files?.[0] || null);
      input.click();
    });
    if (!file) return null;
    const parsed = JSON.parse(await file.text());
    if (!parsed || !Array.isArray(parsed.transactions) || !parsed.budgets) {
      throw new Error('That file is not a valid My Finances backup.');
    }
    data = normalize(parsed);
    persist();
    return view();
  },
  onRemoteUpdate: (cb) => { remoteCb = cb; },
  onSyncStatus: (cb) => { statusCb = cb; cb(statusText); },
};
