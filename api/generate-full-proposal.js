const { getAnthropicClient } = require('../lib/anthropic');
const { requireRole } = require('../lib/auth');
const { buildSnippetContext, getComparablePricing } = require('../lib/proposalContext');
const { buildSectionsProperty } = require('../lib/proposalDraftTool');
const { applyLineItemTotals } = require('../generator/lineItems');

const MODEL = 'claude-sonnet-5';

const DRAFT_TOOL = {
  name: 'draft_full_proposal',
  description:
    'Records a full multi-section scope-of-work, with a rough starting price per section, drafted from a plain-language ' +
    'description of an entire remodeling project.',
  input_schema: {
    type: 'object',
    properties: {
      sections: buildSectionsProperty({
        sectionsDescription: 'The project split into logical rooms/areas, in a sensible working order.',
        priceDescription: 'A rough total dollar price for this section, as a plain number (no currency symbol).',
        itemsDescription:
          'Scope items in reading order. Group related bullets under a tradeLabel, alternating trade groups the way real proposals do.',
        titleDescription: 'Room or area name, e.g. "Kitchen" or "Hall Bathroom".',
      }),
      priceRationale: {
        type: 'string',
        description: 'One or two sentences explaining the overall estimate and flagging it as a starting point that must be verified before sending.',
      },
      notes: { type: 'string', description: 'Exclusions or general notes implied by the description. Empty string if none.' },
      clientSupplied: {
        type: 'array',
        description: 'Items the description implies the client/owner is supplying themselves, if any.',
        items: { type: 'string' },
      },
    },
    required: ['sections', 'priceRationale', 'notes', 'clientSupplied'],
  },
};

const SCOPE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['tradeLabel', 'bullet'] },
    text: { type: 'string' },
  },
  required: ['type', 'text'],
};

// Distinct from buildSectionsProperty (used by DRAFT_TOOL above): that shape
// is a flat items[] list later split left/right by splitSnippetItems's
// alternating-trade-group heuristic, which is fine when drafting from
// nothing. Here, rooms already have an explicit, possibly hand-arranged
// leftScope/rightScope split, so this keeps both arrays separate end to end
// -- re-flattening and re-splitting on every edit would silently reshuffle
// column placement for rooms the instruction never mentioned.
// Priced lines inside a room (generator/lineItems.js). price is per unit;
// the room's price is always recomputed as the sum of qty x price.
const LINE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
    detail: { type: 'string' },
    qty: { type: 'number' },
    price: { type: 'number' },
  },
  required: ['text', 'price'],
};

const SECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string' },
    subtitle: { type: 'string' },
    price: { type: 'number' },
    priceLabel: { type: 'string' },
    leftScope: { type: 'array', items: SCOPE_ITEM_SCHEMA },
    rightScope: { type: 'array', items: SCOPE_ITEM_SCHEMA },
    lineItems: {
      type: 'array',
      items: LINE_ITEM_SCHEMA,
      description: 'Priced lines in this room (e.g. each cabinetry area, or each small item purchased). When present, ' +
        'the room price is set automatically to the sum of qty x price -- keep every existing line unless told otherwise.',
    },
  },
  required: ['title', 'price', 'leftScope', 'rightScope'],
};

// The model returns only what changed (a patch), not the whole proposal --
// echoing every room and the full Terms & Conditions back on each edit blew
// through max_tokens / the 60s function limit on real-sized proposals.
// applyEditPatch() below merges the patch into the proposal the client sent,
// so the endpoint's response shape is unchanged.
const EDIT_TOOL = {
  name: 'apply_proposal_edit',
  description:
    'Records ONLY the changes needed to carry out the instruction. Anything not mentioned here is kept exactly as-is.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      message: {
        type: 'string',
        description:
          'One or two plain sentences to the contractor: what you changed, or -- if the proposal format can\'t do ' +
          'what they asked -- say so plainly and suggest the closest thing it can do. Never fake a request by ' +
          'changing unrelated content.',
      },
      hideAllSectionPrices: {
        type: 'boolean',
        description:
          'Set true to hide every room\'s individual price so only the total project investment shows (e.g. "only ' +
          'show the total"); false to show them all again. Omit to leave as-is. This is proposal-wide -- prices ' +
          'can\'t be hidden on only some rooms.',
      },
      sectionChanges: {
        type: 'array',
        description:
          'One entry per room/section that is updated, added, or removed. Omit rooms the instruction does not touch. ' +
          '"index" is the 0-based position of the room in the CURRENT proposal (required for update/remove). ' +
          'For update/add, "section" is the complete room after the change (all its scope items, not just the new ones).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: { type: 'string', enum: ['update', 'add', 'remove'] },
            index: { type: 'integer' },
            section: SECTION_SCHEMA,
          },
          required: ['op'],
        },
      },
      fieldChanges: {
        type: 'object',
        additionalProperties: false,
        description: 'Only the proposal-level fields that change, with their complete new value. Omit unchanged fields.',
        properties: {
          notes: { type: 'string' },
          termsAndConditions: { type: 'string' },
          totalLabel: { type: 'string' },
          investmentNote: { type: 'string' },
          expirationDate: { type: 'string' },
          clientSupplied: { type: 'array', items: { type: 'string' } },
          paymentTerms: {
            type: ['object', 'null'],
            description: 'The complete new payment terms, or null to remove them.',
            properties: {
              lines: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { label: { type: 'string' }, amount: { type: 'number' } },
                  required: ['label', 'amount'],
                },
              },
              note: { type: 'string' },
            },
          },
        },
      },
    },
    required: ['message', 'sectionChanges', 'fieldChanges'],
  },
};

