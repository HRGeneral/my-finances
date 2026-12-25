const EXPENSE_CATEGORIES = [
  'Housing', 'Groceries', 'Dining Out', 'Transport', 'Utilities', 'Subscriptions',
  'Entertainment', 'Shopping', 'Health', 'Debt Payments', 'Other',
];
const INCOME_CATEGORIES = ['Salary', 'Freelance', 'Investments', 'Gifts', 'Refunds', 'Other'];

let state;
const selectedTx = new Set();
let visibleTxIds = [];

const $ = (sel) => document.querySelector(sel);
const today = () => new Date().toLocaleDateString('en-CA');
const thisMonth = () => today().slice(0, 7);
const round2 = (n) => Math.round(n * 100) / 100;
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: state.settings.currency || 'USD' }).format(n);
const monthLabel = (month, opts = { month: 'long', year: 'numeric' }) =>
  new Date(`${month}-01T00:00`).toLocaleString(undefined, opts);

// Runs a database call, reports any error, then reloads state from SQLite.
async function mutate(call) {
  let result;
  try {
    result = await call;
  } catch (err) {
    alert(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
  state = await window.api.load();
  render();
  return result;
}

function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function monthTotals(month) {
  let income = 0;
  let expense = 0;
  const byCat = {};
  for (const t of state.transactions) {
    if (!t.date.startsWith(month)) continue;
    if (t.type === 'income') {
      income += t.amount;
    } else {
      expense += t.amount;
      byCat[t.category] = (byCat[t.category] || 0) + t.amount;
    }
  }
  return { income, expense, byCat };
}

function monthsUntil(dateStr) {
  const days = (new Date(`${dateStr}T00:00`) - new Date()) / 86400000;
  return days > 0 ? Math.max(1, days / 30.44) : 0;
}

/* ---------- Navigation ---------- */

function showView(name) {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  render();
}

document.querySelectorAll('.nav-btn').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.view)));

/* ---------- Dashboard ---------- */

function renderDashboard() {
  const month = $('#month-picker').value || thisMonth();
  const { income, expense, byCat } = monthTotals(month);
  const net = income - expense;

  $('#sum-income').textContent = fmt(income);
  $('#sum-expense').textContent = fmt(expense);
  $('#sum-net').textContent = fmt(net);
  $('#sum-net').className = net >= 0 ? 'pos' : 'neg';
  $('#sum-rate').textContent = income > 0 ? `${Math.round((net / income) * 100)}%` : '—';

  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  $('#category-breakdown').innerHTML = cats.length
    ? cats.map(([cat, amt]) => {
        const limit = state.budgets[cat];
        const pct = limit ? Math.min(100, (amt / limit) * 100) : (amt / expense) * 100;
        const status = limit ? (amt > limit ? 'over' : pct >= 80 ? 'warn' : 'ok') : '';
        return `
          <div class="bar-row">
            <div class="bar-label"><span>${esc(cat)}</span><span>${fmt(amt)}${limit ? ` / ${fmt(limit)}` : ''}</span></div>
            <div class="bar"><div class="bar-fill ${status}" style="width:${pct}%"></div></div>
          </div>`;
      }).join('')
    : '<p class="empty">No expenses recorded for this month.</p>';

  const bucketTotal = state.buckets.reduce((sum, b) => sum + b.balance, 0);
  $('#dash-buckets').innerHTML = state.buckets.length
    ? state.buckets.map((b) => {
        // Buckets with a goal show progress toward it; others show their share of all bucket money.
        const pct = b.target
          ? Math.min(100, (b.balance / b.target) * 100)
          : bucketTotal ? (b.balance / bucketTotal) * 100 : 0;
        return `
          <div class="bar-row">
            <div class="bar-label"><span>${esc(b.name)}</span><span>${fmt(b.balance)}${b.target ? ` / ${fmt(b.target)} goal` : ''}</span></div>
            <div class="bar"><div class="bar-fill ${b.target && pct >= 100 ? 'ok' : ''}" style="width:${pct}%"></div></div>
          </div>`;
      }).join('')
    : '<p class="empty">No buckets yet. Create one under Buckets.</p>';

  const savings = state.savings || [];
  const savingsTotal = savings.reduce((sum, s) => sum + s.balance, 0);
  $('#dash-savings').innerHTML = savings.length
    ? savings.map((s) => {
        const pct = s.target
          ? Math.min(100, (s.balance / s.target) * 100)
          : savingsTotal ? (s.balance / savingsTotal) * 100 : 0;
        return `
          <div class="bar-row">
            <div class="bar-label"><span>${esc(s.name)}</span><span>${fmt(s.balance)}${s.target ? ` / ${fmt(s.target)} goal` : ''}</span></div>
            <div class="bar"><div class="bar-fill ${s.target && pct >= 100 ? 'ok' : ''}" style="width:${pct}%"></div></div>
          </div>`;
      }).join('')
    : '<p class="empty">No savings yet. Create one under Savings and leave it there.</p>';

  drawTrendChart(month);
}

function drawTrendChart(endMonth) {
  const canvas = $('#trend-chart');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(endMonth, i - 5));
  const data = months.map(monthTotals);
  const max = Math.max(1, ...data.flatMap((d) => [d.income, d.expense]));
  const pad = { top: 10, bottom: 24, left: 8, right: 8 };
  const chartH = h - pad.top - pad.bottom;
  const groupW = (w - pad.left - pad.right) / months.length;
  const barW = Math.min(26, groupW / 3);

  ctx.font = '11px system-ui';
  ctx.textAlign = 'center';
  months.forEach((m, i) => {
    const cx = pad.left + groupW * i + groupW / 2;
    const bars = [
      [data[i].income, '#22c55e', cx - barW - 2],
      [data[i].expense, '#ef4444', cx + 2],
    ];
    for (const [val, color, x] of bars) {
      const bh = (val / max) * chartH;
      ctx.fillStyle = color;
      ctx.fillRect(x, pad.top + chartH - bh, barW, bh);
    }
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(monthLabel(m, { month: 'short' }), cx, h - 6);
  });
}

