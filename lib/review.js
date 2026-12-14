const crypto = require('crypto');

// Client review links: /review/<token> shows a proposal without sign-in,
// takes comments, and takes a finger-drawn signature to approve it.
//
// Tables (supabase/schema.sql Phase 10):
//   fbpg_review_links    -- one row per link sent. Approval lives on the
//                           link: who signed, the signature, and a snapshot
//                           of exactly what they signed, so the link keeps
//                           showing that even if the proposal is edited.
//   fbpg_review_comments -- one thread per proposal (client + owner).
//
// The signature only prints on the PDF while the proposal still matches
// what was signed (same rooms, prices, terms...). Edit it afterwards and
// the PDF goes back to a blank signature line until a new link is signed.

const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function validToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Owner-only cost budgets and pricing math never go to the client.
function stripBudgets(sections) {
  return (sections || []).map(({ budget: _budget, pricing: _pricing, ...s }) => s);
}

// What the client is agreeing to. Anything else (status, payments, budgets,
// files) can change without un-signing the proposal.
const SIGNED_FIELDS = ['client', 'sections', 'totalAmount', 'totalLabel', 'notes', 'clientSupplied',
  'investmentNote', 'paymentTerms', 'expirationDate', 'termsAndConditions'];
// Kept with the snapshot for display only.
const SNAPSHOT_FIELDS = [...SIGNED_FIELDS, 'proposalNum', 'date'];

function contentKey(data) {
  const picked = {};
  SIGNED_FIELDS.forEach((f) => {
    let v = data[f];
    if (f === 'sections') v = stripBudgets(v);
    if (f === 'client') {
      const c = v || {};
      v = { name: c.name || '', address: c.address || '', phone: c.phone || '', email: c.email || '' };
    }
    if (f === 'totalAmount') v = Number(v) || 0;
    if (v === '' || v === null) v = undefined;
    if (Array.isArray(v) && !v.length && f !== 'sections') v = undefined;
    picked[f] = v;
  });
  return stableStringify(picked);
}

// The proposal data to keep with a signature (rendering data, no budgets).
function snapshotOf(data) {
  const snap = {};
  SNAPSHOT_FIELDS.forEach((f) => { if (data[f] !== undefined) snap[f] = f === 'sections' ? stripBudgets(data[f]) : data[f]; });
  return snap;
}

async function listLinks(supabase, proposalId) {
  const { data, error } = await supabase
    .from('fbpg_review_links')
    .select('token, proposal_id, created_at, last_viewed_at, approved_at, signer_name, signature, snapshot, approved_total')
    .eq('proposal_id', proposalId);
  if (error) throw error;
  return (data || []).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

function latestApproved(links) {
  return links.filter((l) => l.approved_at)
    .sort((a, b) => String(b.approved_at).localeCompare(String(a.approved_at)))[0] || null;
}

function approvalOf(link) {
  return { name: link.signer_name, signature: link.signature, signedAt: link.approved_at };
}

// { approval, dropped }: the signature to print for this proposal data, if
// the latest signed link still matches it. dropped = it was signed, but
// has since been changed.
async function approvalForData(supabase, proposalId, data) {
  if (!proposalId) return { approval: null, dropped: false };
  const signed = latestApproved(await listLinks(supabase, proposalId));
  if (!signed || !signed.snapshot) return { approval: null, dropped: false };
  if (contentKey(signed.snapshot) === contentKey(data)) return { approval: approvalOf(signed), dropped: false };
  return { approval: null, dropped: true };
}

async function listComments(supabase, proposalId) {
  const { data, error } = await supabase
    .from('fbpg_review_comments')
    .select('id, from_client, name, body, created_at')
    .eq('proposal_id', proposalId);
  if (error) throw error;
  return (data || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

function siteUrl(req) {
  const host = (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '';
  const proto = (req.headers && req.headers['x-forwarded-proto']) || (/^localhost|^127\./.test(host) ? 'http' : 'https');
  return host ? `${proto}://${host}` : '';
}

// Emails the owner through Resend (RESEND_API_KEY + NOTIFY_EMAIL on
// Vercel). Not set up yet = no email, never an error for the client.
async function notifyOwner(subject, text) {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.NOTIFY_EMAIL;
  if (!key || !to) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.NOTIFY_FROM || 'FB Proposals <onboarding@resend.dev>',
        to: to.split(',').map((s) => s.trim()).filter(Boolean),
        subject,
        text,
      }),
    });
    if (!res.ok) console.error('notify email failed:', res.status, await res.text().catch(() => ''));
    return res.ok;
  } catch (err) {
    console.error('notify email failed:', err);
    return false;
  }
}

module.exports = {
  newToken, validToken, contentKey, snapshotOf, stripBudgets, listLinks, latestApproved,
  approvalOf, approvalForData, listComments, siteUrl, notifyOwner,
};
