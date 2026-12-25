const https = require('https');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { apiKey, databaseURL } = require('./firebase-config');

// First link keeps data already on this Mac. After that, the newer cloud copy wins.
function chooseAction({ remote, localCount, metaUpdatedAt }) {
  if (!remote || !remote.ledger) return 'push';
  const remoteAt = Number(remote.updatedAt) || 0;
  const localAt = Number(metaUpdatedAt) || 0;
  if (localAt && remoteAt > localAt) return 'pull';
  if (!localAt && localCount === 0) return 'pull';
  if (!localAt && localCount > 0) return 'push';
  return 'idle';
}

// Realtime Database stores lists as maps and omits empty objects such as budgets: {}.
function asList(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    return Object.keys(value).sort((a, b) => Number(a) - Number(b)).map((key) => value[key]);
  }
  return [];
}

function normalizeLedger(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const budgets = raw.budgets && typeof raw.budgets === 'object' && !Array.isArray(raw.budgets)
    ? raw.budgets
    : {};
  const settings = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
    ? raw.settings
    : { currency: 'USD' };
  return {
    ...raw,
    transactions: asList(raw.transactions),
    buckets: asList(raw.buckets).map((bucket) => (
      bucket && typeof bucket === 'object' ? { ...bucket, history: asList(bucket.history) } : bucket
    )),
    savings: asList(raw.savings).map((jar) => (
      jar && typeof jar === 'object' ? { ...jar, history: asList(jar.history) } : jar
    )),
    budgets,
    settings,
  };
}

function normalizeRemote(remote) {
  if (!remote?.ledger) return remote;
  return { ...remote, ledger: normalizeLedger(remote.ledger) };
}