$('#month-picker').addEventListener('input', renderDashboard);
window.addEventListener('resize', () => drawTrendChart($('#month-picker').value || thisMonth()));

/* ---------- Transactions ---------- */

function populateTxCategories() {
  const cats = $('#tx-type').value === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
  $('#tx-category').innerHTML = cats.map((c) => `<option>${c}</option>`).join('');
}

function updateSplitOption() {
  const canSplit = $('#tx-type').value === 'income' && state.buckets.some((b) => b.percent > 0);
  $('#tx-split-label').hidden = !canSplit;
  const canSplitSavings = $('#tx-type').value === 'income' && (state.savings || []).some((s) => s.percent > 0);
  $('#tx-split-savings-label').hidden = !canSplitSavings;

  const canPayFromBucket = $('#tx-type').value === 'expense' && state.buckets.length > 0;
  const selected = $('#tx-bucket').value;
  $('#tx-bucket').innerHTML = '<option value="">Paid from: unassigned money</option>' +
    state.buckets.map((b) => `<option value="${esc(b.id)}">Paid from: ${esc(b.name)} (${fmt(b.balance)})</option>`).join('');
  $('#tx-bucket').value = state.buckets.some((b) => b.id === selected) ? selected : '';
  $('#tx-bucket').hidden = !canPayFromBucket;
}

$('#tx-type').addEventListener('change', () => {
  populateTxCategories();
  updateSplitOption();
});

$('#tx-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = round2(parseFloat($('#tx-amount').value));
  if (!(amount > 0)) return;
  const tx = {
    type: $('#tx-type').value,
    amount,
    category: $('#tx-category').value,
    date: $('#tx-date').value,
    note: $('#tx-note').value.trim(),
    bucketId: $('#tx-bucket').hidden ? null : $('#tx-bucket').value || null,
  };
  $('#tx-amount').value = '';
  $('#tx-note').value = '';
  $('#tx-amount').focus();
  const split = !$('#tx-split-label').hidden && $('#tx-split').checked;
  const splitSavings = !$('#tx-split-savings-label').hidden && $('#tx-split-savings').checked;
  $('#tx-split').checked = false;
  $('#tx-split-savings').checked = false;
  await mutate((async () => {
    await window.api.addTransaction(tx);
    if (split) await window.api.splitIntoBuckets(tx.amount, tx.date, `Split: ${tx.category}`);
    if (splitSavings) await window.api.splitIntoSavings(tx.amount, tx.date, `Split: ${tx.category}`);
  })());
});

function bucketTag(t) {
  const bucket = t.bucketId && state.buckets.find((b) => b.id === t.bucketId);
  return bucket ? `<span class="tag">from ${esc(bucket.name)}</span>` : '';
}

function renderTransactions() {
  const q = $('#tx-search').value.trim().toLowerCase();
  const type = $('#tx-filter-type').value;
  const month = $('#tx-filter-month').value;
  const rows = state.transactions
    .filter((t) =>
      (!type || t.type === type) &&
      (!month || t.date.startsWith(month)) &&
      (!q || `${t.category} ${t.note}`.toLowerCase().includes(q)))
    .sort((a, b) => b.date.localeCompare(a.date));

  visibleTxIds = rows.map((t) => t.id);
  for (const id of selectedTx) if (!visibleTxIds.includes(id)) selectedTx.delete(id);

  $('#tx-body').innerHTML = rows.length
    ? rows.map((t) => `
        <tr class="${selectedTx.has(t.id) ? 'selected' : ''}">
          <td><input type="checkbox" data-select-tx="${esc(t.id)}" ${selectedTx.has(t.id) ? 'checked' : ''}></td>
          <td>${esc(t.date)}</td>
          <td>${esc(t.category)}</td>
          <td>${esc(t.note)}${bucketTag(t)}</td>
          <td class="num ${t.type === 'income' ? 'pos' : 'neg'}">${t.type === 'income' ? '+' : '−'}${fmt(t.amount)}</td>
          <td class="num"><button class="danger-btn" data-delete-tx="${esc(t.id)}">Delete</button></td>
        </tr>`).join('')
    : '<tr><td colspan="6" class="empty">No transactions found.</td></tr>';

  $('#tx-select-all').checked = rows.length > 0 && rows.every((t) => selectedTx.has(t.id));
  $('#tx-delete-selected').hidden = selectedTx.size === 0;
  $('#tx-delete-selected').textContent = `Delete selected (${selectedTx.size})`;
}

async function deleteTransactions(ids) {
  const label = ids.length === 1
    ? (() => {
        const t = state.transactions.find((x) => x.id === ids[0]);
        return `${t.category} ${fmt(t.amount)} on ${t.date}`;
      })()
    : `${ids.length} transactions`;
  if (!confirm(`Delete ${label}? This can't be undone.`)) return;
  ids.forEach((id) => selectedTx.delete(id));
  await mutate(window.api.deleteTransactions(ids));
}

$('#tx-body').addEventListener('click', (e) => {
  const id = e.target.dataset.deleteTx;
  if (id) deleteTransactions([id]);
});

$('#tx-body').addEventListener('change', (e) => {
  const id = e.target.dataset.selectTx;
  if (!id) return;
  if (e.target.checked) selectedTx.add(id);
  else selectedTx.delete(id);
  renderTransactions();
});

$('#tx-select-all').addEventListener('change', (e) => {
  visibleTxIds.forEach((id) => (e.target.checked ? selectedTx.add(id) : selectedTx.delete(id)));
  renderTransactions();
});

$('#tx-delete-selected').addEventListener('click', () => deleteTransactions([...selectedTx]));

['#tx-search', '#tx-filter-type', '#tx-filter-month'].forEach((s) => $(s).addEventListener('input', renderTransactions));

/* ---------- Budgets ---------- */

$('#budget-category').innerHTML = EXPENSE_CATEGORIES.map((c) => `<option>${c}</option>`).join('');

