const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, systemPreferences, safeStorage, clipboard } = require('electron');

app.setName('My Finances');
app.setPath('userData', path.join(app.getPath('appData'), 'my-finances'));
const fs = require('fs');
const { randomUUID, randomBytes, scryptSync, timingSafeEqual } = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { startFirebaseSync } = require('./firebase-sync');
const { signUp, signIn, linkAccount, resetPassword, changeEmail, changePassword, describeAuth } = require('./firebase-auth');

const DEFAULT_DATA = {
  transactions: [],
  budgets: {},
  buckets: [],
  savings: [],
  settings: { currency: 'USD' },
};

let win;
let db;
let sync;
let unlocked = false;
let openUid = null;
let schedulePush = () => {};

const userFile = (name) => path.join(app.getPath('userData'), name);

// Money is stored as integer cents to avoid floating-point drift in totals.
const today = () => new Date().toLocaleDateString('en-CA');
const toCents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => c / 100;

function requirePositiveCents(n, label) {
  const cents = toCents(n);
  if (!Number.isFinite(cents) || cents <= 0) throw new Error(`${label} must be greater than 0`);
  return cents;
}

function isValidData(data) {
  return (
    data &&
    typeof data === 'object' &&
    Array.isArray(data.transactions) &&
    data.budgets && typeof data.budgets === 'object'
  );
}

function inTransaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function authFile() {
  return userFile('firebase-auth.json');
}

function currentAuth() {
  return readJson(authFile());
}

function saveAuth(auth) {
  fs.writeFileSync(authFile(), JSON.stringify(auth));
}

function passkeyFile() {
  return userFile('passkeys.bin');
}

function readPasskeys() {
  try {
    const raw = fs.readFileSync(passkeyFile());
    const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writePasskeys(passkeys) {
  const text = JSON.stringify(passkeys);
  const raw = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text, 'utf8');
  fs.writeFileSync(passkeyFile(), raw);
}

async function confirmPasskey(reason) {
  if (!touchIdAvailable()) return;
  await systemPreferences.promptTouchID(reason);
}

function passkeyStatus() {
  const passkeys = readPasskeys().filter((item) => item?.uid && item?.refreshToken && item?.email);
  return {
    hasPasskey: passkeys.length > 0,
    email: passkeys.at(-1)?.email || null,
  };
}

function safeUid(uid) {
  const value = String(uid || '');
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid account');
  return value;
}

function userDir(uid) {
  return userFile(path.join('users', safeUid(uid)));
}

function accountDbFile(uid) {
  return path.join(userDir(uid), 'finances.db');
}

function deviceOwnerUid() {
  const saved = readJson(userFile('device-owner.json'));
  if (saved.uid) return saved.uid;
  const auth = currentAuth();
  if (auth.uid) {
    fs.writeFileSync(userFile('device-owner.json'), JSON.stringify({ uid: auth.uid }));
    return auth.uid;
  }
  return null;
}

function relocateSharedDb() {
  const owner = deviceOwnerUid();
  if (!owner) return;
  const destDir = userDir(owner);
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of ['finances.db', 'finances.db-wal', 'finances.db-shm', 'firebase-sync.json']) {
    const from = userFile(name);
    const to = path.join(destDir, name);
    if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
  }
}

