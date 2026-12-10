// The client's review page (/review/<token>): read the proposal, leave
// comments, approve with a finger-drawn signature. No sign-in -- the token
// in the link is the key (api/proposal-link.js ?review=).
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const PAGE_WIDTH = 816;
  const token = (location.pathname.match(/^\/review\/([A-Za-z0-9_-]+)/) || [])[1]
    || new URLSearchParams(location.search).get('t') || '';
  const api = `/api/proposal-link?review=${encodeURIComponent(token)}`;
  let state = null;

  function money(n) {
    return `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  }

  function when(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function showError(text) {
    const b = $('rvBanner');
    b.hidden = false;
    b.className = 'rv-banner is-error';
    b.textContent = text;
  }

  // ---- The proposal, scaled to fit the phone's width
  const frame = $('rvFrame');
  function fit() {
    const doc = frame.contentDocument;
    if (!doc || !doc.documentElement) return;
    const box = $('rvDoc');
    const scale = Math.min(1, box.clientWidth / PAGE_WIDTH);
    const h = doc.documentElement.scrollHeight;
    frame.style.height = `${h}px`;
    $('rvDocInner').style.transform = `scale(${scale})`;
    box.style.height = `${Math.ceil(h * scale)}px`;
  }
  frame.addEventListener('load', () => {
    fit();
    setTimeout(fit, 300);
    const imgs = frame.contentDocument ? frame.contentDocument.images : [];
    Array.from(imgs).forEach((img) => img.addEventListener('load', fit));
  });
  window.addEventListener('resize', fit);
  $('rvPrint').addEventListener('click', () => frame.contentWindow && frame.contentWindow.print());

  // ---- Comments
  function renderComments(comments) {
    const list = $('rvComments');
    list.innerHTML = '';
    if (!comments.length) {
      const p = document.createElement('li');
      p.className = 'rv-empty';
      p.textContent = 'No comments yet.';
      list.appendChild(p);
      return;
    }
    comments.forEach((c) => {
      const li = document.createElement('li');
      li.className = `rv-comment${c.fromClient ? '' : ' is-fb'}`;
      const head = document.createElement('div');
      head.className = 'rv-comment-head';
      const who = document.createElement('b');
      who.textContent = c.name;
      head.appendChild(who);
      head.appendChild(document.createTextNode(` · ${when(c.at)}`));
      const text = document.createElement('div');
      text.className = 'rv-comment-text';
      text.textContent = c.text;
      li.appendChild(head);
      li.appendChild(text);
      list.appendChild(li);
    });
  }

  function savedName() {
    try { return localStorage.getItem('fbrv_name') || ''; } catch (_) { return ''; }
  }
  function rememberName(name) {
    try { localStorage.setItem('fbrv_name', name); } catch (_) { /* private mode */ }
  }

  async function post(payload) {
    const res = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Something went wrong. Please try again.');
    return body;
  }

  $('rvCommentForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('rvCommentMsg');
    const name = $('rvCommentName').value.trim();
    const text = $('rvCommentText').value.trim();
    if (!text) { msg.className = 'rv-msg is-error'; msg.textContent = 'Please type a comment.'; return; }
    const btn = $('rvCommentBtn');
    btn.disabled = true;
    msg.className = 'rv-msg';
    msg.textContent = 'Sending…';
    try {
      const body = await post({ action: 'comment', name, text });
      if (name) rememberName(name);
      $('rvCommentText').value = '';
      state = body;
      renderComments(body.comments);
      msg.textContent = 'Sent. FB Construction has been notified.';
    } catch (err) {
      msg.className = 'rv-msg is-error';
      msg.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---- Signature pad
  const canvas = $('rvSigCanvas');
  const ctx = canvas.getContext('2d');
  let hasInk = false;
  let drawing = false;
  let last = null;

  function sizeCanvas() {
    if (hasInk) return; // resizing would wipe the signature
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = '#1a237e';
  }
  window.addEventListener('resize', sizeCanvas);

  function point(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drawing = true;
    last = point(e);
    ctx.beginPath();
    ctx.arc(last.x, last.y, 1.2, 0, Math.PI * 2);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    e.preventDefault();
    const p = point(e);
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last = p;
    if (!hasInk) {
      hasInk = true;
      $('rvSigPlaceholder').hidden = true;
      updateApproveBtn();
    }
  });
  const stop = () => { drawing = false; };
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);

  $('rvSigClear').addEventListener('click', () => {
    hasInk = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    $('rvSigPlaceholder').hidden = false;
    sizeCanvas();
    updateApproveBtn();
  });

  function updateApproveBtn() {
    $('rvApproveBtn').disabled = !(hasInk && $('rvSignName').value.trim());
  }
  $('rvSignName').addEventListener('input', updateApproveBtn);

  // The drawn area only, so the PDF's signature isn't mostly blank space.
  function signaturePng() {
    const { width, height } = canvas;
    const pixels = ctx.getImageData(0, 0, width, height).data;
    let minX = width; let minY = height; let maxX = -1; let maxY = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (pixels[(y * width + x) * 4 + 3] > 0) {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return '';
    const pad = 6;
    minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
    maxX = Math.min(width - 1, maxX + pad); maxY = Math.min(height - 1, maxY + pad);
    const out = document.createElement('canvas');
    out.width = maxX - minX + 1;
    out.height = maxY - minY + 1;
    out.getContext('2d').drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }

  $('rvApproveBtn').addEventListener('click', async () => {
    const name = $('rvSignName').value.trim();
    const msg = $('rvApproveMsg');
    if (!name || !hasInk) return;
    if (!confirm(`Approve proposal #${state.proposalNum} for ${money(state.total)}?`)) return;
    const btn = $('rvApproveBtn');
    btn.disabled = true;
    msg.className = 'rv-msg';
    msg.textContent = 'Saving your approval… this can take a few seconds.';
    try {
      const body = await post({ action: 'approve', name, signature: signaturePng() });
      rememberName(name);
      show(body);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      msg.className = 'rv-msg is-error';
      msg.textContent = err.message;
      updateApproveBtn();
    }
  });

  // ---- Page
  function show(data) {
    state = data;
    $('rvTitle').textContent = `Proposal #${data.proposalNum} for ${data.clientName}`;
    document.title = `Proposal #${data.proposalNum} — FB Construction`;

    const banner = $('rvBanner');
    if (data.approved) {
      banner.hidden = false;
      banner.className = 'rv-banner is-approved';
      banner.textContent = `✓ Approved by ${data.approved.name} on ${when(data.approved.at)}. Thank you!`;
    } else {
      banner.hidden = true;
    }

    $('rvDoc').hidden = false;
    $('rvTools').hidden = false;
    frame.srcdoc = data.html;

    $('rvApprove').hidden = !!data.approved;
    if (!data.approved) {
      $('rvTotal').textContent = `Total: ${money(data.total)}`;
      if (!$('rvSignName').value) $('rvSignName').value = savedName() || data.clientName || '';
      requestAnimationFrame(sizeCanvas);
      updateApproveBtn();
    }

    $('rvCommentsCard').hidden = false;
    if (!$('rvCommentName').value) $('rvCommentName').value = savedName() || data.clientName || '';
    renderComments(data.comments || []);
  }

  (async function start() {
    if (!token) { showError('This link is missing part of its address. Please open the full link you were sent.'); $('rvTitle').textContent = ''; return; }
    try {
      const res = await fetch(api, { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Could not load this proposal.');
      show(body);
    } catch (err) {
      $('rvTitle').textContent = '';
      showError(err.message);
    }
  })();
})();