$('#budget-category').addEventListener('change', () => {
  $('#budget-limit').value = state.budgets[$('#budget-category').value] ?? '';
});

$('#budget-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cat = $('#budget-category').value;
  const limit = round2(parseFloat($('#budget-limit').value));
  $('#budget-limit').value = '';
  await mutate(limit > 0 ? window.api.setBudget(cat, limit) : window.api.deleteBudget(cat));
});

function renderBudgets() {
  const month = thisMonth();
  const { byCat } = monthTotals(month);
  $('#budget-month-label').textContent = `Progress for ${monthLabel(month)}`;
  const entries = Object.entries(state.budgets);
  $('#budget-list').innerHTML = entries.length
    ? entries.map(([cat, limit]) => {
        const spent = byCat[cat] || 0;
        const pct = Math.min(100, (spent / limit) * 100);
        const status = spent > limit ? 'over' : pct >= 80 ? 'warn' : 'ok';
        const remaining = spent > limit
          ? `<span class="neg">${fmt(spent - limit)} over budget</span>`
          : `<span>${fmt(limit - spent)} left</span>`;
        return `
          <div class="budget-item">
            <div class="bar-label"><strong>${esc(cat)}</strong><span>${fmt(spent)} / ${fmt(limit)}</span></div>
            <div class="bar"><div class="bar-fill ${status}" style="width:${pct}%"></div></div>
            <div class="budget-meta">${remaining}<button class="link-btn" data-delete-budget="${esc(cat)}">Remove</button></div>
          </div>`;
      }).join('')
    : '<p class="empty">No budgets yet. Set a monthly limit for a category above.</p>';
}

$('#budget-list').addEventListener('click', async (e) => {
  const cat = e.target.dataset.deleteBudget;
  if (!cat) return;
  await mutate(window.api.deleteBudget(cat));
});

/* ---------- Buckets ---------- */

$('#bucket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#bucket-name').value.trim();
  const percent = $('#bucket-percent').value;
  const target = $('#bucket-target').value;
  const deadline = $('#bucket-deadline').value || null;
  if (!name) return;
  e.target.reset();
  await mutate(window.api.addBucket({
    name,
    percent: percent === '' ? null : Number(percent),
    target: target === '' ? null : round2(Number(target)),
    deadline,
  }));
});

// Buckets the user unticked in the Split box; new buckets start ticked.
const splitExcluded = new Set();

const selectedSplitBuckets = () => state.buckets.filter((b) => b.percent > 0 && !splitExcluded.has(b.id));

// Mirrors the main process split math for ticked buckets: each gets its own percent (scaled down if they
// add up to more than 100%), in whole cents, with rounding leftovers going to the largest-percent bucket.
function computeSplit(amount) {
  const cents = Math.round(amount * 100);
  const targets = selectedSplitBuckets().sort((a, b) => b.percent - a.percent);
  const totalPercent = targets.reduce((sum, b) => sum + b.percent, 0);
  const base = Math.max(totalPercent, 100);
  const allocated = Math.round((cents * Math.min(totalPercent, 100)) / 100);
  const shares = new Map(targets.map((b) => [b.id, Math.floor((cents * b.percent) / base)]));
  if (targets.length) {
    const rounded = [...shares.values()].reduce((a, s) => a + s, 0);
    shares.set(targets[0].id, shares.get(targets[0].id) + allocated - rounded);
  }
  return { shares, totalPercent, allocated: allocated / 100, leftover: (cents - allocated) / 100 };
}

function renderSplitChoices() {
  const selected = selectedSplitBuckets();
  const totalPercent = selected.reduce((sum, b) => sum + b.percent, 0);
  const base = Math.max(totalPercent, 100);
  $('#split-buckets').innerHTML = state.buckets.length
    ? state.buckets.map((b) => {
        const eligible = b.percent > 0;
        const checked = eligible && !splitExcluded.has(b.id);
        const share = checked ? `${Math.round((b.percent / base) * 1000) / 10}% of this split` : '';
        return `
          <label class="split-option ${eligible ? '' : 'disabled'}">
            <input type="checkbox" data-split-bucket="${esc(b.id)}" ${checked ? 'checked' : ''} ${eligible ? '' : 'disabled'}>
            ${esc(b.name)} <span class="muted">${eligible ? `${b.percent}%` : 'set a % first'}</span>
            <span class="share">${share}</span>
          </label>`;
      }).join('')
    : '<p class="muted small">No buckets yet. Add one above.</p>';
  const totalLabel = `${Math.round(totalPercent * 10) / 10}%`;
  let hint = 'Tick at least one bucket to split into.';
  if (totalPercent > 100) hint = `Ticked buckets add up to ${totalLabel}, so each is scaled down to fit 100%.`;
  else if (totalPercent === 100) hint = 'Ticked buckets add up to 100%, so all of it gets split.';
  else if (selected.length) hint = `Ticked buckets get ${totalLabel}. The other ${Math.round((100 - totalPercent) * 10) / 10}% stays unassigned.`;
  $('#split-percent').textContent = hint;
}

$('#split-buckets').addEventListener('change', (e) => {
  const id = e.target.dataset.splitBucket;
  if (!id) return;
  if (e.target.checked) splitExcluded.delete(id);
  else splitExcluded.add(id);
  renderSplitChoices();
  renderSplitPreview();
});

