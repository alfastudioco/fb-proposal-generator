// Shared HTML/CSS template for the proposal. Used two ways:
//   1. Fed into headless Chromium to print the PDF deliverable
//      (editable: false, or omitted -- the default).
//   2. Returned by POST /api/preview for the browser's live preview
//      (editable: true) -- contenteditable fields + add/remove controls,
//      bridged back to app.js via postMessage since the preview lives in
//      an <iframe> (a separate document). See the bridge script and CSS
//      near the bottom of renderProposalHtml for the wire format:
//      { source: 'fbpg-preview', type: 'edit', field, value } for text
//      edits (sent on blur, not on every keystroke, so re-rendering the
//      sidebar never fights an in-progress edit), and
//      { source: 'fbpg-preview', type: 'structural', action, payload }
//      for add/remove (handled in app.js by re-using the exact same
//      addRoom/removeRoom/addScopeItem/etc. functions the sidebar
//      buttons already call).
//
// Pulls its raw color/font constants from styles.js (the same source the
// docx builders use) so a brand-color change only happens in one place.
// The docx-specific unit helpers (pt/spacingPt/borderPt) do NOT apply here
// — this is plain CSS, not docx XML.

const fs = require('fs');
const path = require('path');
const rawStyles = require('./styles');
const { CONTACT } = require('./footer');
const { COMMITMENT_TEXT } = require('./totals');
const { lineQty, lineTotal, hasLineItems } = require('./lineItems');
const { buildPaymentSummary } = require('./paymentSummary');

// styles.js exports bare hex (no leading '#') for docx's color options;
// CSS needs the '#'. Convert once here rather than sprinkling '#' + X
// through the template below.
const NAVY = `#${rawStyles.NAVY}`;
const NAVY_DARK = `#${rawStyles.NAVY_DARK}`;
const ORANGE = `#${rawStyles.ORANGE}`;
const GRAY = `#${rawStyles.GRAY}`;
const LGRAY = `#${rawStyles.LGRAY}`;
const BULLET_TEXT_COLOR = `#${rawStyles.BULLET_TEXT_COLOR}`;
const { FONT, ACCENT_FONT, formatCurrency } = rawStyles;

const LOGO_PATH = path.join(__dirname, '..', 'assets', 'logo_rgb.png');

