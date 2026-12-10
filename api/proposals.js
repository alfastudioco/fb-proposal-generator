const crypto = require('crypto');
const { getSupabaseClient } = require('../lib/supabase');
const { requireRole } = require('../lib/auth');
const { budgetByTrade, tradeNamesFor } = require('../lib/budget');
const review = require('../lib/review');

// Lists past proposals (most recent first) for the history page. Does NOT
// return signed URLs -- those are generated on demand, per-file, by
// api/proposal-link.js when the user actually clicks a download button, so
// listing never hands out a link that might outlive its usefulness or get
// generated for rows nobody downloads.
//
// GET ?id=<uuid> instead returns one full row (every column, including
// sections/payment_terms/etc.) -- used by the editor to reload a saved
// proposal back into the form.
//
// PATCH ?id=<uuid> updates only the sales-pipeline fields (status,
// deposit/balance tracking, linked client) directly on the row -- unlike the main
// generate/update flow (api/generate.js), it does NOT touch sections,
// pricing, or the docx/pdf files, so the history page's quick status
// dropdown and payment editor don't pay for a document regeneration.
//
// ?resource=payments is the payment log (fbpg_payments) -- folded in here
// rather than its own api/ file to stay within Vercel's function limit:
//   POST   ?resource=payments            { proposalId, amount, paidOn, method, note }
//   PATCH  ?resource=payments&id=<uuid>  same fields, any subset
//   DELETE ?resource=payments&id=<uuid>
// Each returns { payments } -- that proposal's full, updated list.
const PAYMENT_FIELDS = 'id, proposal_id, amount, paid_on, method, note, created_at';

function paymentRowFromBody(body, partial) {
  const row = {};
  const errors = [];
  const has = (k) => body[k] !== undefined;
  if (!partial || has('amount')) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) errors.push('amount must be a number above 0');
    else row.amount = Math.round(amount * 100) / 100;
  }
  if (!partial || has('paidOn')) {
    const paidOn = String(body.paidOn || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(Date.parse(paidOn))) errors.push('paidOn must be a date (YYYY-MM-DD)');
    else row.paid_on = paidOn;
  }
  if (has('method')) row.method = body.method ? String(body.method).trim().slice(0, 40) : null;
  if (has('note')) row.note = body.note ? String(body.note).trim().slice(0, 500) : null;
  return { row, errors };
}