function renderSplitPreview() {
  const raw = $('#preview-amount').value;
  const amount = parseFloat(raw);
  const out = $('#split-preview');
  if (raw === '' || !(amount > 0)) {
    out.innerHTML = '';
    return;
  }

  const { shares, allocated, leftover } = computeSplit(amount);
  if (!shares.size) {
    out.innerHTML = '<p class="muted small">Tick at least one bucket in the Split box (buckets need a percent to be ticked).</p>';
    return;
  }

  const rows = state.buckets.filter((b) => shares.has(b.id)).map((b) => {
    const gets = shares.get(b.id) / 100;
    const after = b.balance + gets;
    const goal = b.target
      ? `${Math.min(100, Math.round((after / b.target) * 100))}% of ${fmt(b.target)} goal${after >= b.target ? ' ✓' : ''}`
      : '';
    return `
      <tr>
        <td>${esc(b.name)}</td>
        <td class="num">${b.percent}%</td>
        <td class="num pos">+${fmt(gets)}</td>
        <td class="num">${fmt(after)}</td>
        <td class="muted">${goal}</td>
      </tr>`;
  }).join('');

  out.innerHTML = `
    <table>
      <thead><tr><th>Bucket</th><th class="num">Percent</th><th class="num">Would get</th><th class="num">New balance</th><th>Goal</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot>
        <tr class="preview-foot">
          <td colspan="2">Total into buckets</td><td class="num">${fmt(allocated)}</td>
          <td colspan="2">${leftover > 0 ? `${fmt(leftover)} would stay unassigned` : ''}</td>
        </tr>
      </tfoot>
    </table>`;
}

$('#preview-amount').addEventListener('input', renderSplitPreview);

function bucketGoalHtml(b) {
  const editor = `
    <div class="bucket-goal-edit">
      Goal <input type="number" step="0.01" min="0.01" value="${b.target ?? ''}" placeholder="amount" data-bucket-goal-target="${esc(b.id)}">
      by <input type="date" value="${esc(b.deadline ?? '')}" data-bucket-goal-date="${esc(b.id)}">
    </div>`;
  if (!b.target) return editor;

  const pct = Math.min(100, (b.balance / b.target) * 100);
  const remaining = Math.max(0, b.target - b.balance);
  let pace = '';
  if (remaining === 0) pace = '<span class="pos">Goal reached!</span>';
  else if (b.deadline) {
    const months = monthsUntil(b.deadline);
    pace = months > 0
      ? `Add ${fmt(remaining / months)}/mo to hit it by ${esc(b.deadline)}`
      : '<span class="neg">Goal date passed</span>';
  } else pace = `${fmt(remaining)} to go`;

  return `
    <div class="bar"><div class="bar-fill ${pct >= 100 ? 'ok' : ''}" style="width:${pct}%"></div></div>
    <div class="goal-meta"><span>${fmt(b.balance)} of ${fmt(b.target)} (${Math.round(pct)}%)</span><span>${pace}</span></div>
    ${editor}`;
}

$('#split-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = round2(parseFloat($('#split-amount').value));
  if (!(amount > 0)) return;
  const ids = selectedSplitBuckets().map((b) => b.id);
  const result = await mutate(window.api.splitIntoBuckets(amount, today(), 'Split', ids));
  if (!result) return;
  $('#split-summary').textContent = `Split ${fmt(result.allocated)} into ${ids.length} bucket${ids.length === 1 ? '' : 's'}.` +
    (result.unassigned > 0 ? ` ${fmt(result.unassigned)} stays unassigned.` : '');
});

$('#transfer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = round2(parseFloat($('#transfer-amount').value));
  if (!(amount > 0)) return;
  $('#transfer-amount').value = '';
  await mutate(window.api.transferBucket($('#transfer-from').value, $('#transfer-to').value, amount, today()));
});

function renderBuckets() {
  const total = state.buckets.reduce((sum, b) => sum + b.balance, 0);
  $('#bucket-total').textContent = state.buckets.length ? `Total in buckets: ${fmt(total)}` : '';

  renderSplitChoices();

  const available = state.summary.available;
  $('#split-amount').value = available > 0 ? available.toFixed(2) : '';
  $('#split-available').textContent = available > 0
    ? `You have ${fmt(available)} unassigned (not in any bucket or savings yet).`
    : 'Nothing unassigned to split. Add income first.';

  const options = state.buckets.map((b) => `<option value="${esc(b.id)}">${esc(b.name)} (${fmt(b.balance)})</option>`).join('');
  const from = $('#transfer-from').value;
  const to = $('#transfer-to').value;
  $('#transfer-from').innerHTML = options;
  $('#transfer-to').innerHTML = options;
  if (from) $('#transfer-from').value = from;
  $('#transfer-to').value = to || state.buckets[1]?.id || '';

  $('#bucket-list').innerHTML = state.buckets.length
    ? state.buckets.map((b) => `
        <div class="goal-card">
          <div class="goal-head">
            <h3>${esc(b.name)}</h3>
            <button class="icon-btn" data-delete-bucket="${esc(b.id)}" title="Delete bucket">✕</button>
          </div>
          <div class="bucket-balance">${fmt(b.balance)}</div>
          ${bucketGoalHtml(b)}
          <label class="bucket-percent">
            Gets <input type="number" step="0.1" min="0" max="100" value="${b.percent ?? ''}" placeholder="—" data-bucket-percent="${esc(b.id)}"> % of split income
          </label>
          <div class="goal-actions">
            <input type="number" step="0.01" min="0.01" placeholder="Amount" data-bucket-input="${esc(b.id)}">
            <button data-bucket-deposit="${esc(b.id)}" title="Move unassigned money into this bucket">Add</button>
            <button class="secondary" data-bucket-withdraw="${esc(b.id)}" title="Move money back to unassigned">Take out</button>
            <button class="secondary" data-bucket-spend="${esc(b.id)}" title="Record an expense paid from this bucket">Spend</button>
          </div>
          ${b.history.length ? `<ul class="bucket-history">${b.history.slice(-5).reverse().map((h) => `
            <li><span>${esc(h.date)} · ${esc(h.note)}</span><span class="${h.amount >= 0 ? 'pos' : 'neg'}">${h.amount >= 0 ? '+' : '−'}${fmt(Math.abs(h.amount))}</span></li>`).join('')}
          </ul>` : ''}
        </div>`).join('')
    : '<p class="empty">No buckets yet. Try "Bills 50%", "Fun money 10%", or "Christmas" with a $500 goal by Dec 20.</p>';

  renderSplitPreview();
}

