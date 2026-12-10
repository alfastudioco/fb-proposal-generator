// Staff cost entry (costs.html). Phone-first: PIN once, pick your name once
// (both remembered on the device), then pick a job and log what was spent.
// Staff only ever see job names/addresses and their own entries from the
// last 7 days -- never prices, payments or profit (api/proposals.js
// ?resource=jobs|staff|costs|receipt-upload, lib/auth.js).
(function () {
  const CATEGORIES = ['Materials', 'Subcontractor', 'Labor', 'Permits', 'Other'];
  const NAME_KEY = 'fbpg_cost_name';
  const RECENT_JOBS_KEY = 'fbpg_cost_recent_jobs';
  const VENDORS_KEY = 'fbpg_cost_vendors';
  const LAST_CATEGORY_KEY = 'fbpg_cost_category';
  const OWNER_NAME = 'Owner';

  const $ = (id) => document.getElementById(id);
  const state = {
    role: null,
    name: localStorage.getItem(NAME_KEY) || '',
    staff: [],
    jobs: [],
    job: null,
    category: localStorage.getItem(LAST_CATEGORY_KEY) || 'Materials',
    receipt: null, // fbpgReceipts.prepare() result
  };

  function show(id, on) { $(id).hidden = !on; }
  function readJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
  }
  function todayIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function money(n) {
    const v = Number(n) || 0;
    return '$' + v.toLocaleString('en-US', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function niceDate(iso) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    if (!y) return '';
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  function parseAmount(text) {
    const n = Number(String(text || '').replace(/[$,\s]/g, ''));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
  }

  async function api(url, options) {
    const res = await fetch(url, options);
    const body = await res.json().catch(() => ({}));
    // Signed out (PIN changed, cookie expired) -- not a wrong-PIN answer.
    if (res.status === 401 && body.signIn) {
      state.role = null;
      showStep();
      throw new Error('Please enter the PIN again');
    }
    if (!res.ok) throw new Error(body.details || body.error || 'Something went wrong');
    return body;
  }
  const postJson = (url, payload, method) => api(url, {
    method: method || 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // ---- steps ---------------------------------------------------------------

  function showStep() {
    const signedIn = !!state.role;
    const named = signedIn && !!state.name;
    show('pinStep', !signedIn);
    show('nameStep', signedIn && !named);
    show('costForm', named);
    show('mineCard', named);
    show('whoBtn', named);
    $('whoBtn').textContent = named ? `${state.name} ▾` : '';
    if (!signedIn) setTimeout(() => $('pinInput').focus(), 50);
  }

  async function start() {
    try {
      const me = await api('/api/public-config?action=me', { cache: 'no-store' });
      state.role = me.role;
    } catch { state.role = null; }
    if (state.role) await afterSignIn();
    else showStep();
  }

  async function afterSignIn() {
    try {
      const [{ staff }, { jobs }] = await Promise.all([
        api('/api/proposals?resource=staff'),
        api('/api/proposals?resource=jobs'),
      ]);
      state.staff = staff;
      state.jobs = jobs;
    } catch (err) {
      $('nameError').textContent = err.message;
    }
    const names = staffNames();
    if (state.name && !names.includes(state.name)) state.name = '';
    renderNames();
    restoreRecentJob();
    renderJobs();
    showStep();
    if (state.name) loadMine();
  }

  function staffNames() {
    const names = state.staff.map((s) => s.name);
    if (state.role === 'owner') names.push(OWNER_NAME);
    return names;
  }

  $('pinStep').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pinError').textContent = '';
    $('pinBtn').disabled = true;
    try {
      const body = await postJson('/api/public-config?action=login', { role: 'staff', password: $('pinInput').value });
      state.role = body.role;
      $('pinInput').value = '';
      await afterSignIn();
    } catch (err) {
      $('pinError').textContent = err.message;
      $('pinInput').value = '';
      $('pinInput').focus();
    } finally {
      $('pinBtn').disabled = false;
    }
  });

  function renderNames() {
    const list = $('nameList');
    list.innerHTML = '';
    const names = staffNames();
    if (!names.length) {
      $('nameError').textContent = 'No names set up yet. Ask the office to add you in Past Proposals → Staff.';
      return;
    }
    names.forEach((name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'costs-name';
      b.textContent = name;
      b.addEventListener('click', () => {
        state.name = name;
        localStorage.setItem(NAME_KEY, name);
        showStep();
        loadMine();
      });
      list.appendChild(b);
    });
  }

  $('whoBtn').addEventListener('click', () => {
    state.name = '';
    localStorage.removeItem(NAME_KEY);
    showStep();
  });

  // ---- job picker ------------------------------------------------------------

  function jobLabel(j) { return j.client_name || `Proposal #${j.proposal_num}`; }

  // ---- trade (which budget line the cost counts against) ---------------------
  // The picked job's budget trade names (or a standard list); names only.

  let tradesJobId = null;
  function fillTrades(names) {
    const select = $('costTrade');
    select.innerHTML = '';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = 'Pick a trade';
    select.appendChild(blank);
    [...names, 'Other'].forEach((n) => {
      if ([...select.options].some((o) => o.value.toLowerCase() === n.toLowerCase())) return;
      const o = document.createElement('option');
      o.value = n;
      o.textContent = n;
      select.appendChild(o);
    });
  }

  async function loadTrades() {
    const job = state.job;
    if (!job) { tradesJobId = null; fillTrades([]); return; }
    if (tradesJobId === job.id) return;
    tradesJobId = job.id;
    fillTrades([]);
    try {
      const body = await api(`/api/proposals?resource=jobs&tradesFor=${encodeURIComponent(job.id)}`);
      if (state.job && state.job.id === job.id) fillTrades(body.trades || []);
    } catch {
      // Trade is optional; the dropdown just keeps "Other".
    }
  }

  function pickJob(job) {
    state.job = job;
    loadTrades();
    const recent = readJson(RECENT_JOBS_KEY, []).filter((id) => id !== job.id);
    recent.unshift(job.id);
    localStorage.setItem(RECENT_JOBS_KEY, JSON.stringify(recent.slice(0, 5)));
    $('jobSearch').value = '';
    renderJobs();
  }

  function restoreRecentJob() {
    const [lastId] = readJson(RECENT_JOBS_KEY, []);
    state.job = state.jobs.find((j) => j.id === lastId) || null;
    loadTrades();
  }

  function renderJobs() {
    const picked = !!state.job;
    show('jobPicked', picked);
    show('jobSearchWrap', !picked);
    if (picked) {
      $('jobPickedName').textContent = jobLabel(state.job);
      $('jobPickedAddr').textContent = state.job.client_address || `#${state.job.proposal_num}`;
      return;
    }
    const q = $('jobSearch').value.trim().toLowerCase();
    let list;
    if (q) {
      list = state.jobs.filter((j) => [j.client_name, j.client_address, j.proposal_num]
        .some((v) => String(v || '').toLowerCase().includes(q)));
    } else {
      const recent = readJson(RECENT_JOBS_KEY, []);
      const recentJobs = recent.map((id) => state.jobs.find((j) => j.id === id)).filter(Boolean);
      list = recentJobs.concat(state.jobs.filter((j) => !recent.includes(j.id)));
    }
    const box = $('jobList');
    box.innerHTML = '';
    list.slice(0, 8).forEach((j) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'costs-job';
      b.innerHTML = '<span class="costs-job-name"></span><span class="costs-job-addr"></span>';
      b.children[0].textContent = jobLabel(j);
      b.children[1].textContent = j.client_address || `#${j.proposal_num}`;
      b.addEventListener('click', () => pickJob(j));
      box.appendChild(b);
    });
    if (!list.length) box.innerHTML = '<div class="costs-empty">No matching jobs</div>';
  }

  $('jobSearch').addEventListener('input', renderJobs);
  $('jobChange').addEventListener('click', () => {
    state.job = null;
    loadTrades();
    renderJobs();
    $('jobSearch').focus();
  });

  // ---- category, vendor, date -------------------------------------------------

  function renderCategories() {
    const box = $('categoryChips');
    box.innerHTML = '';
    CATEGORIES.forEach((c) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'costs-chip' + (c === state.category ? ' is-active' : '');
      b.textContent = c;
      b.addEventListener('click', () => {
        state.category = c;
        localStorage.setItem(LAST_CATEGORY_KEY, c);
        renderCategories();
      });
      box.appendChild(b);
    });
  }

  function renderVendors() {
    const list = $('vendorList');
    list.innerHTML = '';
    readJson(VENDORS_KEY, []).forEach((v) => {
      const o = document.createElement('option');
      o.value = v;
      list.appendChild(o);
    });
  }

  function rememberVendor(vendor) {
    if (!vendor) return;
    const list = readJson(VENDORS_KEY, []).filter((v) => v.toLowerCase() !== vendor.toLowerCase());
    list.unshift(vendor);
    localStorage.setItem(VENDORS_KEY, JSON.stringify(list.slice(0, 30)));
    renderVendors();
  }

  // ---- receipt photo -------------------------------------------------------------

  function clearReceipt() {
    window.fbpgReceipts.release(state.receipt);
    state.receipt = null;
    $('costReceipt').value = '';
    $('receiptText').textContent = '📷 Take or choose a photo';
    show('receiptPreview', false);
    show('receiptClear', false);
  }

  $('costReceipt').addEventListener('change', async () => {
    const file = $('costReceipt').files[0];
    $('saveError').textContent = '';
    if (!file) return clearReceipt();
    $('receiptText').textContent = 'Reading…';
    try {
      const prepared = await window.fbpgReceipts.prepare(file);
      window.fbpgReceipts.release(state.receipt);
      state.receipt = prepared;
      if (prepared.previewUrl) {
        $('receiptPreview').src = prepared.previewUrl;
        show('receiptPreview', true);
        $('receiptText').textContent = '📷 Retake / choose another';
      } else {
        show('receiptPreview', false);
        $('receiptText').textContent = `📄 ${prepared.name}`;
      }
      show('receiptClear', true);
    } catch (err) {
      clearReceipt();
      $('saveError').textContent = err.message;
    }
  });
  $('receiptClear').addEventListener('click', clearReceipt);

  // ---- save ---------------------------------------------------------------------------

  $('costForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errorEl = $('saveError');
    errorEl.textContent = '';
    $('savedMsg').textContent = '';
    const amount = parseAmount($('costAmount').value);
    if (!state.job) { errorEl.textContent = 'Pick the job first'; return; }
    if (!(amount > 0)) { errorEl.textContent = 'Enter the amount'; $('costAmount').focus(); return; }
    const spentOn = $('costDate').value || todayIso();
    const vendor = $('costVendor').value.trim();

    const btn = $('saveBtn');
    btn.disabled = true;
    btn.textContent = state.receipt ? 'Uploading receipt…' : 'Saving…';
    try {
      const receiptPath = state.receipt ? await window.fbpgReceipts.upload(state.receipt) : null;
      btn.textContent = 'Saving…';
      const body = await postJson('/api/proposals?resource=costs', {
        proposalId: state.job.id,
        amount,
        spentOn,
        vendor,
        category: state.category,
        trade: $('costTrade').value,
        note: $('costNote').value.trim(),
        receiptPath,
        addedBy: state.name,
      });
      rememberVendor(vendor);
      $('savedMsg').textContent = `✓ Saved ${money(amount)}${vendor ? ' · ' + vendor : ''} to ${jobLabel(state.job)}`;
      $('costAmount').value = '';
      $('costVendor').value = '';
      $('costNote').value = '';
      $('costTrade').value = '';
      clearReceipt();
      renderMine(body.costs);
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save cost';
    }
  });

  // ---- my recent entries ----------------------------------------------------------------

  async function loadMine() {
    try {
      const body = await api(`/api/proposals?resource=costs&mine=${encodeURIComponent(state.name)}`);
      renderMine(body.costs);
    } catch (err) {
      $('mineList').textContent = err.message;
    }
  }

  function renderMine(costs) {
    const box = $('mineList');
    box.innerHTML = '';
    if (!costs || !costs.length) {
      box.innerHTML = '<div class="costs-empty">Nothing yet this week.</div>';
      return;
    }
    costs.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'costs-mine-item';
      row.innerHTML = '<div class="costs-mine-main"><div class="costs-mine-top"><b></b><span></span></div><div class="costs-mine-sub"></div></div><button type="button" class="link-btn is-danger">Delete</button>';
      const job = c.job ? jobLabel(c.job) : 'Job';
      row.querySelector('b').textContent = money(c.amount);
      row.querySelector('.costs-mine-top span').textContent = job;
      row.querySelector('.costs-mine-sub').textContent = [niceDate(c.spent_on), c.trade, c.category, c.vendor, c.receipt_path ? '📎 receipt' : '']
        .filter(Boolean).join(' · ');
      const del = row.querySelector('button');
      del.addEventListener('click', async () => {
        if (!confirm(`Delete ${money(c.amount)} on ${job}?`)) return;
        del.disabled = true;
        try {
          const body = await api(`/api/proposals?resource=costs&id=${encodeURIComponent(c.id)}&mine=${encodeURIComponent(state.name)}`, { method: 'DELETE' });
          renderMine(body.costs);
        } catch (err) {
          del.disabled = false;
          alert(err.message);
        }
      });
      box.appendChild(row);
    });
  }

  // ---- go -------------------------------------------------------------------------------

  $('costDate').value = todayIso();
  fillTrades([]);
  renderCategories();
  renderVendors();
  start();
})();
