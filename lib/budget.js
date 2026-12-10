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

module.exports = { cleanBudgetLines, applyBudgets };