$('#bucket-list').addEventListener('click', async (e) => {
  const { deleteBucket, bucketDeposit, bucketWithdraw, bucketSpend } = e.target.dataset;
  if (deleteBucket) {
    const bucket = state.buckets.find((b) => b.id === deleteBucket);
    const note = bucket.balance > 0 ? ` Its ${fmt(bucket.balance)} goes back to unassigned money.` : '';
    if (!confirm(`Delete the "${bucket.name}" bucket?${note}`)) return;
    await mutate(window.api.deleteBucket(deleteBucket));
  } else if (bucketSpend) {
    const amount = document.querySelector(`[data-bucket-input="${bucketSpend}"]`).value;
    showView('transactions');
    $('#tx-type').value = 'expense';
    populateTxCategories();
    updateSplitOption();
    $('#tx-bucket').value = bucketSpend;
    $('#tx-amount').value = amount;
    $('#tx-amount').focus();
  } else if (bucketDeposit || bucketWithdraw) {
    const id = bucketDeposit || bucketWithdraw;
    const amount = round2(parseFloat(document.querySelector(`[data-bucket-input="${id}"]`).value));
    if (!(amount > 0)) return;
    await mutate(window.api.adjustBucket(id, bucketDeposit ? amount : -amount, today()));
  }
});

$('#bucket-list').addEventListener('change', async (e) => {
  const { bucketPercent, bucketGoalTarget, bucketGoalDate } = e.target.dataset;
  if (bucketPercent) {
    const value = e.target.value;
    await mutate(window.api.setBucketPercent(bucketPercent, value === '' ? null : Number(value)));
  } else if (bucketGoalTarget || bucketGoalDate) {
    const id = bucketGoalTarget || bucketGoalDate;
    const target = document.querySelector(`[data-bucket-goal-target="${id}"]`).value;
    const deadline = document.querySelector(`[data-bucket-goal-date="${id}"]`).value || null;
    await mutate(window.api.setBucketGoal(id, target === '' ? null : round2(Number(target)), deadline));
  }
});

/* ---------- Savings ---------- */

$('#savings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#savings-name').value.trim();
  const percent = $('#savings-percent').value;
  const target = $('#savings-target').value;
  const deadline = $('#savings-deadline').value || null;
  if (!name) return;
  e.target.reset();
  await mutate(window.api.addSavings({
    name,
    percent: percent === '' ? null : Number(percent),
    target: target === '' ? null : round2(Number(target)),
    deadline,
  }));
});

const savingsSplitExcluded = new Set();
const selectedSplitSavings = () => (state.savings || []).filter((s) => s.percent > 0 && !savingsSplitExcluded.has(s.id));

function computeSavingsSplit(amount) {
  const cents = Math.round(amount * 100);
  const targets = selectedSplitSavings().sort((a, b) => b.percent - a.percent);
  const totalPercent = targets.reduce((sum, s) => sum + s.percent, 0);
  const base = Math.max(totalPercent, 100);
  const allocated = Math.round((cents * Math.min(totalPercent, 100)) / 100);
  const shares = new Map(targets.map((s) => [s.id, Math.floor((cents * s.percent) / base)]));
  if (targets.length) {
    const rounded = [...shares.values()].reduce((a, s) => a + s, 0);
    shares.set(targets[0].id, shares.get(targets[0].id) + allocated - rounded);
  }
  return { shares, totalPercent, allocated: allocated / 100, leftover: (cents - allocated) / 100 };
}

function renderSavingsSplitChoices() {
  const savings = state.savings || [];
  const selected = selectedSplitSavings();
  const totalPercent = selected.reduce((sum, s) => sum + s.percent, 0);
  const base = Math.max(totalPercent, 100);
  $('#savings-split-jars').innerHTML = savings.length
    ? savings.map((s) => {
        const eligible = s.percent > 0;
        const checked = eligible && !savingsSplitExcluded.has(s.id);
        const share = checked ? `${Math.round((s.percent / base) * 1000) / 10}% of this split` : '';
        return `
          <label class="split-option ${eligible ? '' : 'disabled'}">
            <input type="checkbox" data-split-savings="${esc(s.id)}" ${checked ? 'checked' : ''} ${eligible ? '' : 'disabled'}>
            ${esc(s.name)} <span class="muted">${eligible ? `${s.percent}%` : 'set a % first'}</span>
            <span class="share">${share}</span>
          </label>`;
      }).join('')
    : '<p class="muted small">No savings yet. Add one above.</p>';
  const totalLabel = `${Math.round(totalPercent * 10) / 10}%`;
  let hint = 'Tick at least one savings jar to split into.';
  if (totalPercent > 100) hint = `Ticked savings add up to ${totalLabel}, so each is scaled down to fit 100%.`;
  else if (totalPercent === 100) hint = 'Ticked savings add up to 100%, so all of it gets split.';
  else if (selected.length) hint = `Ticked savings get ${totalLabel}. The other ${Math.round((100 - totalPercent) * 10) / 10}% stays unassigned.`;
  $('#savings-split-percent').textContent = hint;
}

$('#savings-split-jars').addEventListener('change', (e) => {
  const id = e.target.dataset.splitSavings;
  if (!id) return;
  if (e.target.checked) savingsSplitExcluded.delete(id);
  else savingsSplitExcluded.add(id);
  renderSavingsSplitChoices();
  renderSavingsSplitPreview();
});

