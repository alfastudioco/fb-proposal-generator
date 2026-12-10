const { getSupabaseClient } = require('../lib/supabase');
const { requireRole, getRole } = require('../lib/auth');
const { renderProposalHtml } = require('../generator/renderHtml');
const { applyLineItemTotals } = require('../generator/lineItems');
const review = require('../lib/review');

const LINK_TTL_SECONDS = 300; // 5 minutes -- generated just-in-time per click, no need for a long expiry

// Two jobs, one file (Vercel's function limit):
//
// 1. Owner downloads -- GET ?id=<uuid>&type=docx|pdf: a fresh signed
//    Storage URL for one proposal's file, minted only when clicked.
//
// 2. The client review page (/review/<token>, review.html) -- NO sign-in;
//    the random token in the link is the only key, and it only opens that
//    one proposal:
//      GET  ?review=<token>                      the proposal page + comments
//      POST ?review=<token> {action:'comment', name, text}
//      POST ?review=<token> {action:'approve', name, signature}
//    Only rendered HTML goes out -- never the row, so owner-only budgets
//    and costs can't leak. See lib/review.js for how links and approvals
//    are stored.

const MAX_COMMENTS_PER_PROPOSAL = 300;
const MAX_SIGNATURE_CHARS = 400000;

function cleanText(value, max) {
  return String(value || '').replace(/\s+$/g, '').replace(/^\s+/g, '').slice(0, max);
}

function publicComments(comments) {
  return comments.map((c) => ({
    id: c.id,
    fromClient: !!c.from_client,
    name: c.from_client ? (c.name || 'Client') : 'FB Construction',
    text: c.body,
    at: c.created_at,
  }));
}

async function loadReview(supabase, token) {
  const { data: link, error } = await supabase
    .from('fbpg_review_links')
    .select('token, proposal_id, created_at, last_viewed_at, approved_at, signer_name, signature, snapshot, approved_total')
    .eq('token', token)
    .maybeSingle();
  if (error) throw error;
  if (!link) return null;
  const { data: row, error: rowError } = await supabase.from('fbpg_proposals').select('*').eq('id', link.proposal_id).maybeSingle();
  if (rowError) throw rowError;
  if (!row) return null;
  return { link, row };
}

function currentData(row) {
  const { rowToProposalData } = require('./generate');
  const data = rowToProposalData(row);
  data.sections = review.stripBudgets(data.sections);
  applyLineItemTotals(data);
  return data;
}

async function reviewPayload(supabase, link, row) {
  let data;
  if (link.approved_at && link.snapshot) {
    data = { ...link.snapshot, approval: review.approvalOf(link) };
  } else {
    data = currentData(row);
  }
  const comments = await review.listComments(supabase, row.id);
  return {
    proposalNum: data.proposalNum || row.proposal_num,
    clientName: (data.client && data.client.name) || row.client_name,
    total: Number(data.totalAmount) || 0,
    html: renderProposalHtml(data),
    approved: link.approved_at ? { name: link.signer_name, at: link.approved_at } : null,
    comments: publicComments(comments),
  };
}

