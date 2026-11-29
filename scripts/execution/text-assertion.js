/** Assert rendered text without interpreting expected content as selector syntax. */
export async function assertRenderedText(page, step, { timeout = 5000 } = {}) {
  const expected = String(step.value ?? '');
  if (!expected.trim()) throw new Error('Text assertion requires a non-empty expected value.');
  const locator = page.locator(step.selector);
  const deadline = Date.now() + timeout;
  let actual = '';
  let readError = null;
  // Outcomes may update after an action. Retry the assertion, not the action.
  do {
    try {
      await locator.waitFor({ state: 'visible', timeout: Math.max(1, deadline - Date.now()) });
      actual = await locator.innerText({ timeout: Math.max(1, deadline - Date.now()) });
      readError = null;
      if (actual.includes(expected)) return;
    } catch (error) {
      readError = error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
  } while (Date.now() < deadline);
  throw new Error(`Text validation failed for ${step.selector}. Expected ${JSON.stringify(expected)} but found ${JSON.stringify(actual)}.${readError ? ` ${readError.message}` : ''}`);
}