function renderSavingsSplitPreview() {
  const raw = $('#savings-preview-amount').value;
  const amount = parseFloat(raw);
  const out = $('#savings-split-preview');
  if (raw === '' || !(amount > 0)) {
    out.innerHTML = '';
    return;
  }

  const { shares, allocated, leftover } = computeSavingsSplit(amount);
  if (!shares.size) {
    out.innerHTML = '<p class="muted small">Tick at least one savings jar in the Split box (savings need a percent to be ticked).</p>';
    return;
  }

  const rows = (state.savings || []).filter((s) => shares.has(s.id)).map((s) => {
    const gets = shares.get(s.id) / 100;
    const after = s.balance + gets;
    const goal = s.target
      ? `${Math.min(100, Math.round((after / s.target) * 100))}% of ${fmt(s.target)} goal${after >= s.target ? ' ✓' : ''}`
      : '';
    return `
      <tr>
        <td>${esc(s.name)}</td>
        <td class="num">${s.percent}%</td>
        <td class="num pos">+${fmt(gets)}</td>
        <td class="num">${fmt(after)}</td>
        <td class="muted">${goal}</td>
      </tr>`;
  }).join('');

  out.innerHTML = `
    <table>
      <thead><tr><th>Savings</th><th class="num">Percent</th><th class="num">Would get</th><th class="num">New balance</th><th>Goal</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot>
        <tr class="preview-foot">
          <td colspan="2">Total into savings</td><td class="num">${fmt(allocated)}</td>
          <td colspan="2">${leftover > 0 ? `${fmt(leftover)} would stay unassigned` : ''}</td>
        </tr>
      </tfoot>
    </table>`;
}

$('#savings-preview-amount').addEventListener('input', renderSavingsSplitPreview);

$('#savings-split-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = round2(parseFloat($('#savings-split-amount').value));
  if (!(amount > 0)) return;
  const ids = selectedSplitSavings().map((s) => s.id);
  const result = await mutate(window.api.splitIntoSavings(amount, today(), 'Split', ids));
  if (!result) return;
  $('#savings-split-summary').textContent = `Split ${fmt(result.allocated)} into ${ids.length} savings jar${ids.length === 1 ? '' : 's'}.` +
    (result.unassigned > 0 ? ` ${fmt(result.unassigned)} stays unassigned.` : '');
});

function savingsGoalHtml(s) {
  const editor = `
    <div class="bucket-goal-edit">
      Goal <input type="number" step="0.01" min="0.01" value="${s.target ?? ''}" placeholder="amount" data-savings-goal-target="${esc(s.id)}">
      by <input type="date" value="${esc(s.deadline ?? '')}" data-savings-goal-date="${esc(s.id)}">
    </div>`;
  if (!s.target) return editor;

  const pct = Math.min(100, (s.balance / s.target) * 100);
  const remaining = Math.max(0, s.target - s.balance);
  let pace = '';
  if (remaining === 0) pace = '<span class="pos">Goal reached!</span>';
  else if (s.deadline) {
    const months = monthsUntil(s.deadline);
    pace = months > 0
      ? `Add ${fmt(remaining / months)}/mo to hit it by ${esc(s.deadline)}`
      : '<span class="neg">Goal date passed</span>';
  } else pace = `${fmt(remaining)} to go`;

  return `
    <div class="bar"><div class="bar-fill ${pct >= 100 ? 'ok' : ''}" style="width:${pct}%"></div></div>
    <div class="goal-meta"><span>${fmt(s.balance)} of ${fmt(s.target)} (${Math.round(pct)}%)</span><span>${pace}</span></div>
    ${editor}`;
}

function renderSavings() {
  const savings = state.savings || [];
  const total = savings.reduce((sum, s) => sum + s.balance, 0);
  $('#savings-total').textContent = savings.length ? `Total saved: ${fmt(total)}` : '';

  renderSavingsSplitChoices();
  const available = state.summary.available;
  $('#savings-split-amount').value = available > 0 ? available.toFixed(2) : '';
  $('#savings-split-available').textContent = available > 0
    ? `You have ${fmt(available)} unassigned (not in any bucket or savings yet).`
    : 'Nothing unassigned to split. Add income first.';

  $('#savings-list').innerHTML = savings.length
    ? savings.map((s) => {
        const withdrawals = s.history.filter((h) => h.amount < 0).length;
        const kept = s.balance > 0 && withdrawals === 0
          ? '<p class="savings-kept">Still fully saved. Keep it that way.</p>'
          : withdrawals
            ? `<p class="savings-withdrawn">Taken out ${withdrawals} time${withdrawals === 1 ? '' : 's'}. Try to leave the rest saved.</p>`
            : '';
        return `
        <div class="goal-card savings-card">
          <div class="goal-head">
            <h3>${esc(s.name)}</h3>
            <button class="icon-btn" data-delete-savings="${esc(s.id)}" title="Delete savings">✕</button>
          </div>
          <div class="bucket-balance">${fmt(s.balance)}</div>
          ${savingsGoalHtml(s)}
          <label class="bucket-percent">
            Gets <input type="number" step="0.1" min="0" max="100" value="${s.percent ?? ''}" placeholder="—" data-savings-percent="${esc(s.id)}"> % of split income
          </label>
          ${kept}
          <div class="goal-actions">
            <input type="number" step="0.01" min="0.01" placeholder="Amount" data-savings-input="${esc(s.id)}">
            <button data-savings-deposit="${esc(s.id)}" title="Move unassigned money into savings">Add</button>
            <button class="quiet-btn" data-savings-withdraw="${esc(s.id)}" title="Take money out of savings">Take out</button>
          </div>
          ${s.history.length ? `<ul class="bucket-history">${s.history.slice(-5).reverse().map((h) => `
            <li><span>${esc(h.date)} · ${esc(h.note)}</span><span class="${h.amount >= 0 ? 'pos' : 'neg'}">${h.amount >= 0 ? '+' : '−'}${fmt(Math.abs(h.amount))}</span></li>`).join('')}
          </ul>` : ''}
        </div>`;
      }).join('')
    : '<p class="empty">No savings yet. Try "Emergency" or "Future" and put money in to leave it there.</p>';

  renderSavingsSplitPreview();
}

