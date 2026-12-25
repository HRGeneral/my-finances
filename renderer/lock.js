const retry = document.querySelector('#retry');
const msg = document.querySelector('#msg');
const lead = document.querySelector('#lead');
const pinForm = document.querySelector('#pin-form');
const pin = document.querySelector('#pin');
const confirmWrap = document.querySelector('#confirm-wrap');
const confirm = document.querySelector('#confirm');
const pinSubmit = document.querySelector('#pin-submit');

function showPin(hasPin, keepTouchId) {
  retry.hidden = !keepTouchId;
  pinForm.style.display = 'block';
  lead.textContent = keepTouchId
    ? 'Use Touch ID or enter your PIN to open your finances.'
    : hasPin
      ? 'Enter your PIN to open your finances.'
      : 'This Mac has no Touch ID or Face ID. Create a quick PIN to open your finances.';
  confirmWrap.hidden = hasPin;
  confirm.required = !hasPin;
  pinSubmit.textContent = hasPin ? 'Unlock' : 'Save PIN';
  if (!keepTouchId) pin.focus();
}

async function tryUnlock() {
  retry.disabled = true;
  msg.textContent = 'Waiting for Touch ID…';
  const result = await window.api.unlock();
  if (result.ok) return;
  if (result.needsPin) {
    showPin(result.hasPin);
    msg.textContent = '';
    return;
  }
  retry.disabled = false;
  if (result.hasPin) showPin(true, true);
  msg.textContent = 'Touch ID was cancelled. Try again to open My Finances.';
}

retry.addEventListener('click', tryUnlock);
pinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  pinSubmit.disabled = true;
  msg.textContent = '';
  try {
    const creating = !confirmWrap.hidden;
    const result = creating
      ? await window.api.setPin(pin.value, confirm.value)
      : await window.api.unlockPin(pin.value);
    if (result?.ok) return;
    msg.textContent = result?.error || 'That PIN is incorrect.';
  } catch (err) {
    msg.textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
  pinSubmit.disabled = false;
  pin.select();
});

(async () => {
  const status = await window.api.unlockStatus();
  if (status.skip || status.ok) return;
  if (!status.touchId) {
    showPin(status.hasPin);
    return;
  }
  if (status.hasPin) showPin(true, true);
  tryUnlock();
})();