let logoDataUri;
function getLogoDataUri() {
  if (!logoDataUri) {
    logoDataUri = `data:image/png;base64,${fs.readFileSync(LOGO_PATH).toString('base64')}`;
  }
  return logoDataUri;
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// ---- Editable-mode helpers --------------------------------------------
// Only ever emitted when editable === true; the non-editable (PDF/print)
// path never sees a contenteditable attribute or a data-action control.

function editableAttrs(field, multiline) {
  return ` contenteditable="true" data-field="${esc(field)}"${multiline ? ' data-multiline="true"' : ''}`;
}

function dataAttrs(payload) {
  return Object.entries(payload).map(([k, v]) => ` data-${k}="${esc(v)}"`).join('');
}

function removeControl(action, payload, label) {
  return `<span class="fbpg-remove" data-action="${esc(action)}"${dataAttrs(payload)}>${label ? `${esc(label)} ` : ''}×</span>`;
}

function addControl(action, payload, label) {
  return `<div class="fbpg-add" data-action="${esc(action)}"${dataAttrs(payload)}>+ ${esc(label)}</div>`;
}

function insertBulletControl(payload) {
  return `<div class="fbpg-insert" data-action="insert-bullet"${dataAttrs(payload)}>+ Insert bullet</div>`;
}

function renderScopeColumn(items = [], editable, sectionIndex, side) {
  const itemsHtml = items
    .map((item, i) => {
      const field = `sections.${sectionIndex}.${side}Scope.${i}.text`;
      const remove = editable ? removeControl('remove-item', { section: sectionIndex, side, index: i }) : '';
      // One insert point before every existing item (including the first)
      // plus the "Add bullet" link after the last one below covers every
      // position in the column, not just the end.
      const insertBefore = editable ? insertBulletControl({ section: sectionIndex, side, index: i }) : '';
      if (item.type === 'tradeLabel') {
        return `${insertBefore}<div class="trade-label"><span${editable ? editableAttrs(field) : ''}>${esc(item.text)}</span>${remove}</div>`;
      }
      return `${insertBefore}<div class="bullet"><span class="dash">–</span><span${editable ? editableAttrs(field) : ''}>${esc(item.text)}</span>${remove}</div>`;
    })
    .join('');
  const addHtml = editable ? addControl('add-bullet', { section: sectionIndex, side }, 'Add bullet') : '';
  return itemsHtml + addHtml;
}

function formatQty(q) {
  return Number.isInteger(q) ? String(q) : String(Math.round(q * 100) / 100);
}

// Priced lines under a room's banner (generator/lineItems.js): description
// with an optional gray detail, an optional "3 ×" quantity column (only
// when some line has a quantity), and the line total on the right. Matches
// buildLineItems in sections.js. hidePrice ("show total only") drops the
// prices, same as the banner.
function renderLineItems(section, isHero, editable, sectionIndex) {
  const items = section.lineItems || [];
  if (!items.length) {
    return editable ? `<div class="line-items-add${isHero ? ' is-hero' : ''}">${addControl('add-line-item', { section: sectionIndex }, 'Add line item')}</div>` : '';
  }
  const showQty = items.some((item) => lineQty(item) !== 1);
  const showPrice = !section.hidePrice;
  const rows = items.map((item, j) => {
    const field = (key) => `sections.${sectionIndex}.lineItems.${j}.${key}`;
    const qty = lineQty(item);
    const qtyHtml = showQty ? `<td class="li-qty">${qty !== 1 ? `${esc(formatQty(qty))} ×` : ''}</td>` : '';
    const textHtml = editable ? `<span${editableAttrs(field('text'))}>${esc(item.text || '')}</span>` : esc(item.text || '');
    const detailHtml = editable
      ? `<span class="li-detail"${editableAttrs(field('detail'))}>${esc(item.detail || '')}</span>`
      : (item.detail ? `<span class="li-detail">${esc(item.detail)}</span>` : '');
    const eachHtml = showPrice && qty !== 1 ? `<span class="li-detail">${esc(formatCurrency(item.price))} each</span>` : '';
    let priceHtml = '';
    if (showPrice) {
      // A qty line's right-hand figure is computed (qty x each), so only
      // single-unit lines are directly editable in the preview.
      const amount = esc(formatCurrency(lineTotal(item)));
      priceHtml = `<td class="li-price">${editable && qty === 1 ? `<span${editableAttrs(field('price'))}>${amount}</span>` : amount}</td>`;
    }
    const removeHtml = editable ? `<td class="li-remove">${removeControl('remove-line-item', { section: sectionIndex, index: j })}</td>` : '';
    return `<tr>${qtyHtml}<td class="li-desc">${textHtml}${detailHtml}${eachHtml}</td>${priceHtml}${removeHtml}</tr>`;
  }).join('');
  const addHtml = editable ? addControl('add-line-item', { section: sectionIndex }, 'Add line item') : '';
  return `<table class="line-items${isHero ? ' is-hero' : ''}">${rows}</table>${addHtml ? `<div class="line-items-add${isHero ? ' is-hero' : ''}">${addHtml}</div>` : ''}`;
}

function renderSection(section, isHero, editable, sectionIndex) {
  const priceLabel = section.priceLabel || 'INVESTMENT';
  const titleField = `sections.${sectionIndex}.title`;
  const subtitleField = `sections.${sectionIndex}.subtitle`;
  const priceLabelField = `sections.${sectionIndex}.priceLabel`;
  const priceField = `sections.${sectionIndex}.price`;

  const titleHtml = editable
    ? `<span${editableAttrs(titleField)}>${esc(section.title || '')}</span>`
    : esc(section.title || '');
  const subtitleHtml = editable
    ? `<span class="banner-subtitle"${editableAttrs(subtitleField)}>${esc(section.subtitle || '')}</span>`
    : (section.subtitle ? `<span class="banner-subtitle">${esc(section.subtitle)}</span>` : '');
  const priceLabelHtml = editable
    ? `<span${editableAttrs(priceLabelField)}>${esc(priceLabel)}</span>`
    : esc(priceLabel);
  // With line items the room price is their sum -- not typed directly.
  const priceAmountHtml = editable && !hasLineItems(section)
    ? `<span${editableAttrs(priceField)}>${esc(formatCurrency(section.price))}</span>`
    : esc(formatCurrency(section.price));

  // Clean "rule" banner (matches generator/sections.js): small orange
  // number, serif title with inline gray subtitle, price on the right, one
  // thin orange rule underneath. hidePrice ("show total only") drops the
  // price cell; single-section (hero) proposals drop the number.
  const numHtml = isHero ? '' : `<td class="badge">${esc(String(section.num).padStart(2, '0'))}</td>`;
  const priceHtml = section.hidePrice ? '' : `
        <td class="banner-price"><span class="investment-label">${priceLabelHtml}</span><span class="investment-amount">${priceAmountHtml}</span></td>`;

  const bannerHtml = `
    <table class="banner${isHero ? ' banner-hero' : ''}">
      <tr>
        ${numHtml}<td class="banner-title">${titleHtml}${subtitleHtml}</td>${priceHtml}
      </tr>
    </table>
  `;

  const roomControlsHtml = editable
    ? `<div class="fbpg-room-controls">${removeControl('remove-room', { section: sectionIndex }, 'Remove Room')}</div>`
    : '';

  // A line-items-only room (e.g. Cabinetry & Millwork split by area) has no
  // bullets -- skip the empty scope block in the delivered document so the
  // lines sit right under the banner. The editable preview keeps it for
  // its "+ Add bullet" controls.
  const hasScope = (section.leftScope || []).length || (section.rightScope || []).length;
  const showScope = editable || hasScope || !hasLineItems(section);
  const scopeHtml = showScope ? `
      <table class="scope${hasLineItems(section) ? ' has-line-items' : ''}">
        <tr>
          <td class="scope-col">${renderScopeColumn(section.leftScope, editable, sectionIndex, 'left')}</td>
          <td class="divider"></td>
          <td class="scope-col">${renderScopeColumn(section.rightScope, editable, sectionIndex, 'right')}</td>
        </tr>
      </table>` : '';

  return `
    <div class="fbpg-room">
      ${roomControlsHtml}
      ${bannerHtml}
      ${scopeHtml}
      ${renderLineItems(section, isHero, editable, sectionIndex)}
    </div>
  `;
}

function renderClientSupplied(items = [], editable) {
  if (!items.length && !editable) return '';
  const itemsHtml = items
    .map((t, i) => `
      <div class="bullet">
        <span class="dash">–</span>
        <span${editable ? editableAttrs(`clientSupplied.${i}`) : ''}>${esc(t)}</span>
        ${editable ? removeControl('remove-client-supplied', { index: i }) : ''}
      </div>
    `)
    .join('');
  return `
    <div class="section-label">Client-Supplied Items</div>
    ${itemsHtml}
    ${editable ? addControl('add-client-supplied', {}, 'Add item') : ''}
  `;
}

// Plain labeled text blocks, not boxes -- see the matching comment in
// generator/sections.js's buildLabeledTextBlock for why: two identical
// bordered/tinted boxes sandwiching the dark investment/payment box read as
// a busy stack of competing containers. The investment/payment box is the
// one deliberate "box" left in the document.
//
// In editable mode this becomes one free-text contenteditable block (real
// newlines, no per-line dash prefix) rather than the dash-bulleted lines
// the final PDF/docx renders -- simpler to sync line edits/adds/removes as
// plain text than to keep an array of line-divs in lockstep. The polished
// bulleted look comes back the moment editable is off (i.e. in the actual
// generated files).
function renderLabeledTextBlock(heading, bodyText, field, editable, extraClass) {
  if (editable) {
    return `
      <div class="notes-block${extraClass ? ` ${extraClass}` : ''}">
        <div class="notes-heading">${esc(heading)}</div>
        <div class="notes-text"${editableAttrs(field, true)}>${esc(bodyText || '')}</div>
      </div>
    `;
  }

  if (!bodyText || !bodyText.trim()) return '';
  const lines = bodyText.split('\n').map((l) => l.trim()).filter(Boolean);
  const body =
    lines.length > 1
      ? lines.map((l) => `<div class="bullet notes-text"><span class="dash">–</span><span>${esc(l)}</span></div>`).join('')
      : `<div class="notes-text">${esc(lines[0] || '')}</div>`;
  return `
    <div class="notes-block${extraClass ? ` ${extraClass}` : ''}">
      <div class="notes-heading">${esc(heading)}</div>
      ${body}
    </div>
  `;
}

function renderNotes(notesText, editable) {
  return renderLabeledTextBlock('Additional Notes & Exclusions', notesText, 'notes', editable);
}

function renderTerms(termsText, editable) {
  return renderLabeledTextBlock('Terms & Conditions', termsText, 'termsAndConditions', editable, 'terms-box');
}

// Recorded payments under the total (generator/paymentSummary.js); nothing
// at all when there are none. Read-only even in the editable preview --
// payments are recorded on Past Proposals. Matches paymentSummaryParagraphs
// in totals.js.
function renderPaymentSummary(payments, totalAmount) {
  const summary = buildPaymentSummary(payments, totalAmount);
  if (!summary) return '';
  const lines = summary.lines
    .map((l) => `<div class="paid-line"><span>${esc(l.label)}</span><b>−${esc(formatCurrency(l.amount))}</b></div>`)
    .join('');
  const balance = summary.showBalanceAmount ? `<b>${esc(formatCurrency(summary.balance))}</b>` : '';
  return `
        <div class="paid-summary">
          ${lines}
          <div class="paid-balance${summary.showBalanceAmount ? '' : ' is-paid'}"><span>${esc(summary.balanceLabel)}</span>${balance}</div>
        </div>`;
}

function renderPaymentTerms(paymentTerms, editable) {
  const { lines, note } = paymentTerms;
  const linesHtml = lines
    .map((line, i) => `
      <div class="payment-terms-line">
        <span class="payment-terms-label"${editable ? editableAttrs(`paymentTerms.lines.${i}.label`) : ''}>${esc(line.label)}</span>
        <span class="payment-terms-amount"${editable ? editableAttrs(`paymentTerms.lines.${i}.amount`) : ''}>${esc(formatCurrency(line.amount))}</span>
        ${editable ? removeControl('remove-payment-line', { index: i }) : ''}
      </div>
    `)
    .join('');
  const noteHtml = editable
    ? `<div class="payment-terms-note"${editableAttrs('paymentTerms.note', true)}>${esc(note || '')}</div>`
    : (note ? `<div class="payment-terms-note">${esc(note)}</div>` : '');
  return `
    <td class="commitment-box payment-terms-box">
      <div class="commitment-label">PAYMENT TERMS</div>
      ${linesHtml}
      ${editable ? addControl('add-payment-line', {}, 'Add line') : ''}
      ${noteHtml}
    </td>
  `;
}

// Bridges edits made inside this <iframe> document back to app.js in the
// parent window. Text edits post on blur/Enter (not on every keystroke) so
// a debounced sidebar-triggered re-render never yanks focus mid-edit; the
// add/remove controls post immediately on click.
function renderEditableBridgeScript() {
  return `
  <script>
  (function() {
    function post(msg) {
      window.parent.postMessage(Object.assign({ source: 'fbpg-preview' }, msg), '*');
    }

    document.addEventListener('focusout', function(e) {
      var el = e.target;
      if (el && el.hasAttribute && el.hasAttribute('data-field') && el.getAttribute('contenteditable') === 'true') {
        post({ type: 'edit', field: el.getAttribute('data-field'), value: el.innerText });
      }
    }, true);

    document.addEventListener('keydown', function(e) {
      var el = e.target;
      if (el && el.hasAttribute && el.hasAttribute('data-field') && el.getAttribute('contenteditable') === 'true') {
        if (e.key === 'Enter' && el.getAttribute('data-multiline') !== 'true') {
          e.preventDefault();
          el.blur();
        }
      }
    });

    document.addEventListener('click', function(e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      e.preventDefault();
      var payload = {};
      ['section', 'side', 'index'].forEach(function(key) {
        var v = btn.getAttribute('data-' + key);
        if (v !== null) payload[key] = (v !== '' && !isNaN(v)) ? Number(v) : v;
      });
      post({ type: 'structural', action: btn.getAttribute('data-action'), payload: payload });
    });
  })();
  </script>
  `;
}

function renderEditableStyles() {
  return `
  /* min-width/min-height matter: an empty contenteditable span has zero
     box size by default and is otherwise unclickable -- there'd be
     nothing to click to start typing into a just-added empty bullet. */
  [contenteditable="true"] { display: inline-block; min-width: 24px; min-height: 1.2em; outline: none; border-radius: 2px; cursor: text; transition: background 0.15s; }
  [contenteditable="true"]:hover { background: rgba(217, 79, 12, 0.06); }
  [contenteditable="true"]:focus { background: rgba(217, 79, 12, 0.1); box-shadow: 0 0 0 1px rgba(217, 79, 12, 0.45); }
  div[contenteditable="true"] { display: block; min-width: auto; }
  .fbpg-remove { cursor: pointer; color: #b3261e; font-size: 8pt; font-weight: bold; margin-left: 8px; opacity: 0.35; user-select: none; white-space: nowrap; }
  .fbpg-remove:hover { opacity: 1; }
  .fbpg-add { cursor: pointer; display: inline-block; color: ${ORANGE}; font-size: 9pt; font-weight: bold; margin: 6px 0; user-select: none; }
  .fbpg-add:hover { text-decoration: underline; }
  /* Faint by default (there's one of these before every single bullet) --
     brightens on hover so it stays discoverable without being noisy. */
  .fbpg-insert { cursor: pointer; color: ${ORANGE}; font-size: 7.5pt; font-weight: bold; opacity: 0.25; user-select: none; margin: 1px 0; }
  .fbpg-insert:hover { opacity: 1; text-decoration: underline; }
  .fbpg-room { position: relative; margin-bottom: 4px; }
  .fbpg-room-controls { text-align: right; margin-bottom: 4px; }
  .fbpg-add-room { margin: 12px 0; }
  `;
}

// The client's finger-drawn signature from the review link (lib/review.js),
// or the blank line to sign by hand. Only a PNG data URL is ever printed.
function formatSignedAt(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'long', day: 'numeric', year: 'numeric' });
}