$('#savings-list').addEventListener('click', async (e) => {
  const { deleteSavings, savingsDeposit, savingsWithdraw } = e.target.dataset;
  if (deleteSavings) {
    const jar = (state.savings || []).find((s) => s.id === deleteSavings);
    const note = jar.balance > 0
      ? ` Its ${fmt(jar.balance)} would leave savings and go back to unassigned money.`
      : '';
    if (!confirm(`Delete "${jar.name}"?${note} Savings is meant to stay saved.`)) return;
    await mutate(window.api.deleteSavings(deleteSavings));
  } else if (savingsDeposit || savingsWithdraw) {
    const id = savingsDeposit || savingsWithdraw;
    const amount = round2(parseFloat(document.querySelector(`[data-savings-input="${id}"]`).value));
    if (!(amount > 0)) return;
    if (savingsWithdraw) {
      const jar = (state.savings || []).find((s) => s.id === id);
      if (!confirm(`Savings is meant to stay saved. Taking ${fmt(amount)} out of "${jar.name}" works against that goal. Take it out anyway?`)) return;
    }
    await mutate(window.api.adjustSavings(id, savingsDeposit ? amount : -amount, today()));
  }
});

$('#savings-list').addEventListener('change', async (e) => {
  const { savingsPercent, savingsGoalTarget, savingsGoalDate } = e.target.dataset;
  if (savingsPercent) {
    const value = e.target.value;
    await mutate(window.api.setSavingsPercent(savingsPercent, value === '' ? null : Number(value)));
  } else if (savingsGoalTarget || savingsGoalDate) {
    const id = savingsGoalTarget || savingsGoalDate;
    const target = document.querySelector(`[data-savings-goal-target="${id}"]`).value;
    const deadline = document.querySelector(`[data-savings-goal-date="${id}"]`).value || null;
    await mutate(window.api.setSavingsGoal(id, target === '' ? null : round2(Number(target)), deadline));
  }
});

/* ---------- Settings & backups ---------- */

$('#currency').addEventListener('change', async () => {
  await mutate(window.api.setSetting('currency', $('#currency').value));
});

$('#export-csv').addEventListener('click', () => window.api.exportCsv());
$('#export-backup').addEventListener('click', () => window.api.exportBackup());
$('#import-backup').addEventListener('click', async () => {
  if (!confirm('Restoring a backup replaces all current data. Continue?')) return;
  try {
    const data = await window.api.importBackup();
    if (data) {
      state = data;
      init();
    }
  } catch (err) {
    alert(err.message);
  }
});

/* ---------- Boot ---------- */

function renderMoneySummary() {
  const { cash, inBuckets, available } = state.summary;
  const inSavings = state.summary.inSavings || 0;
  $('#unassigned-amount').textContent = fmt(available);
  $('#unassigned-amount').className = available < 0 ? 'neg' : 'pos';
  $('#unassigned-box').classList.toggle('over', available < 0);
  $('#unassigned-hint').textContent = available < 0
    ? `You've assigned ${fmt(-available)} more than you have. Take money out of a bucket or savings.`
    : 'Ready to put into buckets or savings.';

  $('#flow-cash').textContent = fmt(cash);
  $('#flow-buckets').textContent = fmt(inBuckets);
  $('#flow-savings').textContent = fmt(inSavings);
  $('#flow-available').textContent = fmt(available);
  $('#flow-available').className = available < 0 ? 'neg' : '';
}

function render() {
  renderMoneySummary();
  renderDashboard();
  renderTransactions();
  renderBudgets();
  renderBuckets();
  renderSavings();
  updateSplitOption();
}

function init() {
  $('#currency').value = state.settings.currency || 'USD';
  render();
}

$('#sign-out').addEventListener('click', () => window.api.signOut());
window.api.account().then((account) => { $('#account-email').textContent = account.email; }).catch(() => {});

function settingsError(err) {
  return String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function setAccountMsg(text, ok) {
  const el = $('#account-msg');
  el.textContent = text;
  el.style.color = ok ? 'var(--pos)' : 'var(--warn)';
}

async function refreshPinStatus() {
  const status = await window.api.pinStatus();
  $('#pin-status').textContent = status.hasPin
    ? 'A PIN is set for this Mac.'
    : 'Add a PIN to unlock this Mac.';
  $('#current-pin-wrap').hidden = !status.hasPin;
  $('#current-pin').required = status.hasPin;
  $('#pin-save').textContent = status.hasPin ? 'Change PIN' : 'Add PIN';
  $('#remove-pin').hidden = !status.hasPin;
  $('#toggle-biometric').hidden = !status.biometricAvailable;
  $('#biometric-status').hidden = !status.biometricAvailable;
  $('#biometric-status').textContent = status.biometricEnabled
    ? 'Touch ID is on for unlock.'
    : 'Touch ID is off for unlock.';
  $('#toggle-biometric').textContent = status.biometricEnabled ? 'Turn Touch ID off' : 'Turn Touch ID on';
}

$('#email-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await window.api.changeEmail($('#email-password').value, $('#new-email').value);
    $('#account-email').textContent = result.email;
    $('#email-form').reset();
    setAccountMsg('Email updated.', true);
    refreshPasskeyStatus().catch(() => {});
  } catch (err) {
    setAccountMsg(settingsError(err), false);
  }
});

$('#password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('#new-password').value !== $('#confirm-password').value) {
    setAccountMsg('Those passwords do not match.', false);
    return;
  }
  try {
    await window.api.changePassword($('#current-password').value, $('#new-password').value);
    $('#password-form').reset();
    setAccountMsg('Password updated.', true);
  } catch (err) {
    setAccountMsg(settingsError(err), false);
  }
});

$('#pin-settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const status = await window.api.pinStatus();
    if (status.hasPin) await window.api.changePin($('#current-pin').value, $('#new-pin').value, $('#confirm-pin').value);
    else await window.api.addPin($('#new-pin').value, $('#confirm-pin').value);
    $('#pin-settings-form').reset();
    await refreshPinStatus();
    setAccountMsg(status.hasPin ? 'PIN changed.' : 'PIN added.', true);
  } catch (err) {
    setAccountMsg(settingsError(err), false);
  }
});
$('#remove-pin').addEventListener('click', async () => {
  try {
    await window.api.removePin();
    $('#pin-settings-form').reset();
    await refreshPinStatus();
    setAccountMsg('PIN turned off.', true);
  } catch (err) {
    setAccountMsg(settingsError(err), false);
  }
});
$('#toggle-biometric').addEventListener('click', async () => {
  try {
    const status = await window.api.pinStatus();
    await window.api.setBiometric(!status.biometricEnabled);
    await refreshPinStatus();
    setAccountMsg(status.biometricEnabled ? 'Touch ID turned off.' : 'Touch ID turned on.', true);
  } catch (err) {
    setAccountMsg(settingsError(err), false);
  }
});
refreshPinStatus().catch(() => {});

