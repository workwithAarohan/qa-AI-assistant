function shouldShowRunNote(text, level='info') {
  const raw = String(text || '').toLowerCase();
  if (/^previewing|^user asked|assistant mode|session restored|checking conversation mode|understanding request/.test(raw)) return false;
  if (/decision:\s*(plan|execute|design|explore)/.test(raw)) return false;
  if (/planning workspace opened|adding .* to the current plan|removing .* from the current plan/.test(raw)) return false;
  return level === 'error' || level === 'warn' || level === 'success' || level === 'phase' ||
    /cache hit|no cached plan|generated|cached:|loading documentation|capturing live browser dom|asking llm|api validation|schema:|404 handling|summary:|post \/validate|consistency:|failure:|heal|execut|resolved \d+ runnable|saved|temporary scenario/.test(raw);
}

function shouldShowTechnicalDetail(text, level='info') {
  const raw = String(text || '').toLowerCase();
  return level === 'error' || /failure:|dom captured|sending live dom|api|payload|response|heal|selector|timeout|locator/.test(raw);
}

function naturalizeLog(text, level='info') {
  const raw = String(text || '').replace(/[─]/g, '').trim();
  const lower = raw.toLowerCase();
  if (level === 'phase') {
    if (/^plan:/i.test(raw)) return `I’m starting the planned test run for ${raw.replace(/^plan:\s*/i, '')}.`;
    if (/^layer:/i.test(raw)) {
      const m = raw.match(/^layer:\s*([A-Z_]+)\s*\(([^)]+)\)/i);
      return m ? `Moving into ${humanLayer(m[1])} using the ${m[2].toUpperCase()} runner.` : `Moving into the next part of the plan.`;
    }
    return raw.replace(/^\s+|\s+$/g, '') || 'Moving to the next test section.';
  }
  if (/cache hit/i.test(raw)) return 'I found a saved test plan, so I can start this scenario faster.';
  if (/^previewing/i.test(raw)) return raw;
  if (/^api validation:/i.test(raw)) return `I’m running API contract checks for ${raw.replace(/^api validation:\s*/i, '')}.`;
  if (/^get \/employees:/i.test(raw)) return raw.replace(/^GET/i, 'The employee list API');
  if (/^schema:/i.test(raw)) return raw.replace(/^Schema:/i, 'The response schema check is');
  if (/^404 handling:/i.test(raw)) return raw.replace(/^404 handling:/i, 'The missing-record error handling check is');
  if (/^summary:/i.test(raw)) return raw.replace(/^Summary:/i, 'The summary endpoint check is');
  if (/^post \/validate/i.test(raw)) return raw.replace(/^POST \/validate/i, 'The validation endpoint');
  if (/^consistency:/i.test(raw)) return raw.replace(/^Consistency:/i, 'The cross-endpoint consistency check is');
  if (/understanding request/i.test(raw)) return raw.replace(/^Understanding request:/i, 'I’m reading');
  if (/checking conversation mode/i.test(raw)) return 'I’m deciding whether to answer, plan, design, or prepare execution.';
  if (/decision:\s*plan/i.test(raw)) return 'I understood this as a planning request.';
  if (/decision:\s*execute/i.test(raw)) return 'I understood this as an execution request, so I’m resolving matching scenarios.';
  if (/decision:\s*design/i.test(raw)) return 'I understood this as a test design request.';
  if (/decision:\s*explore/i.test(raw)) return 'I understood this as an exploration question.';
  if (/generating visual plan/i.test(raw)) return 'I’m building the visual test plan now.';
  if (/resolved \d+ runnable scenario/i.test(raw)) return raw.replace(/^Resolved/i, 'I found');
  if (/session restored/i.test(raw)) return raw;
  if (/no cached plan/i.test(raw)) return 'I do not have a saved plan for this scenario yet, so I’m generating one now.';
  if (/loading documentation/i.test(raw)) return 'I’m reading the module documentation before generating steps.';
  if (/capturing live browser dom/i.test(raw)) return 'I’m checking the live page structure so the steps match the current UI.';
  if (/asking llm/i.test(raw)) return 'I’m drafting precise test steps from the docs and page state.';
  if (/generated & cached/i.test(raw)) return 'The test steps are ready and saved for future runs.';
  if (/cached:/i.test(raw)) return 'This successful plan has been saved for reuse.';
  if (/failure:/i.test(raw)) return raw.replace(/^Failure:/i, 'I classified the failure as');
  if (/dom captured/i.test(raw)) return 'I captured the page state at the failure point for diagnosis.';
  if (/sending live dom/i.test(raw)) return 'I’m sending the failure page context to the repair flow.';
  if (/heal succeeded/i.test(raw)) return 'The repaired selector worked and the test passed on retry.';
  if (/heal also failed/i.test(raw)) return 'The repair attempt also failed, so this needs a closer look.';
  if (/stopped by user/i.test(raw)) return 'I stopped the run as requested.';
  if (/selector .* not found|locator|strict mode|timeout/i.test(lower)) return 'I could not interact with the expected page element. The UI may have changed, or the page may not have loaded as expected.';
  if (level === 'error') return raw || 'Something failed during this test run.';
  if (level === 'warn') return raw || 'I found something that may need attention.';
  if (level === 'success') return raw || 'That check passed.';
  return raw;
}

function humanLayer(layer) {
  return ({
    API: 'API checks',
    DATA_VALIDATION: 'data validation',
    UI: 'UI testing',
    PERFORMANCE: 'performance testing',
  })[layer] || String(layer || 'testing').replace(/_/g, ' ').toLowerCase();
}

export { shouldShowRunNote, shouldShowTechnicalDetail, naturalizeLog, humanLayer };