function request(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      method,
      hostname: u.hostname,
      path: `${u.pathname}${u.search}`,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let parsed = null;
        if (text) {
          try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
        }
        if (res.statusCode >= 400) {
          const detail = parsed?.error?.message || parsed?.error || text.slice(0, 180);
          reject(new Error(`${res.statusCode} ${detail}`));
        } else {
          resolve(parsed);
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function startFirebaseSync({ authFile, metaFile, loadLedger, localCount, replaceLedger, onStatus, onRemote }) {
  let auth = readJson(authFile);
  let meta = readJson(metaFile);
  let status = 'Cloud: connecting…';
  let stopped = false;
  let stream = null;
  let pushing = false;
  let pushAgain = false;
  let applyingRemote = false;
  let retryMs = 2000;
  const ownWrites = new Set();

  function setStatus(text) {
    status = text;
    onStatus(text);
  }

  async function idToken() {
    if (auth?.idToken && auth.expiresAt > Date.now() + 60_000) return auth.idToken;
    if (!auth?.refreshToken) {
      throw new Error('Sign in first');
    } else {
      const refreshed = await request(
        `https://securetoken.googleapis.com/v1/token?key=${apiKey}`,
        {
          method: 'POST',
          body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(auth.refreshToken)}`,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        },
      );
      auth = {
        uid: refreshed.user_id,
        refreshToken: refreshed.refresh_token || auth.refreshToken,
        idToken: refreshed.id_token,
        expiresAt: Date.now() + Number(refreshed.expires_in) * 1000,
      };
    }
    fs.writeFileSync(authFile, JSON.stringify(auth));
    return auth.idToken;
  }

  function ledgerUrl(token) {
    return `${databaseURL}/users/${auth.uid}/ledger.json?auth=${encodeURIComponent(token)}`;
  }

  async function pushOnce() {
    const token = await idToken();
    const writeId = randomUUID();
    ownWrites.add(writeId);
    const written = await request(ledgerUrl(token), {
      method: 'PUT',
      body: JSON.stringify({
        writeId,
        updatedAt: { '.sv': 'timestamp' },
        ledger: loadLedger(),
      }),
      headers: { 'Content-Type': 'application/json' },
    });
    meta = { updatedAt: written.updatedAt, writeId };
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    setStatus('Cloud: synced');
    retryMs = 2000;
  }

  async function pushNow() {
    if (applyingRemote || stopped) return;
    if (pushing) {
      pushAgain = true;
      return;
    }
    pushing = true;
    setStatus('Cloud: syncing…');
    try {
      do {
        pushAgain = false;
        await pushOnce();
      } while (pushAgain && !stopped);
    } catch (err) {
      console.error('Firebase sync:', err.message);
      setStatus(cloudError(err));
    } finally {
      pushing = false;
    }
  }

  let pushTimer = null;
  function schedulePush() {
    if (applyingRemote || stopped) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushNow, 400);
  }

  function applyRemote(remote) {
    if (!remote?.ledger || remote.writeId === meta.writeId || ownWrites.has(remote.writeId)) return;
    if (meta.updatedAt && Number(remote.updatedAt) <= Number(meta.updatedAt)) return;
    applyingRemote = true;
    try {
      replaceLedger(remote.ledger);
      meta = { updatedAt: remote.updatedAt, writeId: remote.writeId };
      fs.writeFileSync(metaFile, JSON.stringify(meta));
      setStatus('Cloud: synced');
      onRemote();
    } finally {
      applyingRemote = false;
    }
  }

  async function connect() {
    if (stopped) return;
    try {
      const token = await idToken();
      const remote = normalizeRemote(await request(ledgerUrl(token)));
      const action = chooseAction({ remote, localCount: localCount(), metaUpdatedAt: meta.updatedAt });
      if (action === 'pull') applyRemote(remote);
      else if (action === 'push') await pushOnce();
      else setStatus('Cloud: synced');
      retryMs = 2000;
      listen();
    } catch (err) {
      console.error('Firebase sync:', err.message);
      setStatus(cloudError(err));
      if (!stopped) {
        setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 30000);
      }
    }
  }

  function listen() {
    if (stopped) return;
    idToken().then((token) => {
      if (stopped) return;
      const u = new URL(ledgerUrl(token));
      stream = https.request({
        method: 'GET',
        hostname: u.hostname,
        path: `${u.pathname}${u.search}`,
        headers: { Accept: 'text/event-stream' },
      }, (res) => {
        if (res.statusCode >= 400) {
          setStatus(res.statusCode === 401 || res.statusCode === 403
            ? 'Cloud: publish database rules, then restart'
            : 'Cloud: offline');
          res.resume();
          setTimeout(connect, retryMs);
          return;
        }
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString();
          let splitAt;
          while ((splitAt = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, splitAt);
            buf = buf.slice(splitAt + 2);
            const event = block.match(/^event: (.+)$/m)?.[1];
            const dataLine = block.match(/^data: (.+)$/m)?.[1];
            if (event === 'put' && dataLine) {
              const payload = JSON.parse(dataLine);
              if (payload.path === '/') applyRemote(normalizeRemote(payload.data));
            }
          }
        });
        res.on('end', () => {
          if (!stopped) setTimeout(connect, retryMs);
        });
      });
      stream.on('error', () => {
        if (!stopped) {
          setTimeout(connect, retryMs);
          retryMs = Math.min(retryMs * 2, 30000);
        }
      });
      stream.end();
    }).catch((err) => {
      console.error('Firebase sync:', err.message);
      setStatus(cloudError(err));
      if (!stopped) setTimeout(connect, retryMs);
    });
  }

  connect();

  return {
    schedulePush,
    status: () => status,
    stop() {
      stopped = true;
      clearTimeout(pushTimer);
      stream?.destroy();
    },
  };
}

function cloudError(err) {
  const message = String(err.message || err);
  if (message.includes('PASSWORD_LOGIN_DISABLED') || message.includes('OPERATION_NOT_ALLOWED')) {
    return 'Cloud: enable Email/Password sign-in in Firebase';
  }
  if (message.includes('ADMIN_ONLY_OPERATION') || message.includes('CONFIGURATION_NOT_FOUND')) {
    return 'Cloud: enable Email/Password sign-in in Firebase';
  }
  if (message.includes('Sign in first')) return 'Cloud: sign in';
  if (message.includes('Permission denied') || message.includes('401') || message.includes('403')) {
    return 'Cloud: publish database rules, then restart';
  }
  return 'Cloud: offline';
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

module.exports = { startFirebaseSync, chooseAction };