function editableSection(s) {
  return {
    title: s.title || '',
    subtitle: s.subtitle || '',
    price: Number(s.price) || 0,
    priceLabel: s.priceLabel || '',
    leftScope: s.leftScope || [],
    rightScope: s.rightScope || [],
    ...(Array.isArray(s.lineItems) && s.lineItems.length
      ? {
        lineItems: s.lineItems.map((it) => ({
          text: it.text || '',
          detail: it.detail || undefined,
          qty: Number(it.qty) > 0 ? Number(it.qty) : undefined,
          price: Number(it.price) || 0,
        })),
      }
      : {}),
  };
}

function applyEditPatch(proposal, patch) {
  const sections = (proposal.sections || []).map(editableSection);
  // "Show total price only" is proposal-wide: stored as hidePrice on every
  // room, so re-apply it after the edit (updated/added rooms come back without it).
  const hideAll = typeof patch.hideAllSectionPrices === 'boolean'
    ? patch.hideAllSectionPrices
    : (proposal.sections || []).some((s) => s.hidePrice);
  const changes = patch.sectionChanges || [];
  const isValidIndex = (c) => Number.isInteger(c.index) && c.index >= 0 && c.index < sections.length;

  changes.filter((c) => c.op === 'update' && c.section && isValidIndex(c))
    .forEach((c) => { sections[c.index] = editableSection(c.section); });
  // The owner's cost lines are never shown to the model; carry each room's
  // over by position before removals shift the indexes.
  (proposal.sections || []).forEach((s, i) => {
    if (Array.isArray(s.budget) && s.budget.length && sections[i]) sections[i].budget = s.budget;
    if (Array.isArray(s.pricing) && s.pricing.length && sections[i]) sections[i].pricing = s.pricing;
  });
  // Removals by descending index so earlier removals don't shift later ones.
  changes.filter((c) => c.op === 'remove' && isValidIndex(c))
    .map((c) => c.index)
    .sort((a, b) => b - a)
    .forEach((i) => sections.splice(i, 1));
  changes.filter((c) => c.op === 'add' && c.section)
    .forEach((c) => sections.push(editableSection(c.section)));
  if (hideAll) sections.forEach((s) => { s.hidePrice = true; });
  // Rooms with line items: price follows the lines, whatever the model sent.
  applyLineItemTotals({ sections });

  const fields = patch.fieldChanges || {};
  const pick = (key, fallback) => (Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : fallback);
  return {
    message: patch.message || '',
    sections,
    notes: pick('notes', proposal.notes || ''),
    termsAndConditions: pick('termsAndConditions', proposal.termsAndConditions || ''),
    totalLabel: pick('totalLabel', proposal.totalLabel || ''),
    investmentNote: pick('investmentNote', proposal.investmentNote || ''),
    expirationDate: pick('expirationDate', proposal.expirationDate || ''),
    clientSupplied: pick('clientSupplied', proposal.clientSupplied || []),
    paymentTerms: pick('paymentTerms', proposal.paymentTerms || null),
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!requireRole(req, res, 'owner')) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const mode = req.query && req.query.mode === 'edit' ? 'edit' : 'draft';
  return mode === 'edit' ? handleEdit(req, res) : handleDraft(req, res);
};