function openDatabase(file) {
  db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS transactions (
      id           TEXT PRIMARY KEY,
      type         TEXT NOT NULL CHECK (type IN ('income', 'expense')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      category     TEXT NOT NULL,
      date         TEXT NOT NULL,
      note         TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);

    CREATE TABLE IF NOT EXISTS budgets (
      category    TEXT PRIMARY KEY,
      limit_cents INTEGER NOT NULL CHECK (limit_cents > 0)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS buckets (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
      percent       REAL CHECK (percent IS NULL OR (percent >= 0 AND percent <= 100))
    );

    CREATE TABLE IF NOT EXISTS bucket_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      bucket_id    TEXT NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
      date         TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      note         TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS savings (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
      percent       REAL CHECK (percent IS NULL OR (percent >= 0 AND percent <= 100)),
      target_cents  INTEGER CHECK (target_cents IS NULL OR target_cents > 0),
      deadline      TEXT
    );

    CREATE TABLE IF NOT EXISTS savings_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      savings_id   TEXT NOT NULL REFERENCES savings(id) ON DELETE CASCADE,
      date         TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      note         TEXT NOT NULL DEFAULT ''
    );
  `);
  const txColumns = db.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name);
  if (!txColumns.includes('bucket_id')) {
    db.exec('ALTER TABLE transactions ADD COLUMN bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL');
  }
  const bucketColumns = db.prepare('PRAGMA table_info(buckets)').all().map((c) => c.name);
  if (!bucketColumns.includes('target_cents')) {
    db.exec('ALTER TABLE buckets ADD COLUMN target_cents INTEGER CHECK (target_cents IS NULL OR target_cents > 0)');
  }
  if (!bucketColumns.includes('deadline')) db.exec('ALTER TABLE buckets ADD COLUMN deadline TEXT');
  const savingsColumns = db.prepare('PRAGMA table_info(savings)').all().map((c) => c.name);
  if (!savingsColumns.includes('percent')) {
    db.exec('ALTER TABLE savings ADD COLUMN percent REAL CHECK (percent IS NULL OR (percent >= 0 AND percent <= 100))');
  }
  migrateGoalsToBuckets();
  migrateFromJson();
}

// Savings goals used to be a separate section; each one becomes a bucket with a goal.
function migrateGoalsToBuckets() {
  const hasGoals = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goals'").get();
  if (!hasGoals) return;
  inTransaction(() => {
    const insertHistory = db.prepare(
      'INSERT INTO bucket_history (bucket_id, date, amount_cents, note) VALUES (?, ?, ?, ?)',
    );
    for (const g of db.prepare('SELECT id, name, target_cents, saved_cents, deadline FROM goals ORDER BY rowid').all()) {
      db.prepare('INSERT INTO buckets (id, name, balance_cents, target_cents, deadline) VALUES (?, ?, ?, ?, ?)')
        .run(g.id, g.name, g.saved_cents, g.target_cents, g.deadline);
      for (const h of db.prepare('SELECT date, amount_cents FROM goal_history WHERE goal_id = ? ORDER BY id').all(g.id)) {
        insertHistory.run(g.id, h.date, h.amount_cents, h.amount_cents > 0 ? 'Added' : 'Moved back to unassigned');
      }
    }
    db.exec('DROP TABLE goal_history; DROP TABLE goals;');
  });
}

// Unassigned money = cash on hand (income − expenses) minus buckets and savings.
function moneySummaryCents() {
  const sum = (sql) => Number(db.prepare(sql).get().total);
  const income = sum("SELECT COALESCE(SUM(amount_cents), 0) AS total FROM transactions WHERE type = 'income'");
  const expenses = sum("SELECT COALESCE(SUM(amount_cents), 0) AS total FROM transactions WHERE type = 'expense'");
  const inBuckets = sum('SELECT COALESCE(SUM(balance_cents), 0) AS total FROM buckets');
  const inSavings = sum('SELECT COALESCE(SUM(balance_cents), 0) AS total FROM savings');
  const cash = income - expenses;
  return { cash, inBuckets, inSavings, available: cash - inBuckets - inSavings };
}

function requireAvailable(cents) {
  const { available } = moneySummaryCents();
  if (cents > available) {
    throw new Error(
      `You only have ${(Math.max(0, available) / 100).toFixed(2)} unassigned. ` +
      'Add income, or take money out of a bucket or savings first.',
    );
  }
}

function normalizeGoal(target, deadline) {
  const hasTarget = target !== null && target !== undefined && target !== '';
  if (!hasTarget) return { targetCents: null, deadline: null };
  const date = deadline ? String(deadline) : null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid goal date');
  return { targetCents: requirePositiveCents(target, 'Goal amount'), deadline: date };
}

// One-time import of data saved by the earlier JSON-file version of the app.
function migrateFromJson() {
  const jsonFile = userFile('finances.json');
  if (!fs.existsSync(jsonFile)) return;
  try {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM transactions').get();
    if (n === 0) {
      const parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
      replaceAllData({ ...structuredClone(DEFAULT_DATA), ...parsed });
    }
    fs.renameSync(jsonFile, `${jsonFile}.migrated`);
  } catch (err) {
    // Leave the JSON file in place so nothing is lost; it will be retried next launch.
    console.error('JSON migration failed:', err);
  }
}

function loadData() {
  const transactions = db
    .prepare('SELECT id, type, amount_cents, category, date, note, bucket_id FROM transactions ORDER BY date DESC')
    .all()
    .map(({ amount_cents, bucket_id, ...t }) => ({
      ...t,
      amount: fromCents(amount_cents),
      bucketId: bucket_id,
    }));

  const budgets = Object.fromEntries(
    db.prepare('SELECT category, limit_cents FROM budgets').all()
      .map((b) => [b.category, fromCents(b.limit_cents)]),
  );

  const settings = { ...DEFAULT_DATA.settings };
  for (const { key, value } of db.prepare('SELECT key, value FROM settings').all()) settings[key] = value;

  const bucketHistoryStmt = db.prepare(
    'SELECT date, amount_cents, note FROM bucket_history WHERE bucket_id = ? ORDER BY id',
  );
  const buckets = db
    .prepare('SELECT id, name, balance_cents, percent, target_cents, deadline FROM buckets ORDER BY rowid')
    .all()
    .map((b) => ({
      id: b.id,
      name: b.name,
      balance: fromCents(b.balance_cents),
      percent: b.percent,
      target: b.target_cents ? fromCents(b.target_cents) : null,
      deadline: b.deadline,
      history: bucketHistoryStmt.all(b.id)
        .map((h) => ({ date: h.date, amount: fromCents(h.amount_cents), note: h.note })),
    }));

  const savingsHistoryStmt = db.prepare(
    'SELECT date, amount_cents, note FROM savings_history WHERE savings_id = ? ORDER BY id',
  );
  const savings = db
    .prepare('SELECT id, name, balance_cents, percent, target_cents, deadline FROM savings ORDER BY rowid')
    .all()
    .map((s) => ({
      id: s.id,
      name: s.name,
      balance: fromCents(s.balance_cents),
      percent: s.percent,
      target: s.target_cents ? fromCents(s.target_cents) : null,
      deadline: s.deadline,
      history: savingsHistoryStmt.all(s.id)
        .map((h) => ({ date: h.date, amount: fromCents(h.amount_cents), note: h.note })),
    }));

  const summary = Object.fromEntries(
    Object.entries(moneySummaryCents()).map(([key, cents]) => [key, fromCents(cents)]),
  );

  return { transactions, budgets, buckets, savings, settings, summary };
}

function adjustSavings(id, deltaCents, date, note) {
  const jar = db.prepare('SELECT name, balance_cents FROM savings WHERE id = ?').get(String(id));
  if (!jar) throw new Error('Savings not found');
  if (jar.balance_cents + deltaCents < 0) {
    throw new Error(`"${jar.name}" only has ${(jar.balance_cents / 100).toFixed(2)} in it`);
  }
  db.prepare('UPDATE savings SET balance_cents = balance_cents + ? WHERE id = ?').run(deltaCents, String(id));
  db.prepare('INSERT INTO savings_history (savings_id, date, amount_cents, note) VALUES (?, ?, ?, ?)')
    .run(String(id), date, deltaCents, note);
}

function adjustBucket(id, deltaCents, date, note) {
  const bucket = db.prepare('SELECT name, balance_cents FROM buckets WHERE id = ?').get(String(id));
  if (!bucket) throw new Error('Bucket not found');
  if (bucket.balance_cents + deltaCents < 0) {
    throw new Error(`"${bucket.name}" only has ${(bucket.balance_cents / 100).toFixed(2)} in it`);
  }
  db.prepare('UPDATE buckets SET balance_cents = balance_cents + ? WHERE id = ?').run(deltaCents, String(id));
  db.prepare('INSERT INTO bucket_history (bucket_id, date, amount_cents, note) VALUES (?, ?, ?, ?)')
    .run(String(id), date, deltaCents, note);
}

function normalizePercent(percent) {
  if (percent === null || percent === undefined || percent === '') return null;
  const p = Number(percent);
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new Error('Percent must be between 0 and 100');
  return p;
}

function replaceAllData(data) {
  if (!isValidData(data)) throw new Error('That file is not a valid My Finances backup.');
  inTransaction(() => {
    db.exec(`DELETE FROM transactions; DELETE FROM bucket_history; DELETE FROM buckets;
      DELETE FROM savings_history; DELETE FROM savings; DELETE FROM budgets; DELETE FROM settings;`);

    // Backups made before goals moved into buckets still carry a separate `goals` list.
    const legacyGoals = (data.goals || []).map((g) => ({
      id: g.id,
      name: g.name,
      balance: g.saved || 0,
      percent: null,
      target: g.target,
      deadline: g.deadline,
      history: (g.history || []).map((h) => ({ ...h, note: h.amount > 0 ? 'Added' : 'Moved back to unassigned' })),
    }));

    const insertBucket = db.prepare(
      'INSERT INTO buckets (id, name, balance_cents, percent, target_cents, deadline) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertBucketHistory = db.prepare(
      'INSERT INTO bucket_history (bucket_id, date, amount_cents, note) VALUES (?, ?, ?, ?)',
    );
    const bucketIds = new Set();
    for (const b of [...(data.buckets || []), ...legacyGoals]) {
      const id = b.id || randomUUID();
      bucketIds.add(id);
      const goal = normalizeGoal(b.target, b.deadline);
      insertBucket.run(id, b.name, toCents(b.balance || 0), normalizePercent(b.percent), goal.targetCents, goal.deadline);
      for (const h of b.history || []) insertBucketHistory.run(id, h.date, toCents(h.amount), h.note || '');
    }

    const insertSavings = db.prepare(
      'INSERT INTO savings (id, name, balance_cents, percent, target_cents, deadline) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertSavingsHistory = db.prepare(
      'INSERT INTO savings_history (savings_id, date, amount_cents, note) VALUES (?, ?, ?, ?)',
    );
    for (const s of data.savings || []) {
      const id = s.id || randomUUID();
      const goal = normalizeGoal(s.target, s.deadline);
      insertSavings.run(id, s.name, toCents(s.balance || 0), normalizePercent(s.percent), goal.targetCents, goal.deadline);
      for (const h of s.history || []) insertSavingsHistory.run(id, h.date, toCents(h.amount), h.note || '');
    }

    const insertTx = db.prepare(
      'INSERT INTO transactions (id, type, amount_cents, category, date, note, bucket_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const t of data.transactions) {
      const bucketId = bucketIds.has(t.bucketId) ? t.bucketId : null;
      insertTx.run(t.id || randomUUID(), t.type, toCents(t.amount), t.category, t.date, t.note || '', bucketId);
    }

    const insertBudget = db.prepare('INSERT INTO budgets (category, limit_cents) VALUES (?, ?)');
    for (const [category, limit] of Object.entries(data.budgets)) insertBudget.run(category, toCents(limit));

    const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(data.settings || {})) insertSetting.run(key, String(value));
  });
}

function toCsv(transactions) {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = ['Date', 'Type', 'Category', 'Amount', 'Note'];
  const rows = [...transactions]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((t) => [t.date, t.type, t.category, t.amount.toFixed(2), t.note].map(cell).join(','));
  return [header.join(','), ...rows].join('\n');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'My Finances',
    backgroundColor: '#0f172a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.on('closed', () => {
    win = null;
    unlocked = false;
  });
  win.loadFile(path.join(__dirname, 'renderer', currentScreen()));
  win.webContents.on('did-finish-load', () => {
    if (unlocked && sync) win.webContents.send('sync:status', sync.status());
  });
}

function touchIdAvailable() {
  return process.platform === 'darwin' && systemPreferences.canPromptTouchID();
}

function pinFile() {
  return userFile('unlock-pin.json');
}

function readPinRecord() {
  const saved = readJson(pinFile());
  return saved?.salt && saved?.hash ? saved : null;
}

function normalizePin(pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4,6}$/.test(value)) throw new Error('Use a PIN with 4 to 6 digits.');
  return value;
}

function hashPin(pin, salt) {
  return scryptSync(pin, salt, 32).toString('hex');
}

function pinMatches(pin) {
  const saved = readPinRecord();
  if (!saved) return false;
  const actual = Buffer.from(hashPin(pin, saved.salt), 'hex');
  const expected = Buffer.from(saved.hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function lockFile() {
  return userFile('lock-settings.json');
}

function lockPrefs() {
  return readJson(lockFile());
}

function saveLockPrefs(next) {
  fs.writeFileSync(lockFile(), JSON.stringify({ ...lockPrefs(), ...next }));
}

function biometricEnabled() {
  return lockPrefs().biometricEnabled !== false;
}

function pinTurnedOff() {
  return lockPrefs().pinOff === true;
}

function biometricUnlockAvailable() {
  return touchIdAvailable() && biometricEnabled();
}

function unlockStatus() {
  return {
    touchId: biometricUnlockAvailable(),
    biometricAvailable: touchIdAvailable(),
    biometricEnabled: biometricEnabled(),
    hasPin: !!readPinRecord(),
  };
}

function lockSettings() {
  return unlockStatus();
}

function writePin(pin) {
  const salt = randomBytes(16).toString('hex');
  fs.writeFileSync(pinFile(), JSON.stringify({ salt, hash: hashPin(pin, salt) }));
  saveLockPrefs({ pinOff: false });
}

function savePin(pin, confirm) {
  const clean = normalizePin(pin);
  if (clean !== normalizePin(confirm)) throw new Error('Those PINs do not match.');
  writePin(clean);
}

function rememberAccount(auth) {
  saveAuth(auth);
  writePasskeys(readPasskeys().map((item) => (
    item.uid === auth.uid ? { ...item, ...auth } : item
  )));
}

function signedInAuth() {
  const auth = currentAuth();
  return auth?.email && auth?.refreshToken && auth?.uid ? auth : null;
}

function currentScreen() {
  if (!unlocked) return 'lock.html';
  return signedInAuth() ? 'index.html' : 'account.html';
}

function closeData() {
  sync?.stop();
  sync = null;
  schedulePush = () => {};
  if (db) {
    db.close();
    db = null;
  }
  openUid = null;
}

function startData() {
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  if (db && openUid === auth.uid) return;
  closeData();
  relocateSharedDb();
  fs.mkdirSync(userDir(auth.uid), { recursive: true });
  openDatabase(accountDbFile(auth.uid));
  openUid = auth.uid;
  sync = startFirebaseSync({
    authFile: authFile(),
    metaFile: path.join(userDir(auth.uid), 'firebase-sync.json'),
    loadLedger: () => {
      const { summary, ...ledger } = loadData();
      return ledger;
    },
    localCount: () => db.prepare(
      'SELECT (SELECT COUNT(*) FROM transactions) + (SELECT COUNT(*) FROM buckets) + (SELECT COUNT(*) FROM savings) + (SELECT COUNT(*) FROM budgets) AS n',
    ).get().n,
    replaceLedger: replaceAllData,
    onStatus: (text) => win?.webContents.send('sync:status', text),
    onRemote: () => win?.webContents.send('data:remote'),
  });
  schedulePush = sync.schedulePush;
}

async function accountStatus() {
  const described = await describeAuth(currentAuth());
  if (described.auth) saveAuth(described.auth);
  const owner = deviceOwnerUid();
  const ownerDb = owner ? accountDbFile(owner) : null;
  const legacyDb = fs.existsSync(userFile('finances.db')) || !!(ownerDb && fs.existsSync(ownerDb));
  return {
    signedIn: described.signedIn,
    email: described.email,
    canKeepDeviceData: !!(described.anonymous || (legacyDb && owner && owner === currentAuth().uid)),
  };
}

async function enterSignedInApp(auth) {
  closeData();
  saveAuth(auth);
  startData();
  win?.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  return { ok: true, email: auth.email };
}

function finishUnlock() {
  unlocked = true;
  if (signedInAuth()) startData();
  win?.loadFile(path.join(__dirname, 'renderer', currentScreen()));
}

const registerHandler = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => registerHandler(channel, async (...args) => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  if (!channel.startsWith('auth:') && !signedInAuth()) throw new Error('Sign in first');
  const result = await fn(...args);
  if (!channel.startsWith('auth:') && !['data:load', 'data:export', 'csv:export', 'clipboard:write'].includes(channel)) schedulePush();
  return result;
});

function lockRequired() {
  const status = unlockStatus();
  if (status.touchId || status.hasPin) return true;
  if (!status.biometricAvailable || !status.biometricEnabled || pinTurnedOff()) return false;
  return true;
}

registerHandler('auth:unlockStatus', async () => {
  const status = unlockStatus();
  if (!lockRequired()) {
    finishUnlock();
    return { ...status, skip: true };
  }
  return status;
});

registerHandler('auth:unlock', async () => {
  if (!biometricUnlockAvailable()) {
    if (!lockRequired()) {
      finishUnlock();
      return { ok: true };
    }
    return { ok: false, needsPin: true, hasPin: !!readPinRecord() };
  }
  try {
    await systemPreferences.promptTouchID('unlock My Finances');
    finishUnlock();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message, hasPin: !!readPinRecord() };
  }
});

registerHandler('auth:setPin', async (_e, pin, confirm) => {
  if (readPinRecord()) throw new Error('A PIN is already set.');
  savePin(pin, confirm);
  finishUnlock();
  return { ok: true };
});

registerHandler('auth:unlockPin', async (_e, pin) => {
  if (!readPinRecord()) throw new Error('Create a PIN first.');
  if (!pinMatches(normalizePin(pin))) return { ok: false, error: 'That PIN is incorrect.' };
  finishUnlock();
  return { ok: true };
});

ipcMain.handle('auth:pinStatus', () => lockSettings());

ipcMain.handle('auth:removePin', () => {
  if (!readPinRecord()) throw new Error('No PIN is set.');
  fs.unlinkSync(pinFile());
  saveLockPrefs({ pinOff: true });
  return lockSettings();
});

ipcMain.handle('auth:setBiometric', (_e, enabled) => {
  saveLockPrefs({ biometricEnabled: !!enabled });
  return lockSettings();
});

ipcMain.handle('auth:addPin', (_e, pin, confirm) => {
  if (readPinRecord()) throw new Error('A PIN is already set. Change it instead.');
  savePin(pin, confirm);
  return { hasPin: true };
});

ipcMain.handle('auth:changePin', (_e, current, pin, confirm) => {
  if (!readPinRecord()) throw new Error('Add a PIN first.');
  if (!pinMatches(normalizePin(current))) throw new Error('That PIN is incorrect.');
  savePin(pin, confirm);
  return { hasPin: true };
});

ipcMain.handle('auth:changeEmail', async (_e, currentPassword, newEmail) => {
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  const next = await changeEmail(auth, currentPassword, newEmail);
  rememberAccount(next);
  return { ok: true, email: next.email };
});

ipcMain.handle('auth:changePassword', async (_e, currentPassword, newPassword) => {
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  const next = await changePassword(auth, currentPassword, newPassword);
  rememberAccount(next);
  return { ok: true };
});

ipcMain.handle('auth:status', async () => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  return accountStatus();
});

ipcMain.handle('auth:signUp', async (_e, email, password) => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  return enterSignedInApp(await signUp(email, password));
});

ipcMain.handle('auth:signIn', async (_e, email, password) => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  return enterSignedInApp(await signIn(email, password));
});

ipcMain.handle('auth:link', async (_e, email, password) => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  const auth = currentAuth();
  if (!auth.refreshToken) throw new Error('There is no device data to attach to an account.');
  return enterSignedInApp(await linkAccount(auth, email, password));
});

ipcMain.handle('auth:reset', async (_e, email) => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  await resetPassword(email);
  return { ok: true };
});

ipcMain.handle('auth:passkeyStatus', async () => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  return passkeyStatus();
});

ipcMain.handle('auth:addPasskey', async () => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  await confirmPasskey('add a passkey for My Finances');
  const next = readPasskeys().filter((item) => item.uid !== auth.uid);
  next.push({
    id: randomUUID(),
    uid: auth.uid,
    email: auth.email,
    refreshToken: auth.refreshToken,
    idToken: auth.idToken,
    expiresAt: auth.expiresAt,
  });
  writePasskeys(next);
  return passkeyStatus();
});

ipcMain.handle('auth:signInPasskey', async (_e, email) => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  const wanted = String(email || '').trim().toLowerCase();
  const passkeys = readPasskeys().filter((item) => item?.uid && item?.refreshToken && item?.email);
  const match = wanted
    ? passkeys.find((item) => String(item.email).toLowerCase() === wanted)
    : passkeys.at(-1);
  if (!match) throw new Error('Add a passkey in Settings after you sign in with email.');
  await confirmPasskey('sign in to My Finances');
  const described = await describeAuth(match);
  if (!described.signedIn || !described.auth) throw new Error('That passkey could not open this account. Sign in with email, then add the passkey again.');
  writePasskeys(passkeys.map((item) => (item.uid === described.auth.uid ? { ...item, ...described.auth } : item)));
  return enterSignedInApp(described.auth);
});

ipcMain.handle('auth:removePasskey', async () => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  await confirmPasskey('remove the passkey for My Finances');
  writePasskeys(readPasskeys().filter((item) => item.uid !== auth.uid));
  return passkeyStatus();
});

ipcMain.handle('auth:signOut', async () => {
  if (!unlocked) throw new Error('Unlock My Finances with Touch ID first');
  closeData();
  saveAuth({});
  win?.loadFile(path.join(__dirname, 'renderer', 'account.html'));
  return { ok: true };
});

ipcMain.handle('auth:account', () => {
  const auth = signedInAuth();
  if (!auth) throw new Error('Sign in first');
  return { email: auth.email };
});

ipcMain.handle('data:load', () => loadData());

ipcMain.handle('tx:add', (_e, t) => {
  if (!['income', 'expense'].includes(t.type)) throw new Error('Invalid transaction type');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date)) throw new Error('Invalid date');
  const cents = requirePositiveCents(t.amount, 'Amount');
  // Only expenses can be paid out of a bucket; that bucket's balance drops by the same amount.
  const bucketId = t.type === 'expense' && t.bucketId ? String(t.bucketId) : null;
  inTransaction(() => {
    db.prepare(
      'INSERT INTO transactions (id, type, amount_cents, category, date, note, bucket_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(randomUUID(), t.type, cents, String(t.category), t.date, String(t.note || ''), bucketId);
    if (bucketId) adjustBucket(bucketId, -cents, t.date, `Spent: ${t.category}${t.note ? ` (${t.note})` : ''}`);
  });
});

ipcMain.handle('tx:delete', (_e, ids) => {
  const find = db.prepare(
    'SELECT t.type, t.amount_cents, t.category, t.bucket_id, b.id AS bucket_exists FROM transactions t LEFT JOIN buckets b ON b.id = t.bucket_id WHERE t.id = ?',
  );
  const stmt = db.prepare('DELETE FROM transactions WHERE id = ?');
  return inTransaction(() => ids.reduce((count, id) => {
    const tx = find.get(String(id));
    // Deleting an expense that was paid from a bucket puts the money back in that bucket.
    if (tx?.bucket_exists) adjustBucket(tx.bucket_id, tx.amount_cents, today(), `Refund: deleted ${tx.category} expense`);
    return count + Number(stmt.run(String(id)).changes);
  }, 0));
});

ipcMain.handle('budget:set', (_e, category, limit) => {
  db.prepare(
    'INSERT INTO budgets (category, limit_cents) VALUES (?, ?) ON CONFLICT(category) DO UPDATE SET limit_cents = excluded.limit_cents',
  ).run(String(category), requirePositiveCents(limit, 'Budget limit'));
});

ipcMain.handle('budget:delete', (_e, category) => {
  db.prepare('DELETE FROM budgets WHERE category = ?').run(String(category));
});

ipcMain.handle('settings:set', (_e, key, value) => {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(String(key), String(value));
});

ipcMain.handle('bucket:add', (_e, b) => {
  const name = String(b.name || '').trim();
  if (!name) throw new Error('Bucket name is required');
  const goal = normalizeGoal(b.target, b.deadline);
  db.prepare('INSERT INTO buckets (id, name, percent, target_cents, deadline) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), name, normalizePercent(b.percent), goal.targetCents, goal.deadline);
});

ipcMain.handle('bucket:setGoal', (_e, id, target, deadline) => {
  const goal = normalizeGoal(target, deadline);
  db.prepare('UPDATE buckets SET target_cents = ?, deadline = ? WHERE id = ?')
    .run(goal.targetCents, goal.deadline, String(id));
});

ipcMain.handle('bucket:setPercent', (_e, id, percent) => {
  db.prepare('UPDATE buckets SET percent = ? WHERE id = ?').run(normalizePercent(percent), String(id));
});

ipcMain.handle('bucket:delete', (_e, id) => {
  db.prepare('DELETE FROM buckets WHERE id = ?').run(String(id));
});

ipcMain.handle('bucket:adjust', (_e, id, amount, date) => {
  const cents = toCents(amount);
  if (!Number.isFinite(cents) || cents === 0) throw new Error('Enter an amount');
  inTransaction(() => {
    if (cents > 0) requireAvailable(cents);
    adjustBucket(id, cents, date, cents > 0 ? 'Added' : 'Moved back to unassigned');
  });
});

ipcMain.handle('bucket:transfer', (_e, fromId, toId, amount, date) => {
  if (fromId === toId) throw new Error('Pick two different buckets');
  const cents = requirePositiveCents(amount, 'Amount');
  inTransaction(() => {
    const name = (id) => db.prepare('SELECT name FROM buckets WHERE id = ?').get(String(id))?.name;
    adjustBucket(fromId, -cents, date, `Moved to ${name(toId)}`);
    adjustBucket(toId, cents, date, `Moved from ${name(fromId)}`);
  });
});

// Splits an amount across buckets by their percent; returns what was allocated vs. left over.
// With `bucketIds`, only those buckets get money: each gets its own percent and the rest stays unassigned,
// unless their percents add up to more than 100%, in which case they're scaled down to fit.
ipcMain.handle('savings:add', (_e, s) => {
  const name = String(s.name || '').trim();
  if (!name) throw new Error('Savings name is required');
  const goal = normalizeGoal(s.target, s.deadline);
  db.prepare('INSERT INTO savings (id, name, percent, target_cents, deadline) VALUES (?, ?, ?, ?, ?)')
    .run(randomUUID(), name, normalizePercent(s.percent), goal.targetCents, goal.deadline);
});

ipcMain.handle('savings:setPercent', (_e, id, percent) => {
  db.prepare('UPDATE savings SET percent = ? WHERE id = ?').run(normalizePercent(percent), String(id));
});

ipcMain.handle('savings:setGoal', (_e, id, target, deadline) => {
  const goal = normalizeGoal(target, deadline);
  db.prepare('UPDATE savings SET target_cents = ?, deadline = ? WHERE id = ?')
    .run(goal.targetCents, goal.deadline, String(id));
});

ipcMain.handle('savings:delete', (_e, id) => {
  db.prepare('DELETE FROM savings WHERE id = ?').run(String(id));
});

ipcMain.handle('savings:adjust', (_e, id, amount, date) => {
  const cents = toCents(amount);
  if (!Number.isFinite(cents) || cents === 0) throw new Error('Enter an amount');
  inTransaction(() => {
    if (cents > 0) requireAvailable(cents);
    adjustSavings(id, cents, date, cents > 0 ? 'Added' : 'Taken out');
  });
});

ipcMain.handle('savings:split', (_e, amount, date, note, savingsIds) => {
  const cents = requirePositiveCents(amount, 'Amount');
  let targets = db.prepare('SELECT id, percent FROM savings WHERE percent > 0 ORDER BY percent DESC').all();
  const scaled = Array.isArray(savingsIds);
  if (scaled) {
    const wanted = new Set(savingsIds.map(String));
    targets = targets.filter((s) => wanted.has(s.id));
    if (!targets.length) throw new Error('Tick at least one savings jar to split into');
  } else if (!targets.length) {
    throw new Error('Give at least one savings jar a percent first');
  }
  const totalPercent = targets.reduce((sum, s) => sum + s.percent, 0);
  if (!scaled && totalPercent > 100.0001) {
    throw new Error(`Savings percents add up to ${totalPercent}%, which is over 100%`);
  }

  const allocated = Math.round((cents * Math.min(totalPercent, 100)) / 100);
  const base = scaled ? Math.max(totalPercent, 100) : 100;
  const shares = targets.map((s) => Math.floor((cents * s.percent) / base));
  shares[0] += allocated - shares.reduce((a, s) => a + s, 0);

  inTransaction(() => {
    requireAvailable(allocated);
    targets.forEach((s, i) => {
      if (shares[i] > 0) adjustSavings(s.id, shares[i], date, note || 'Split');
    });
  });
  return { allocated: fromCents(allocated), unassigned: fromCents(cents - allocated) };
});

ipcMain.handle('bucket:split', (_e, amount, date, note, bucketIds) => {
  const cents = requirePositiveCents(amount, 'Amount');
  let targets = db.prepare('SELECT id, percent FROM buckets WHERE percent > 0 ORDER BY percent DESC').all();
  const scaled = Array.isArray(bucketIds);
  if (scaled) {
    const wanted = new Set(bucketIds.map(String));
    targets = targets.filter((b) => wanted.has(b.id));
    if (!targets.length) throw new Error('Tick at least one bucket to split into');
  } else if (!targets.length) {
    throw new Error('Give at least one bucket a percent first');
  }
  const totalPercent = targets.reduce((sum, b) => sum + b.percent, 0);
  if (!scaled && totalPercent > 100.0001) {
    throw new Error(`Bucket percents add up to ${totalPercent}%, which is over 100%`);
  }

  const allocated = Math.round((cents * Math.min(totalPercent, 100)) / 100);
  const base = scaled ? Math.max(totalPercent, 100) : 100;
  const shares = targets.map((b) => Math.floor((cents * b.percent) / base));
  // Rounding leftovers go to the largest bucket so every cent is accounted for.
  shares[0] += allocated - shares.reduce((a, s) => a + s, 0);

  inTransaction(() => {
    requireAvailable(allocated);
    targets.forEach((b, i) => {
      if (shares[i] > 0) adjustBucket(b.id, shares[i], date, note || 'Split');
    });
  });
  return { allocated: fromCents(allocated), unassigned: fromCents(cents - allocated) };
});

ipcMain.handle('data:export', async () => {
  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: `finances-backup-${stamp}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return false;
  fs.writeFileSync(filePath, JSON.stringify(loadData(), null, 2));
  return true;
});

ipcMain.handle('data:import', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePaths.length) return null;
  const parsed = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
  replaceAllData({ ...structuredClone(DEFAULT_DATA), ...parsed });
  return loadData();
});

ipcMain.handle('clipboard:write', (_e, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});

ipcMain.handle('csv:export', async () => {
  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: `transactions-${stamp}.csv`,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return false;
  fs.writeFileSync(filePath, toCsv(loadData().transactions));
  return true;
});

app.whenReady().then(() => {
  const dockIcon = path.join(__dirname, 'assets', 'dock-icon.png');
  if (app.dock && fs.existsSync(dockIcon)) app.dock.setIcon(dockIcon);
  relocateSharedDb();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  sync?.stop();
  db?.close();
});