function money(n) {
  return `$${(Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

async function handleReview(req, res, token) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (!review.validToken(token)) return res.status(404).json({ error: 'This link is not valid.' });
  const supabase = getSupabaseClient();
  const found = await loadReview(supabase, token);
  if (!found) return res.status(404).json({ error: 'This link is no longer active. Please ask FB Construction for a new one.' });
  const { link, row } = found;
  const label = `#${row.proposal_num} for ${row.client_name}`;
  const site = review.siteUrl(req);

  if (req.method === 'GET') {
    // The owner checking the link themselves doesn't count as a visit.
    if (getRole(req) !== 'owner') {
      const { error } = await supabase.from('fbpg_review_links').update({ last_viewed_at: new Date().toISOString() }).eq('token', token);
      if (error) console.error('last viewed update failed (non-fatal):', error);
    }
    return res.status(200).json(await reviewPayload(supabase, link, row));
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const body = req.body || {};

  if (body.action === 'comment') {
    const name = cleanText(body.name, 80);
    const text = cleanText(body.text, 2000);
    if (!text) return res.status(400).json({ error: 'Please type a comment.' });
    const existing = await review.listComments(supabase, row.id);
    if (existing.length >= MAX_COMMENTS_PER_PROPOSAL) {
      return res.status(429).json({ error: 'Too many comments on this proposal. Please call or email FB Construction.' });
    }
    const { error } = await supabase.from('fbpg_review_comments').insert({
      proposal_id: row.id, from_client: true, name: name || null, body: text,
    });
    if (error) throw error;
    await review.notifyOwner(
      `New comment on proposal ${label}`,
      `${name || row.client_name} commented on proposal ${label}:\n\n${text}\n\n`
      + `Reply from Past Proposals: ${site}/proposals.html?q=${encodeURIComponent(row.proposal_num)}\n`
      + `Client's page: ${site}/review/${token}\n`,
    );
    return res.status(200).json(await reviewPayload(supabase, link, row));
  }

  if (body.action === 'approve') {
    if (link.approved_at) return res.status(409).json({ error: 'This proposal has already been approved.' });
    const name = cleanText(body.name, 80);
    const signature = String(body.signature || '');
    if (!name) return res.status(400).json({ error: 'Please type your full name.' });
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature) || signature.length < 200 || signature.length > MAX_SIGNATURE_CHARS) {
      return res.status(400).json({ error: 'Please sign in the box with your finger or mouse.' });
    }

    const data = currentData(row);
    const approvedAt = new Date().toISOString();
    const { data: updated, error } = await supabase
      .from('fbpg_review_links')
      .update({
        approved_at: approvedAt,
        signer_name: name,
        signature,
        snapshot: review.snapshotOf(data),
        approved_total: Number(data.totalAmount) || 0,
        signer_ip: String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 64) || null,
      })
      .eq('token', token)
      .is('approved_at', null)
      .select('token');
    if (error) throw error;
    if (!updated || !updated.length) return res.status(409).json({ error: 'This proposal has already been approved.' });

    const { error: statusError } = await supabase.from('fbpg_proposals').update({ status: 'Sold' }).eq('id', row.id);
    if (statusError) console.error('status update after approval failed (non-fatal):', statusError);

    // Put the signature on the stored PDF/Word. The approval is already
    // saved, so a failure here only leaves the old files in place.
    try {
      const { regenerateFiles } = require('./generate');
      await regenerateFiles(supabase, row.id);
    } catch (err) {
      console.error('regenerating files after approval failed (non-fatal):', err);
    }

    await review.notifyOwner(
      `Proposal ${label} was approved`,
      `${name} signed and approved proposal ${label} (${money(data.totalAmount)}) on `
      + `${new Date(approvedAt).toLocaleString('en-US', { timeZone: 'America/Chicago' })}.\n\n`
      + `It is marked Sold. Past Proposals: ${site}/proposals.html?q=${encodeURIComponent(row.proposal_num)}\n`
      + `What they signed: ${site}/review/${token}\n`,
    );
    const fresh = await loadReview(supabase, token);
    return res.status(200).json(await reviewPayload(supabase, fresh.link, fresh.row));
  }

  return res.status(400).json({ error: 'Unknown action' });
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { id, type, review: reviewToken } = req.query || {};

  if (reviewToken !== undefined) {
    try {
      return await handleReview(req, res, String(reviewToken));
    } catch (err) {
      console.error('Review link request failed:', err);
      return res.status(500).json({ error: 'Something went wrong. Please try again in a minute.' });
    }
  }

  if (!requireRole(req, res, 'owner')) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  if (!id || (type !== 'docx' && type !== 'pdf')) {
    return res.status(400).json({ error: 'Query params "id" and "type" (docx|pdf) are required' });
  }

  try {
    const supabase = getSupabaseClient();
    const column = type === 'docx' ? 'docx_storage_path' : 'pdf_storage_path';
    const { data: row, error: rowError } = await supabase
      .from('fbpg_proposals')
      .select(column)
      .eq('id', id)
      .single();
    if (rowError) throw rowError;

    const path = row[column];
    if (!path || path === 'n/a') {
      return res.status(404).json({ error: `No ${type} file stored for this proposal` });
    }

    const { data: signed, error: signError } = await supabase.storage
      .from('proposals')
      .createSignedUrl(path, LINK_TTL_SECONDS);
    if (signError) throw signError;

    return res.status(200).json({ url: signed.signedUrl });
  } catch (err) {
    console.error('Signing proposal link failed:', err);
    return res.status(500).json({ error: 'Could not create download link', details: err.message });
  }
};