async function handleDraft(req, res) {
  const { description } = req.body || {};
  if (typeof description !== 'string' || !description.trim()) {
    return res.status(400).json({ error: 'description is required' });
  }

  const comparable = await getComparablePricing(description);
  const comparableText = comparable.length
    ? comparable.map((c) => `- ${c.title}: $${c.price.toLocaleString('en-US')}`).join('\n')
    : '(no comparable past sections found)';

  const prompt = `You are drafting an entire residential remodeling proposal for FB Construction from a contractor's plain-\
language description of the whole job. Split the project into logical rooms/areas the way a real FB Construction \
proposal is organized, and write each section's scope in FB's voice: trade-label headers followed by specific, \
concrete bullet points (materials, dimensions, what's included) -- not vague marketing language.

EXAMPLE SCOPE LIBRARY (real language from past proposals, for voice/style reference):
${buildSnippetContext()}

RECENT COMPARABLE SECTION PRICING (for rough pricing context only -- may not be a close match):
${comparableText}

Project description from the contractor: "${description}"

Draft the full set of sections with a rough starting price each. Clearly note in the rationale that these prices are \
starting estimates the contractor must verify.`;

  try {
    const anthropic = getAnthropicClient();
    const response = await anthropic.messages.create({
      model: MODEL,
      // A whole-house job runs well past 4096 output tokens; a cut-off reply
      // comes back as an empty tool input, which used to show as "Done" with
      // no rooms added.
      max_tokens: 16000,
      tools: [DRAFT_TOOL],
      tool_choice: { type: 'tool', name: 'draft_full_proposal' },
      messages: [{ role: 'user', content: prompt }],
    });

    if (response.stop_reason === 'max_tokens') {
      throw new Error('This project is too big to draft in one pass — try describing half the rooms, then the rest.');
    }
    const toolUse = response.content.find((block) => block.type === 'tool_use');
    if (!toolUse || !Array.isArray(toolUse.input.sections) || !toolUse.input.sections.length) {
      throw new Error('The AI came back without any rooms — please try again.');
    }

    return res.status(200).json(toolUse.input);
  } catch (err) {
    console.error('Full proposal draft failed:', err);
    return res.status(502).json({ error: `Could not draft proposal. ${err.message}`, details: err.message });
  }
}

async function handleEdit(req, res) {
  const { proposal, instruction } = req.body || {};
  if (typeof instruction !== 'string' || !instruction.trim()) {
    return res.status(400).json({ error: 'instruction is required' });
  }
  if (!proposal || typeof proposal !== 'object') {
    return res.status(400).json({ error: 'proposal is required' });
  }

  // Only the fields the edit can touch -- client info, status, and deposit
  // tracking would just be noise in the prompt.
  const { message: _unused, ...editable } = applyEditPatch(proposal, {});
  // Cost budgets and pricing math stay out of the prompt (applyEditPatch puts them back).
  const indexedSections = editable.sections.map(({ budget: _budget, pricing: _pricing, ...s }, index) => ({ index, ...s }));

  const prompt = `You are editing an existing residential remodeling proposal for FB Construction. The contractor has \
described a change they want made. Record ONLY that change -- do not return rooms or fields the instruction doesn't \
affect. When you update a room, keep its untouched scope items (and their left/right column placement) exactly as \
they are in the input, and keep its untouched lineItems exactly as they are. A room with lineItems has its price \
computed from them (sum of qty x price), so to change that room's price, change or add lines rather than the price.

EXAMPLE SCOPE LIBRARY (real language from past proposals, for voice/style reference, in case the instruction asks for \
new scope language):
${buildSnippetContext()}

CURRENT PROPOSAL (JSON; each room's "index" is what sectionChanges refers to):
${JSON.stringify({ ...editable, sections: indexedSections }, null, 2)}

Contractor's requested change: "${instruction}"`;

  try {
    const anthropic = getAnthropicClient();
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 4096,
      tools: [EDIT_TOOL],
      tool_choice: { type: 'tool', name: 'apply_proposal_edit' },
      messages: [{ role: 'user', content: prompt }],
    });

    if (response.stop_reason === 'max_tokens') {
      throw new Error('This proposal is too large to edit in one pass — try a narrower instruction or a smaller proposal.');
    }

    const toolUse = response.content.find((block) => block.type === 'tool_use');
    if (!toolUse) throw new Error('Model did not return a structured edit');

    return res.status(200).json(applyEditPatch(proposal, toolUse.input));
  } catch (err) {
    console.error('Proposal edit failed:', err);
    return res.status(502).json({ error: 'Could not apply edit', details: err.message });
  }
}
