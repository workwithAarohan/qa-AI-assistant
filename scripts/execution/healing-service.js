export async function captureLiveDom(page) {
  try {
    const snap = await page.evaluate(() => {
      const selectors = 'button,input,select,textarea,[type="submit"],[role="button"],[id],[data-testid],[aria-label],h1,h2,h3,a[href]:not([href^="#"])';
      const seen = new Set();
      const elements = [];
      document.querySelectorAll(selectors).forEach(element => {
        const rect = element.getBoundingClientRect();
        if (!rect.width && !rect.height) return;
        const key = (element.id ? `#${element.id}` : '') + element.tagName;
        if (seen.has(key)) return;
        seen.add(key);
        const item = {
          tag: element.tagName.toLowerCase(),
          id: element.id || null,
          type: element.getAttribute('type') || null,
          ariaLabel: element.getAttribute('aria-label') || null,
          dataTestid: element.getAttribute('data-testid') || null,
          text: element.innerText?.trim().slice(0, 60) || null,
        };
        Object.keys(item).forEach(name => item[name] === null && delete item[name]);
        elements.push(item);
      });
      return { url: location.href, title: document.title, elements: elements.slice(0, 80) };
    });
    const lines = [`URL: ${snap.url}`, `Title: ${snap.title}`, 'Elements:'];
    snap.elements.forEach(element => {
      const parts = [element.tag];
      if (element.id) parts.push(`#${element.id}`);
      if (element.type) parts.push(`[type=${element.type}]`);
      if (element.dataTestid) parts.push(`[data-testid="${element.dataTestid}"]`);
      if (element.ariaLabel) parts.push(`[aria-label="${element.ariaLabel}"]`);
      if (element.text) parts.push(`"${element.text}"`);
      lines.push(`  ${parts.join(' ')}`);
    });
    return lines.join('\n');
  } catch (error) {
    return `Capture failed: ${error.message}`;
  }
}

export function buildHealContext(plan, result, failedStepResult, liveDom) {
  const failedIndex = failedStepResult ? (result.results || []).indexOf(failedStepResult) : -1;
  const passed = (result.results || [])
    .filter(row => row.status === 'success')
    .map((row, _, rows) => `  ✓ ${rows.indexOf(row) + 1}. ${row.step?.action} ${row.step?.selector || row.step?.value || ''}`);
  return [
    '## Live DOM at failure — use to find correct selectors', liveDom || '(none)', '',
    `## ONLY step ${failedIndex + 1} failed — fix it surgically`,
    `Step ${failedIndex + 1}: ${failedStepResult?.step?.action} ${failedStepResult?.step?.selector || failedStepResult?.step?.value || ''}`,
    `Error: ${failedStepResult?.error || result.error}`, '',
    '## Steps that PASSED — do NOT touch', ...passed, '',
    '## Full original plan (reference only)', (plan.steps || []).map((step, index) => `  ${index + 1}. ${step.action} ${step.selector || step.value || ''}`).join('\n'), '',
    `## RULE: Return the complete plan JSON. Fix ONLY step ${failedIndex + 1}. All other steps must be character-for-character identical.`,
  ].join('\n');
}

export function splicePlan(originalPlan, healedPlan, failedIndex) {
  const original = originalPlan.steps || [];
  const healed = healedPlan.steps || [];
  return { ...originalPlan, steps: original.map((step, index) => (index === failedIndex && healed[index]) ? healed[index] : step) };
}

export function computeDiff(original, healed) {
  const changes = [], max = Math.max(original.length, healed.length);
  for (let index = 0; index < max; index++) {
    const before = original[index], after = healed[index];
    if (!before && after) { changes.push({ type: 'added', index, step: after }); continue; }
    if (before && !after) { changes.push({ type: 'removed', index, step: before }); continue; }
    const beforeKey = `${before.action}:${before.selector || ''}:${before.value || ''}`;
    const afterKey = `${after.action}:${after.selector || ''}:${after.value || ''}`;
    if (beforeKey !== afterKey) changes.push({ type: 'changed', index, original: before, healed: after });
  }
  return { changes, originalLength: original.length, healedLength: healed.length };
}