async function listPayments(supabase, proposalId) {
  const { data, error } = await supabase
    .from('fbpg_payments')
    .select(PAYMENT_FIELDS)
    .eq('proposal_id', proposalId)
    .order('paid_on', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data;
}

async function handlePayments(req, res, supabase) {
  const { id } = req.query || {};
  const body = req.body || {};

  if (req.method === 'POST') {
    if (!body.proposalId) return res.status(400).json({ error: 'proposalId is required' });
    const { row, errors } = paymentRowFromBody(body, false);
    if (errors.length) return res.status(400).json({ error: 'Invalid payment', details: errors.join('; ') });
    row.proposal_id = String(body.proposalId);
    const { error } = await supabase.from('fbpg_payments').insert(row);
    if (error) throw error;
    return res.status(200).json({ payments: await listPayments(supabase, row.proposal_id) });
  }

  if (!id) return res.status(400).json({ error: 'id is required' });
  const { data: existing, error: findError } = await supabase
    .from('fbpg_payments').select('proposal_id').eq('id', id).maybeSingle();
  if (findError) throw findError;
  if (!existing) return res.status(404).json({ error: 'Payment not found' });

  if (req.method === 'PATCH') {
    const { row, errors } = paymentRowFromBody(body, true);
    if (errors.length) return res.status(400).json({ error: 'Invalid payment', details: errors.join('; ') });
    if (!Object.keys(row).length) return res.status(400).json({ error: 'No updatable fields provided' });
    const { error } = await supabase.from('fbpg_payments').update(row).eq('id', id);
    if (error) throw error;
  } else if (req.method === 'DELETE') {
    const { error } = await supabase.from('fbpg_payments').delete().eq('id', id);
    if (error) throw error;
  } else {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  return res.status(200).json({ payments: await listPayments(supabase, existing.proposal_id) });
}

// ---------------------------------------------------------------------------
// Job costs (fbpg_costs), staff names (fbpg_staff) and receipt photos
// (private "receipts" bucket). Staff (STAFF_PIN, lib/auth.js) may only:
//   GET    ?resource=jobs                       open jobs, names/addresses only -- no prices
//   GET    ?resource=staff                      the name list
//   POST   ?resource=receipt-upload             { mimeType } -> one-time signed upload URL
//   GET    ?resource=costs&mine=<name>          what that name added in the last 7 days
//   POST   ?resource=costs                      { proposalId, amount, spentOn, vendor, category, note, receiptPath, addedBy }
//   DELETE ?resource=costs&id=<uuid>&mine=<name> their own entry, within 7 days
// The owner may do all of that plus:
//   GET    ?resource=costs&proposalId=<uuid>    a job's costs, with receipt view links
//   PATCH  ?resource=costs&id=<uuid>            any subset of the fields
//   DELETE ?resource=costs&id=<uuid>            any entry
//   POST   ?resource=staff { name } / DELETE ?resource=staff&id=<uuid>
// Owner writes (no addedBy / no mine) return { costs } -- that job's full,
// updated list; staff writes return their own recent list.
const COST_FIELDS = 'id, proposal_id, amount, spent_on, vendor, category, trade, note, receipt_path, added_by, created_at';
const COST_CATEGORIES = ['Materials', 'Subcontractor', 'Labor', 'Permits', 'Other'];
const STAFF_WINDOW_DAYS = 7;
const RECEIPT_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const RECEIPT_PATH_RE = /^\d{4}-\d{2}\/[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/;
const RECEIPT_LINK_SECONDS = 60 * 60;

function cleanText(v, max) {
  const s = v == null ? '' : String(v).trim();
  return s ? s.slice(0, max) : null;
}

function costRowFromBody(body, partial) {
  const row = {};
  const errors = [];
  const has = (k) => body[k] !== undefined;
  if (!partial || has('amount')) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) errors.push('amount must be a number above 0');
    else row.amount = Math.round(amount * 100) / 100;
  }
  if (!partial || has('spentOn')) {
    const spentOn = String(body.spentOn || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(spentOn) || Number.isNaN(Date.parse(spentOn))) errors.push('spentOn must be a date (YYYY-MM-DD)');
    else row.spent_on = spentOn;
  }
  if (has('category')) {
    const c = cleanText(body.category, 40);
    if (c && !COST_CATEGORIES.includes(c)) errors.push(`category must be one of ${COST_CATEGORIES.join(', ')}`);
    else row.category = c;
  }
  if (has('vendor')) row.vendor = cleanText(body.vendor, 120);
  // Which budget trade this cost counts against (free text: a budget line's
  // name, or blank for "not assigned").
  if (has('trade')) row.trade = cleanText(body.trade, 120);
  if (has('note')) row.note = cleanText(body.note, 500);
  if (has('receiptPath')) {
    const p = cleanText(body.receiptPath, 200);
    if (p && !RECEIPT_PATH_RE.test(p)) errors.push('receiptPath is not a receipt upload');
    else row.receipt_path = p;
  }
  return { row, errors };
}

async function withReceiptLinks(supabase, costs) {
  const paths = costs.map((c) => c.receipt_path).filter(Boolean);
  if (!paths.length) return costs;
  const { data, error } = await supabase.storage.from('receipts').createSignedUrls(paths, RECEIPT_LINK_SECONDS);
  if (error) {
    console.error('receipt links failed (non-fatal):', error);
    return costs;
  }
  const byPath = new Map((data || []).filter((d) => d.signedUrl).map((d) => [d.path, d.signedUrl]));
  return costs.map((c) => (c.receipt_path ? { ...c, receipt_url: byPath.get(c.receipt_path) || null } : c));
}

async function listCosts(supabase, proposalId) {
  const { data, error } = await supabase
    .from('fbpg_costs')
    .select(COST_FIELDS)
    .eq('proposal_id', proposalId)
    .order('spent_on', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw error;
  return withReceiptLinks(supabase, data || []);
}

function staffWindowStart() {
  return new Date(Date.now() - STAFF_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

async function listMine(supabase, name) {
  const { data, error } = await supabase
    .from('fbpg_costs')
    .select('id, amount, spent_on, vendor, category, trade, note, receipt_path, created_at, job:fbpg_proposals(id, client_name, client_address)')
    .eq('added_by', name)
    .gte('created_at', staffWindowStart())
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function removeReceipt(supabase, path) {
  if (!path) return;
  const { error } = await supabase.storage.from('receipts').remove([path]);
  if (error) console.error('receipt cleanup failed (non-fatal):', error);
}

async function handleCosts(req, res, supabase, role) {
  const q = req.query || {};
  const body = req.body || {};
  const isOwner = role === 'owner';
  const mine = cleanText(q.mine, 80);

  if (req.method === 'GET') {
    if (q.proposalId) {
      if (!isOwner) return res.status(403).json({ error: 'Not allowed' });
      const proposalId = String(q.proposalId);
      const [costs, budget] = await Promise.all([listCosts(supabase, proposalId), loadJobBudget(supabase, proposalId)]);
      return res.status(200).json({
        costs,
        budgetByTrade: budgetByTrade(budget.sections, budget.job_budget),
        trades: tradeNamesFor(budget.sections, budget.job_budget),
      });
    }
    if (!mine) return res.status(400).json({ error: 'proposalId or mine is required' });
    return res.status(200).json({ costs: await listMine(supabase, mine) });
  }

  if (req.method === 'POST') {
    if (!body.proposalId) return res.status(400).json({ error: 'Pick a job' });
    const { row, errors } = costRowFromBody(body, false);
    const addedBy = cleanText(body.addedBy, 80) || (isOwner ? 'Owner' : null);
    if (!addedBy) errors.push('pick your name');
    if (errors.length) return res.status(400).json({ error: 'Invalid cost', details: errors.join('; ') });
    row.proposal_id = String(body.proposalId);
    row.added_by = addedBy;
    const { error } = await supabase.from('fbpg_costs').insert(row);
    if (error) throw error;
    if (isOwner && !body.addedBy) return res.status(200).json({ costs: await listCosts(supabase, row.proposal_id) });
    return res.status(200).json({ costs: await listMine(supabase, addedBy) });
  }

  const id = cleanText(q.id, 64);
  if (!id) return res.status(400).json({ error: 'id is required' });
  const { data: existing, error: findError } = await supabase
    .from('fbpg_costs').select('proposal_id, added_by, created_at, receipt_path').eq('id', id).maybeSingle();
  if (findError) throw findError;
  if (!existing) return res.status(404).json({ error: 'Cost not found' });

  if (req.method === 'PATCH') {
    if (!isOwner) return res.status(403).json({ error: 'Not allowed' });
    const { row, errors } = costRowFromBody(body, true);
    if (errors.length) return res.status(400).json({ error: 'Invalid cost', details: errors.join('; ') });
    if (!Object.keys(row).length) return res.status(400).json({ error: 'No updatable fields provided' });
    const { error } = await supabase.from('fbpg_costs').update(row).eq('id', id);
    if (error) throw error;
    if (row.receipt_path !== undefined && existing.receipt_path && existing.receipt_path !== row.receipt_path) {
      await removeReceipt(supabase, existing.receipt_path);
    }
    return res.status(200).json({ costs: await listCosts(supabase, existing.proposal_id) });
  }

  if (req.method === 'DELETE') {
    if (!isOwner) {
      const recent = new Date(existing.created_at).getTime() >= Date.parse(staffWindowStart());
      if (!mine || existing.added_by !== mine || !recent) {
        return res.status(403).json({ error: 'You can only delete your own entries from the last 7 days' });
      }
    }
    const { error } = await supabase.from('fbpg_costs').delete().eq('id', id);
    if (error) throw error;
    await removeReceipt(supabase, existing.receipt_path);
    if (mine) return res.status(200).json({ costs: await listMine(supabase, mine) });
    return res.status(200).json({ costs: await listCosts(supabase, existing.proposal_id) });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

async function loadJobBudget(supabase, proposalId) {
  const { data, error } = await supabase
    .from('fbpg_proposals')
    .select('sections, job_budget')
    .eq('id', proposalId)
    .maybeSingle();
  if (error) throw error;
  return data || {};
}

async function handleJobs(req, res, supabase) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  // ?tradesFor=<id>: just the job's trade names for the staff page's Trade
  // dropdown -- names only, never budget amounts or prices.
  const tradesFor = cleanText((req.query || {}).tradesFor, 64);
  if (tradesFor) {
    const budget = await loadJobBudget(supabase, tradesFor);
    return res.status(200).json({ trades: tradeNamesFor(budget.sections, budget.job_budget) });
  }
  const { data, error } = await supabase
    .from('fbpg_proposals')
    .select('id, proposal_num, client_name, client_address, status, created_at')
    .or('status.is.null,status.neq.Lost')
    .order('created_at', { ascending: false })
    .limit(300);
  if (error) throw error;
  return res.status(200).json({ jobs: data || [] });
}

async function listStaff(supabase) {
  const { data, error } = await supabase.from('fbpg_staff').select('id, name').order('name', { ascending: true });
  if (error) throw error;
  return data || [];
}

async function handleStaff(req, res, supabase, role) {
  if (req.method === 'GET') return res.status(200).json({ staff: await listStaff(supabase) });
  if (role !== 'owner') return res.status(403).json({ error: 'Not allowed' });
  if (req.method === 'POST') {
    const name = cleanText((req.body || {}).name, 80);
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const { error } = await supabase.from('fbpg_staff').insert({ name });
    if (error && error.code !== '23505') throw error; // 23505: already on the list
  } else if (req.method === 'DELETE') {
    const id = cleanText((req.query || {}).id, 64);
    if (!id) return res.status(400).json({ error: 'id is required' });
    const { error } = await supabase.from('fbpg_staff').delete().eq('id', id);
    if (error) throw error;
  } else {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  return res.status(200).json({ staff: await listStaff(supabase) });
}

async function handleReceiptUpload(req, res, supabase) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const ext = RECEIPT_TYPES[(req.body || {}).mimeType];
  if (!ext) return res.status(400).json({ error: 'Receipt must be a photo or PDF' });
  const path = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
  const { data, error } = await supabase.storage.from('receipts').createSignedUploadUrl(path);
  if (error) throw error;
  return res.status(200).json({ path: data.path, signedUrl: data.signedUrl });
}

// ?resource=review -- the client review link (lib/review.js), owner side:
//   GET  ?resource=review&proposalId=<uuid>          { links, comments }
//   POST ?resource=review { proposalId, action: 'link' }      latest link, or a new one
//   POST ?resource=review { proposalId, action: 'new-link' }  always a new one (after changes)
//   POST ?resource=review { proposalId, action: 'reply', text }
// Each returns { links, comments }; links newest first.
async function reviewState(supabase, proposalId) {
  const [links, comments] = await Promise.all([review.listLinks(supabase, proposalId), review.listComments(supabase, proposalId)]);
  return {
    links: links.map(({ snapshot: _snapshot, ...l }) => l),
    comments,
  };
}

async function handleReview(req, res, supabase) {
  const proposalId = String((req.method === 'GET' ? req.query.proposalId : (req.body || {}).proposalId) || '');
  if (!proposalId) return res.status(400).json({ error: 'proposalId is required' });
  const { data: proposal, error } = await supabase.from('fbpg_proposals').select('id').eq('id', proposalId).maybeSingle();
  if (error) throw error;
  if (!proposal) return res.status(404).json({ error: 'Proposal not found' });

  if (req.method === 'GET') return res.status(200).json(await reviewState(supabase, proposalId));
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { action, text } = req.body || {};
  if (action === 'link' || action === 'new-link') {
    const links = await review.listLinks(supabase, proposalId);
    if (action === 'new-link' || !links.length) {
      const { error: insertError } = await supabase.from('fbpg_review_links').insert({ token: review.newToken(), proposal_id: proposalId });
      if (insertError) throw insertError;
    }
  } else if (action === 'reply') {
    const body = String(text || '').trim().slice(0, 2000);
    if (!body) return res.status(400).json({ error: 'Type a reply first' });
    const { error: insertError } = await supabase.from('fbpg_review_comments').insert({ proposal_id: proposalId, from_client: false, body });
    if (insertError) throw insertError;
  } else {
    return res.status(400).json({ error: 'Unknown action' });
  }
  return res.status(200).json(await reviewState(supabase, proposalId));
}

const STAFF_RESOURCES = {
  costs: handleCosts,
  jobs: handleJobs,
  staff: handleStaff,
  'receipt-upload': handleReceiptUpload,
};

// DELETE ?id=<uuid>: the proposal row (its payments and costs go with it,
// on delete cascade), then its Word/PDF and any receipt photos. Files are
// removed after the row so a failed delete never leaves a proposal
// pointing at missing files; leftover files are only logged.
async function deleteProposal(res, supabase, id) {
  const { data: row, error } = await supabase
    .from('fbpg_proposals')
    .select('id, docx_storage_path, pdf_storage_path, costs:fbpg_costs(receipt_path)')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  if (!row) return res.status(404).json({ error: 'Proposal not found' });

  const { error: deleteError } = await supabase.from('fbpg_proposals').delete().eq('id', id);
  if (deleteError) throw deleteError;

  const files = [row.docx_storage_path, row.pdf_storage_path].filter(Boolean);
  const receipts = (row.costs || []).map((c) => c.receipt_path).filter(Boolean);
  if (files.length) {
    const { error: e } = await supabase.storage.from('proposals').remove(files);
    if (e) console.error('proposal file cleanup failed (non-fatal):', e);
  }
  if (receipts.length) {
    const { error: e } = await supabase.storage.from('receipts').remove(receipts);
    if (e) console.error('receipt cleanup failed (non-fatal):', e);
  }
  return res.status(200).json({ ok: true });
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { id, resource } = req.query || {};

  if (STAFF_RESOURCES[resource]) {
    const role = requireRole(req, res, 'staff');
    if (!role) return;
    try {
      return await STAFF_RESOURCES[resource](req, res, getSupabaseClient(), role);
    } catch (err) {
      console.error(`${resource} request failed:`, err);
      return res.status(500).json({ error: 'Something went wrong saving that', details: err.message });
    }
  }

  // Everything below is owner-only.
  if (!requireRole(req, res, 'owner')) return;

  if (resource === 'payments') {
    try {
      return await handlePayments(req, res, getSupabaseClient());
    } catch (err) {
      console.error('Payment request failed:', err);
      return res.status(500).json({ error: 'Could not save payment', details: err.message });
    }
  }

  if (resource === 'review') {
    try {
      return await handleReview(req, res, getSupabaseClient());
    } catch (err) {
      console.error('Review link request failed:', err);
      return res.status(500).json({ error: 'Could not load the review link', details: err.message });
    }
  }

  if (!['GET', 'PATCH', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });

  try {
    const supabase = getSupabaseClient();

    if (req.method === 'DELETE') {
      if (!id) return res.status(400).json({ error: 'id is required' });
      return await deleteProposal(res, supabase, String(id));
    }

    if (req.method === 'PATCH') {
      if (!id) return res.status(400).json({ error: 'id is required' });
      // deposit/balance now live in fbpg_payments (?resource=payments).
      const { status, paymentNotes, clientId } = req.body || {};
      const row = {};
      if (status !== undefined) row.status = status;
      if (paymentNotes !== undefined) row.payment_notes = paymentNotes;
      if (clientId !== undefined) row.client_id = clientId || null;
      if (!Object.keys(row).length) return res.status(400).json({ error: 'No updatable fields provided' });

      const { data, error } = await supabase
        .from('fbpg_proposals')
        .update(row)
        .eq('id', id)
        .select('id, status, payment_notes, client_id, client:fbpg_clients(id, name)')
        .single();
      if (error) throw error;
      return res.status(200).json({ proposal: data });
    }

    if (id) {
      const { data, error } = await supabase.from('fbpg_proposals').select(`*, payments:fbpg_payments(${PAYMENT_FIELDS})`).eq('id', id).single();
      if (error) throw error;
      return res.status(200).json({ proposal: data });
    }

    const { data, error } = await supabase
      .from('fbpg_proposals')
      .select(`id, proposal_num, client_id, client:fbpg_clients(id, name), client_name, client_address, client_phone, client_email, date, total_amount, total_label, status, payment_notes, budget_total, created_at, payments:fbpg_payments(${PAYMENT_FIELDS}), costs:fbpg_costs(id, amount), review_links:fbpg_review_links(token, created_at, last_viewed_at, approved_at, signer_name), review_comments:fbpg_review_comments(id, from_client, created_at)`)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;
    return res.status(200).json({ proposals: data });
  } catch (err) {
    console.error('Listing/updating proposals failed:', err);
    return res.status(500).json({ error: 'Could not load proposals', details: err.message });
  }
};