function renderClientSignature(approval) {
  const sig = approval && typeof approval.signature === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(approval.signature)
    ? approval.signature : '';
  if (!sig) {
    return `<div class="signature-line"></div>
        <div class="signature-caption">CLIENT ACCEPTANCE &amp; DATE</div>`;
  }
  return `<div class="signature-line is-signed"><img class="signature-img" src="${sig}" alt="Client signature"></div>
        <div class="signature-caption">CLIENT ACCEPTANCE — ${esc(String(approval.name || '').toUpperCase())}, ${esc(formatSignedAt(approval.signedAt).toUpperCase())}</div>`;
}

function renderProposalHtml(data, { editable = false } = {}) {
  const {
    client, sections = [], clientSupplied = [], notes = '', totalLabel = '', totalAmount, investmentNote,
    proposalNum, date, updated, paymentTerms, expirationDate, termsAndConditions, payments, approval,
  } = data;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  body {
    font-family: ${FONT}, sans-serif;
    color: #1a1a1a;
    margin: 0;
    padding: 32px 40px;
    font-size: 10pt;
  }
  table { width: 100%; border-collapse: collapse; }
  td { vertical-align: middle; padding: 0; }

  /* Keeps each of these boxed sections intact across a PDF page boundary --
     without this, Chromium's print engine can split a box mid-content the
     same way Word can split a table row (see cantSplit in generator/*.js).
     Deliberately excludes .scope and .notes-block -- long-form content
     needs to be able to paginate normally, or it'd get pushed whole to the
     next page with a large blank gap whenever it's just short of fitting. */
  .header-table, .meta-bar, .banner,
  .totals-table, .contact-table, .signature-table {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .header-table td { padding-bottom: 6px; }
  .logo { height: 50px; }
  .header-right { text-align: right; color: ${NAVY}; font-weight: bold; font-size: 11pt; letter-spacing: 1.5px; }
  .header-rule { border: none; border-top: 2pt solid ${ORANGE}; margin: 10pt 0 20pt; }

  /* Refined rather than a solid tinted block -- clean whitespace with a
     hairline divider between each field reads calmer than a filled bar. */
  .meta-bar td { padding: 4px 20px; width: 25%; border-left: 1pt solid #e4e4e4; }
  .meta-bar td:first-child { padding-left: 0; border-left: none; }
  .meta-label { color: ${GRAY}; font-size: 7.5pt; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; margin-bottom: 4px; }
  .meta-value { color: ${NAVY}; font-size: 10pt; font-weight: bold; }
  .meta-value.client-name { font-family: ${ACCENT_FONT}, serif; font-size: 13pt; font-weight: normal; margin-bottom: 2px; }
  .meta-rule { display: none; }

  /* Clean "rule" banner: no filled blocks -- small orange number, serif
     title with an inline gray subtitle, price on the right, and one thin
     orange rule under the row. Matches buildSectionBanner in sections.js. */
  .banner { margin: 22px 0 0; border-bottom: 1.5pt solid ${ORANGE}; }
  .banner td { vertical-align: baseline; padding: 0 0 6px; }
  .badge { color: ${ORANGE}; font-size: 10.5pt; font-weight: bold; letter-spacing: 1px; width: 42px; white-space: nowrap; }
  .banner-title { color: ${NAVY_DARK}; font-family: ${ACCENT_FONT}, serif; font-weight: normal; font-size: 18pt; letter-spacing: 0.2px; }
  .banner-subtitle { font-family: ${FONT}, sans-serif; color: ${LGRAY}; font-size: 9pt; letter-spacing: normal; margin-left: 10px; }
  .banner-price { text-align: right; white-space: nowrap; width: 1%; padding-left: 16px; }
  .investment-label { color: ${LGRAY}; font-size: 7.5pt; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; margin-right: 10px; }
  .investment-amount { font-family: ${ACCENT_FONT}, serif; color: ${NAVY_DARK}; font-size: 15pt; }

  .scope { margin: 16px 0 24px; }
  .scope-col { width: 49.8%; vertical-align: top; padding-right: 20px; }
  .divider { width: 1px; background: #d9d9d9; }
  .trade-label { color: ${NAVY}; font-size: 9.5pt; font-weight: bold; margin: 12px 0 6px; }
  .trade-label:first-child { margin-top: 0; }
  .bullet { display: flex; gap: 6px; font-size: 9pt; color: ${BULLET_TEXT_COLOR}; margin-bottom: 7px; }
  .dash { color: ${NAVY}; font-weight: bold; }

  /* Priced line items under a banner, indented to line up with the room
     title (the number column is 42px). Hairline between lines, line total
     right-aligned. Matches buildLineItems in sections.js. */
  .scope.has-line-items { margin-bottom: 6px; }
  .line-items { margin: 10px 0 24px 42px; width: calc(100% - 42px); }
  .line-items.is-hero { margin-left: 0; width: 100%; }
  .line-items tr { break-inside: avoid; page-break-inside: avoid; }
  .line-items td { padding: 7px 0; border-bottom: 1px solid #ececec; font-size: 10pt; vertical-align: baseline; }
  .line-items tr:last-child td { border-bottom: none; }
  .li-desc { color: ${BULLET_TEXT_COLOR}; }
  .li-detail { color: ${LGRAY}; font-size: 8.5pt; margin-left: 8px; }
  .li-qty { color: ${LGRAY}; font-size: 9pt; width: 44px; white-space: nowrap; }
  .li-price { text-align: right; white-space: nowrap; color: ${NAVY_DARK}; font-weight: bold; width: 1%; padding-left: 20px; }
  .li-remove { width: 1%; white-space: nowrap; }
  .line-items-add { margin: 0 0 20px 42px; }
  .line-items-add.is-hero { margin-left: 0; }

  .section-label { color: ${NAVY}; font-size: 10.5pt; font-weight: bold; letter-spacing: 0.5px; border-bottom: 1pt solid ${LGRAY}; padding-bottom: 5px; margin: 20px 0 10px; }

  /* Plain labeled text block, not a box -- see generator/sections.js's
     buildLabeledTextBlock comment for why. */
  .notes-block { margin: 20px 0; }
  .notes-heading { color: ${NAVY}; font-size: 9pt; font-weight: bold; letter-spacing: 0.5px; border-bottom: 1pt solid ${LGRAY}; padding-bottom: 7px; margin-bottom: 10px; }
  .notes-text, .notes-block .bullet { font-style: italic; color: ${GRAY}; font-size: 9.5pt; white-space: pre-wrap; }

  /* Open, ruled layout (matches the room banners and generator/totals.js):
     no filled boxes -- thin navy rule on top, orange rule below, hairline
     between the total and the payment-terms / commitment column. */
  .totals-table { margin: 24px 0; border-top: 1pt solid ${NAVY_DARK}; border-bottom: 1.5pt solid ${ORANGE}; }
  .investment-box { padding: 16px 22px 14px 0; width: 50%; vertical-align: top; }
  .investment-box-label { color: ${LGRAY}; font-size: 8pt; font-weight: bold; letter-spacing: 1.2px; text-transform: uppercase; margin-bottom: 6px; }
  .investment-box-sub { color: ${GRAY}; font-size: 10pt; margin-bottom: 2px; }
  .investment-box-amount { font-family: ${ACCENT_FONT}, serif; color: ${NAVY_DARK}; font-size: 30pt; margin-top: 4px; }
  .investment-box-note { color: ${GRAY}; font-style: italic; font-size: 9pt; margin-top: 8px; white-space: pre-wrap; }
  .paid-summary { margin-top: 12px; border-top: 1pt solid #e4e4e4; padding-top: 8px; }
  .paid-line { display: flex; justify-content: space-between; font-size: 10pt; margin-bottom: 4px; }
  .paid-line span { color: ${GRAY}; }
  .paid-line b { color: ${NAVY_DARK}; }
  .paid-balance { display: flex; justify-content: space-between; align-items: baseline; margin-top: 6px; padding-top: 6px; border-top: 1pt solid #e4e4e4; }
  .paid-balance span { color: ${LGRAY}; font-size: 8pt; font-weight: bold; letter-spacing: 1.2px; text-transform: uppercase; }
  .paid-balance b { font-family: ${ACCENT_FONT}, serif; color: ${ORANGE}; font-size: 18pt; font-weight: normal; }
  .paid-balance.is-paid span { color: #2e7d4f; font-size: 9pt; }
  .commitment-box { padding: 16px 0 14px 22px; width: 50%; vertical-align: top; border-left: 1pt solid #dddddd; }
  .commitment-label { color: ${LGRAY}; font-size: 8pt; font-weight: bold; letter-spacing: 1.2px; text-transform: uppercase; margin-bottom: 8px; }
  .commitment-text { font-style: italic; color: ${GRAY}; font-size: 10pt; }

  .payment-terms-line { display: flex; justify-content: space-between; font-size: 10pt; margin-bottom: 5px; }
  .payment-terms-label { color: ${GRAY}; }
  .payment-terms-amount { color: ${NAVY_DARK}; font-weight: bold; }
  .payment-terms-note { font-style: italic; color: ${GRAY}; font-size: 9pt; margin-top: 10px; white-space: pre-wrap; }

  .expiration-line { text-align: center; font-style: italic; color: ${GRAY}; font-size: 9pt; margin: 6px 0 10px; }

  .footer-rule { border: none; border-top: 1pt solid ${LGRAY}; margin: 24px 0 12px; }
  .contact-table td { width: 33%; padding-right: 16px; }
  .contact-label { color: ${GRAY}; font-size: 7.5pt; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; margin-bottom: 3px; }
  .contact-value { color: ${NAVY}; font-size: 10pt; font-weight: bold; }
  .address-line { color: ${GRAY}; font-size: 9pt; margin-top: 5px; }

  .signature-table { margin-top: 32px; }
  .signature-cell { width: 47%; }
  .signature-line { border-bottom: 1pt solid ${LGRAY}; height: 30px; }
  .signature-line.is-signed { height: 48px; position: relative; }
  .signature-img { position: absolute; left: 0; bottom: 2px; height: 46px; max-width: 100%; }
  .signature-caption { color: ${LGRAY}; font-size: 8pt; letter-spacing: 0.5px; margin-top: 5px; }

  ${editable ? renderEditableStyles() : ''}
</style>
</head>
<body>

  <table class="header-table">
    <tr>
      <td><img class="logo" src="${getLogoDataUri()}" alt="FB Construction"></td>
      <td class="header-right">${updated ? 'UPDATED PROPOSAL' : 'PROJECT PROPOSAL'}</td>
    </tr>
  </table>
  <hr class="header-rule">

  <table class="meta-bar">
    <tr>
      <td>
        <div class="meta-label">Prepared For</div>
        <div class="meta-value client-name"${editable ? editableAttrs('client.name') : ''}>${esc(client.name)}</div>
        <div class="meta-value">
          ${editable
            ? `<span${editableAttrs('client.phone')}>${esc(client.phone || '')}</span>  •  <span${editableAttrs('client.email')}>${esc(client.email || '')}</span>`
            : esc([client.phone, client.email].filter(Boolean).join('  •  '))}
        </div>
      </td>
      <td>
        <div class="meta-label">Property</div>
        <div class="meta-value"${editable ? editableAttrs('client.address') : ''}>${esc(client.address)}</div>
      </td>
      <td>
        <div class="meta-label">Proposal No.</div>
        <div class="meta-value"${editable ? editableAttrs('proposalNum') : ''}>${esc(proposalNum)}</div>
      </td>
      <td>
        <div class="meta-label">Date</div>
        <div class="meta-value"${editable ? editableAttrs('date') : ''}>${esc(date)}</div>
      </td>
    </tr>
  </table>
  <hr class="meta-rule">

  ${sections.map((s, i) => renderSection(s, sections.length === 1, editable, i)).join('')}

  ${editable ? `<div class="fbpg-add-room">${addControl('add-room', {}, 'Add Room')}</div>` : ''}

  ${renderClientSupplied(clientSupplied, editable)}
  ${renderNotes(notes, editable)}

  <table class="totals-table">
    <tr>
      <td class="investment-box">
        <div class="investment-box-label">TOTAL PROJECT INVESTMENT</div>
        ${editable
          ? `<div class="investment-box-sub"${editableAttrs('totalLabel')}>${esc(totalLabel)}</div>`
          : (totalLabel ? `<div class="investment-box-sub">${esc(totalLabel)}</div>` : '')}
        <div class="investment-box-amount">${esc(formatCurrency(totalAmount))}</div>
        ${renderPaymentSummary(payments, totalAmount)}
        ${editable
          ? `<div class="investment-box-note"${editableAttrs('investmentNote', true)}>${esc(investmentNote || '')}</div>`
          : (investmentNote ? `<div class="investment-box-note">${esc(investmentNote)}</div>` : '')}
      </td>
      ${
        paymentTerms
          ? renderPaymentTerms(paymentTerms, editable)
          : `
      <td class="commitment-box">
        <div class="commitment-label">OUR COMMITMENT</div>
        <div class="commitment-text">${esc(COMMITMENT_TEXT)}</div>
      </td>
      `
      }
    </tr>
  </table>

  ${renderTerms(termsAndConditions, editable)}

  <hr class="footer-rule">
  <table class="contact-table">
    <tr>
      <td>
        <div class="contact-label">PHONE</div>
        <div class="contact-value">${esc(CONTACT.phone)}</div>
      </td>
      <td>
        <div class="contact-label">EMAIL</div>
        <div class="contact-value">${esc(CONTACT.email)}</div>
      </td>
      <td>
        <div class="contact-label">WEBSITE</div>
        <div class="contact-value">${esc(CONTACT.website)}</div>
      </td>
    </tr>
  </table>
  <div class="address-line">${esc(CONTACT.address)}</div>

  ${(expirationDate || editable) ? `<div class="expiration-line">This proposal is valid until ${editable ? `<span${editableAttrs('expirationDate')}>${esc(expirationDate || '')}</span>` : esc(expirationDate)}. Pricing is subject to change after this date.</div>` : ''}

  <table class="signature-table">
    <tr>
      <td class="signature-cell">
        <div class="signature-line"></div>
        <div class="signature-caption">FB CONSTRUCTION — AUTHORIZED SIGNATURE &amp; DATE</div>
      </td>
      <td style="width: 6%;"></td>
      <td class="signature-cell">
        ${renderClientSignature(approval)}
      </td>
    </tr>
  </table>

  ${editable ? renderEditableBridgeScript() : ''}

</body>
</html>`;
}

module.exports = { renderProposalHtml, esc };
