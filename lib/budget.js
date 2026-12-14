// Cost budgets: what the owner expects a job to cost them, entered in the
// editor and never shown to the client.
//   section.budget   = [{ label, amount }]  costs for that room only (inside the sections jsonb)
//   proposal.jobBudget = [{ label, amount }] whole-house trades (job_budget column)
// budget_total (column) = every line added up, so Past Proposals can show
// budget vs actual without loading the full sections.
const MAX_LINES = 100;
const MAX_LABEL = 120;

function cleanBudgetLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines
    .slice(0, MAX_LINES)
    .map((l) => ({
      label: String((l && l.label) || '').trim().slice(0, MAX_LABEL),
      amount: Math.round((Number(l && l.amount) || 0) * 100) / 100,
    }))
    .filter((l) => l.label || l.amount);
}

// Pricing math: how the owner worked out a room's selling price
// (14 doors x $450 each). section.pricing = [{ label, qty, unit, rate }].
// Never printed; doesn't count toward the cost budget.
const PRICING_UNITS = ['each', 'sq ft', 'lin ft', 'hours', 'lump sum'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function cleanPricingLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines
    .slice(0, MAX_LINES)
    .map((l) => ({
      label: String((l && l.label) || '').trim().slice(0, MAX_LABEL),
      qty: round2(l && l.qty),
      unit: String((l && l.unit) || 'each').trim().slice(0, 20) || 'each',
      rate: round2(l && l.rate),
    }))
    .filter((l) => l.label || l.qty || l.rate);
}

function sumLines(lines) {
  return (lines || []).reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
}

// Cleans the budgets in place on the request body and returns the total,
// or null when no amounts were entered (so a proposal with only blank
// placeholder lines still reads as "no budget" on Past Proposals).
// Placeholder lines (a trade name, no amount yet) are kept.
function applyBudgets(data) {
  let total = 0;
  (data.sections || []).forEach((s) => {
    const pricing = cleanPricingLines(s.pricing);
    if (pricing.length) s.pricing = pricing;
    else delete s.pricing;
    const lines = cleanBudgetLines(s.budget);
    if (lines.length) {
      s.budget = lines;
      total += sumLines(lines);
    } else {
      delete s.budget;
    }
  });
  data.jobBudget = cleanBudgetLines(data.jobBudget);
  total += sumLines(data.jobBudget);
  total = Math.round(total * 100) / 100;
  return total > 0 ? total : null;
}

// Offered when picking a trade (budget lines and logged costs). Keep in
// sync with STANDARD_TRADES in app.js and costs.js.
const STANDARD_TRADES = [
  'Demo', 'Framing', 'Insulation', 'Electrical', 'Plumbing', 'HVAC', 'Drywall', 'Patch & paint', 'Painting',
  'Flooring', 'Tile', 'Trim work', 'Cabinetry', 'Countertops', 'Doors', 'Windows', 'Stairs & railing',
  'Roofing', 'Siding', 'Concrete', 'Masonry', 'Appliances', 'Fixtures', 'Permits', 'Dumpster & cleanup',
];

const tradeKey = (s) => String(s || '').trim().toLowerCase();

// Budget per trade name across the whole job: whole-house lines first, then
// room lines. The same name in several places adds up ("Electrical" in the
// kitchen + "Electrical" whole house = one Electrical budget), which is what
// a logged cost's trade is compared against.
function budgetByTrade(sections, jobBudget) {
  const byKey = new Map();
  const add = (l) => {
    const key = tradeKey(l.label);
    if (!key) return;
    const entry = byKey.get(key) || { trade: String(l.label).trim(), amount: 0 };
    entry.amount = Math.round((entry.amount + (Number(l.amount) || 0)) * 100) / 100;
    byKey.set(key, entry);
  };
  (jobBudget || []).forEach(add);
  (sections || []).forEach((s) => (s.budget || []).forEach(add));
  return [...byKey.values()];
}

// Trade names to pick from when logging a cost on this job: its budget
// trades, or the standard list when it has no budget.
function tradeNamesFor(sections, jobBudget) {
  const names = budgetByTrade(sections, jobBudget).map((b) => b.trade);
  return names.length ? names : STANDARD_TRADES.slice();
}

module.exports = { cleanPricingLines, PRICING_UNITS, cleanBudgetLines, applyBudgets, budgetByTrade, tradeNamesFor, tradeKey, STANDARD_TRADES };
