const form = document.querySelector('#account-form');
const email = document.querySelector('#email');
const password = document.querySelector('#password');
const lead = document.querySelector('#lead');
const keep = document.querySelector('#keep');
const msg = document.querySelector('#msg');
const buttons = [...document.querySelectorAll('button')];

function setBusy(busy) {
  buttons.forEach((button) => { button.disabled = busy; });
}

function showError(err) {
  msg.textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

async function run(action) {
  setBusy(true);
  msg.textContent = '';
  try {
    await action();
  } catch (err) {
    showError(err);
    setBusy(false);
  }
}

document.querySelector('#passkey').addEventListener('click', () => {
  run(() => window.api.signInPasskey(email.value));
});

form.addEventListener('submit', (event) => {
  event.preventDefault();
  run(() => window.api.signIn(email.value, password.value));
});

document.querySelector('#create').addEventListener('click', () => {
  run(() => window.api.signUp(email.value, password.value));
});

keep.addEventListener('click', () => {
  run(() => window.api.linkAccount(email.value, password.value));
});

document.querySelector('#reset').addEventListener('click', () => {
  run(async () => {
    await window.api.resetPassword(email.value);
    msg.textContent = 'If that email has an account, a reset link is on the way.';
    setBusy(false);
  });
});

(async () => {
  const status = await window.api.accountStatus();
  if (status.signedIn) return;
  if (status.canKeepDeviceData) {
    lead.textContent = 'Create an account to keep the finances already on this device. Signing in opens a different account instead.';
    keep.hidden = false;
  }
})();
