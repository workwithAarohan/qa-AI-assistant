function reportSummaryText(data) {
  const s = data.summary || {};
  const failed = s.failed ?? 0;
  const healed = s.healed ?? 0;
  const names = (data.scenarios || []).map(r => `**${r.scenario?.name || 'Scenario'}**`).join(', ') || 'the selected scenario';
  if (failed > 0) return `The run exercised ${names}, but it stopped on behavior that still needs review. Ask me why it failed or open the report for the failing step.`;
  if (healed > 0) return `The run exercised ${names}. It found an automation mismatch, repaired the step using the live page, retried, and then passed. Ask what auto-heal changed for the exact repair.`;
  return `The run exercised ${names}. It prepared the steps, completed the browser flow, and confirmed the expected result without needing repair.`;
}

function isResultPassed(status) { return status === 'success' || status === 'pass'; }

function isResultFailed(status) { return status === 'failed' || status === 'fail'; }

function isResultSkipped(status) { return status === 'skipped' || status === 'skip'; }

export { reportSummaryText, isResultPassed, isResultFailed, isResultSkipped };
