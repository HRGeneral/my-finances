const { apiKey } = require('./firebase-config');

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
  return text.replace(/^\d+\s*/, '') || 'Account request failed.';
}

function request(url, body) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const payload = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request({
      method: 'POST',
      hostname: u.hostname,
      path: `${u.pathname}${u.search}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let parsed = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: { message: text } }; }
        if (res.statusCode >= 400) reject(new Error(authError(parsed?.error?.message || text)));
        else resolve(parsed);
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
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

function sessionFrom(result, email) {
  return {
    uid: result.localId,
    email: result.email || email,
    refreshToken: result.refreshToken,
    idToken: result.idToken,
    expiresAt: Date.now() + Number(result.expiresIn) * 1000,
  };
}

function refreshForm(refreshToken) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const payload = `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`;
    const req = https.request({
      method: 'POST',
      hostname: 'securetoken.googleapis.com',
      path: `/v1/token?key=${apiKey}`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (res.statusCode >= 400) reject(new Error(authError(parsed?.error?.message || 'Cloud sign-in failed')));
        else resolve(parsed);
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function lookup(idToken) {
  const result = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
    { idToken },
  );
  return result.users?.[0] || null;
}

async function ensureFresh(auth) {
  if (auth?.idToken && auth.expiresAt > Date.now() + 60_000) return auth;
  const refreshed = await refreshForm(auth.refreshToken);
  return {
    ...auth,
    uid: refreshed.user_id,
    refreshToken: refreshed.refresh_token || auth.refreshToken,
    idToken: refreshed.id_token,
    expiresAt: Date.now() + Number(refreshed.expires_in) * 1000,
  };
}

async function signUp(email, password) {
  const cleanEmail = normalizeEmail(email);
  const result = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`,
    { email: cleanEmail, password: normalizePassword(password), returnSecureToken: true },
  );
  return sessionFrom(result, cleanEmail);
}

async function signIn(email, password) {
  const cleanEmail = normalizeEmail(email);
  const result = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    { email: cleanEmail, password: String(password || ''), returnSecureToken: true },
  );
  return sessionFrom(result, cleanEmail);
}

async function linkAccount(auth, email, password) {
  const fresh = await ensureFresh(auth);
  const cleanEmail = normalizeEmail(email);
  const result = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${apiKey}`,
    { idToken: fresh.idToken, email: cleanEmail, password: normalizePassword(password), returnSecureToken: true },
  );
  return sessionFrom({ ...result, localId: result.localId || fresh.uid }, cleanEmail);
}

async function resetPassword(email) {
  await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${apiKey}`,
    { requestType: 'PASSWORD_RESET', email: normalizeEmail(email) },
  );
}

async function changeEmail(auth, currentPassword, newEmail) {
  const cleanEmail = normalizeEmail(newEmail);
  if (cleanEmail === String(auth?.email || '').trim().toLowerCase()) {
    throw new Error('That is already your email.');
  }
  const fresh = await signIn(auth.email, currentPassword);
  const result = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${apiKey}`,
    { idToken: fresh.idToken, email: cleanEmail, returnSecureToken: true },
  );
  return sessionFrom({ ...result, localId: result.localId || fresh.uid }, cleanEmail);
}

async function changePassword(auth, currentPassword, newPassword) {
  const next = normalizePassword(newPassword);
  if (next === String(currentPassword || '')) throw new Error('Choose a different password.');
  const fresh = await signIn(auth.email, currentPassword);
  const result = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${apiKey}`,
    { idToken: fresh.idToken, password: next, returnSecureToken: true },
  );
  return sessionFrom({ ...result, localId: result.localId || fresh.uid }, fresh.email);
}

async function describeAuth(auth) {
  if (!auth?.refreshToken) return { signedIn: false, email: null, anonymous: false };
  try {
    const fresh = await ensureFresh(auth);
    const user = await lookup(fresh.idToken);
    const email = user?.email || fresh.email || null;
    return {
      signedIn: !!email,
      email,
      anonymous: !email,
      auth: { ...fresh, email },
    };
  } catch {
    return { signedIn: false, email: null, anonymous: !!auth.refreshToken, auth };
  }
}

module.exports = {
  signUp,
  signIn,
  linkAccount,
  resetPassword,
  changeEmail,
  changePassword,
  describeAuth,
  ensureFresh,
  authError,
};