async function refreshPasskeyStatus() {
  const status = await window.api.passkeyStatus();
  $('#passkey-status').textContent = status.hasPasskey
    ? `Passkey is on for ${status.email}.`
    : 'Add a passkey to sign in with Touch ID next time.';
  $('#add-passkey').hidden = status.hasPasskey;
  $('#remove-passkey').hidden = !status.hasPasskey;
}

$('#add-passkey').addEventListener('click', async () => {
  try {
    await window.api.addPasskey();
    await refreshPasskeyStatus();
  } catch (err) {
    alert(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
});
$('#remove-passkey').addEventListener('click', async () => {
  try {
    await window.api.removePasskey();
    await refreshPasskeyStatus();
  } catch (err) {
    alert(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
});
refreshPasskeyStatus().catch(() => {});
window.api.onSyncStatus((text) => { $('#sync-status').textContent = text; });
window.api.onRemoteUpdate(async () => {
  state = await window.api.load();
  init();
});

const calc = { display: '0', stored: null, op: null, fresh: true };

function calcNumber() {
  return Number(calc.display);
}

function setCalcDisplay(value) {
  calc.display = value;
  const el = $('#calc-display');
  if (el) el.textContent = value;
}

function formatCalc(value) {
  if (!Number.isFinite(value)) return 'Error';
  return String(Number(value.toPrecision(12)));
}

function applyCalcOp(left, op, right) {
  if (op === '+') return left + right;
  if (op === '-') return left - right;
  if (op === '*') return left * right;
  if (op === '/') return right === 0 ? NaN : left / right;
  return right;
}

function calcInput(action, extra) {
  if (calc.display === 'Error' && action !== 'clear') {
    calc.stored = null;
    calc.op = null;
    calc.fresh = true;
    setCalcDisplay('0');
  }
  if (action === 'clear') {
    calc.stored = null;
    calc.op = null;
    calc.fresh = true;
    setCalcDisplay('0');
    return;
  }
  if (action === 'digit') {
    if (calc.fresh || calc.display === '0') setCalcDisplay(extra);
    else if (calc.display.replace('-', '').length < 12) setCalcDisplay(calc.display + extra);
    calc.fresh = false;
    return;
  }
  if (action === 'dot') {
    if (calc.fresh) {
      setCalcDisplay('0.');
      calc.fresh = false;
    } else if (!calc.display.includes('.')) {
      setCalcDisplay(`${calc.display}.`);
    }
    return;
  }
  if (action === 'sign') {
    if (calc.display !== '0') setCalcDisplay(calc.display.startsWith('-') ? calc.display.slice(1) : `-${calc.display}`);
    return;
  }
  if (action === 'percent') {
    setCalcDisplay(formatCalc(calcNumber() / 100));
    calc.fresh = true;
    return;
  }
  if (action === 'op') {
    if (calc.op && !calc.fresh) {
      const result = applyCalcOp(calc.stored, calc.op, calcNumber());
      setCalcDisplay(formatCalc(result));
      calc.stored = Number.isFinite(result) ? result : null;
    } else {
      calc.stored = calcNumber();
    }
    calc.op = extra;
    calc.fresh = true;
    return;
  }
  if (action === 'equals' && calc.op) {
    const result = applyCalcOp(calc.stored, calc.op, calcNumber());
    setCalcDisplay(formatCalc(result));
    calc.stored = null;
    calc.op = null;
    calc.fresh = true;
  }
}

document.querySelectorAll('[data-calc]').forEach((button) => {
  button.addEventListener('click', () => calcInput(button.dataset.calc, button.dataset.digit || button.dataset.op));
});

async function copyCalcDisplay() {
  const value = calc.display;
  if (!value || value === 'Error') return;
  if (window.api?.copyText) await window.api.copyText(value);
  else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
  else {
    const field = document.createElement('textarea');
    field.value = value;
    document.body.appendChild(field);
    field.select();
    if (!document.execCommand('copy')) throw new Error('Could not copy');
    field.remove();
  }
  const note = $('#calc-copied');
  if (!note) return;
  note.hidden = false;
  clearTimeout(copyCalcDisplay.timer);
  copyCalcDisplay.timer = setTimeout(() => { note.hidden = true; }, 1200);
}

$('#calc-display')?.addEventListener('click', () => { copyCalcDisplay().catch(() => {}); });

document.addEventListener('keydown', (event) => {
  if (!$('#view-calculator')?.classList.contains('active')) return;
  if (event.key >= '0' && event.key <= '9') calcInput('digit', event.key);
  else if (event.key === '.') calcInput('dot');
  else if (event.key === '+' || event.key === '-' || event.key === '*' || event.key === '/') calcInput('op', event.key);
  else if (event.key === 'Enter' || event.key === '=') calcInput('equals');
  else if (event.key === 'Escape' || event.key === 'c' || event.key === 'C') calcInput('clear');
  else if (event.key === '%') calcInput('percent');
  else if (event.key === 'Backspace') {
    if (calc.fresh || calc.display.length <= 1 || (calc.display.startsWith('-') && calc.display.length === 2)) setCalcDisplay('0');
    else setCalcDisplay(calc.display.slice(0, -1));
  } else return;
  event.preventDefault();
});

(async () => {
  state = await window.api.load();
  $('#month-picker').value = thisMonth();
  $('#tx-date').value = today();
  populateTxCategories();
  init();
})();
