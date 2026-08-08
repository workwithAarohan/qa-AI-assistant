/**
 * Canonical Playwright step executor.
 *
 * The failure callback receives the live page before its context closes so the
 * healing service can inspect the exact failure state.
 */

import { canonicalUiAction } from '../shared/ui-actions.js';
import { resolveApplicationUrl } from '../shared/app-url.js';

async function smartClick(page, step) {
  try {
    await page.click(step.selector, { timeout: 3000 });
    return 'primary';
  } catch {
    if (step.label || step.value) {
      try {
        await page.getByText(step.label || step.value, { exact: false }).click({ timeout: 2000 });
        return 'text-fallback';
      } catch {}
    }
    try {
      await page.locator(`role=button[name="${step.selector}"]`).click({ timeout: 2000 });
      return 'role-fallback';
    } catch {}
    throw new Error(`Selector not found or not clickable: ${step.selector}`);
  }
}

function selectedOptionTarget(selector) {
  const match = String(selector || '').trim().match(/^(.*?)(?:\s*>\s*|\s+)option\b(.*)$/i);
  if (!match || !/(?:^|:|\[)(?:checked|selected)\b/i.test(match[2])) return null;
  const valueMatch = match[2].match(/\[\s*value\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*\]/i);
  return {
    selector: match[1].trim(),
    expectedValue: valueMatch?.[1] ?? valueMatch?.[2] ?? valueMatch?.[3] ?? null,
  };
}

async function assertSelectedValue(page, step) {
  const legacyTarget = selectedOptionTarget(step.selector);
  const selector = legacyTarget?.selector || step.selector;
  const element = await page.waitForSelector(selector, { state: 'visible' });
  const isSelect = await element.evaluate(node => node.tagName === 'SELECT');
  if (!isSelect) return false;

  const expected = String(step.value ?? legacyTarget?.expectedValue ?? '').trim();
  if (!expected) {
    if (legacyTarget) throw new Error(`Selected option assertion for "${selector}" requires an expected value`);
    return false;
  }

  const select = page.locator(selector);
  const actualValue = await select.inputValue();
  const actualLabel = String(await select.locator('option:checked').textContent() || '').trim();
  if (actualValue !== expected && actualLabel !== expected) {
    throw new Error(`Selected value validation failed. Expected "${expected}" but found value "${actualValue}" (${actualLabel || 'no label'})`);
  }
  return true;
}

export async function runSteps(steps, {
  browser,
  baseUrl,
  onStep,
  onLog,
  onFail,
  screenshotPath = null,
  tracePath = null,
}) {
  let internalBrowser = browser;
  let ownsBrowser = false;

  if (!internalBrowser) {
    const { chromium } = await import('playwright');
    internalBrowser = await chromium.launch({ headless: false });
    ownsBrowser = true;
  }

  const context = await internalBrowser.newContext({
    viewport: { width: 1280, height: 720 },
    userAgent: 'QA-Agent-Bot/1.0',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  if (tracePath) await context.tracing.start({ screenshots: true, snapshots: true, sources: true });

  const results = [];
  let status = 'success';
  let error = null;
  let screenshotCaptured = false;

  try {
    for (let i = 0; i < steps.length; i++) {
      let step = steps[i];
      if (onStep) onStep(i, step, 'running');
      if (onLog)  onLog(`Step ${i + 1}: ${step.action} ${step.selector || step.value || ''}`, 'info');

      try {
        const normalizedAction = canonicalUiAction(step.action);
        if (!normalizedAction) throw new Error(`Unknown action: ${step.action}`);
        step = { ...step, action: normalizedAction };
        switch (step.action.toLowerCase()) {
          case 'navigate':
          {
            const url = resolveApplicationUrl(step.value, baseUrl);
            await page.goto(url, { waitUntil: 'networkidle' });
            break;
          }
          case 'click': {
            const clickType = await smartClick(page, step);
            if (clickType !== 'primary' && onLog) onLog(`Used ${clickType} for: ${step.selector}`, 'warn');
            break;
          }
          case 'type':
          case 'fill':
            await page.waitForSelector(step.selector, { state: 'visible' });
            await page.fill(step.selector, step.value);
            break;
          case 'select':
            await page.waitForSelector(step.selector, { state: 'visible' });
            await page.selectOption(step.selector, step.value);
            break;
          case 'wait':
            if (!isNaN(step.value)) await page.waitForTimeout(parseInt(step.value));
            else await page.waitForSelector(step.value);
            break;
          case 'expecturl':
          {
            const expected = resolveApplicationUrl(step.value, baseUrl);
            await page.waitForURL(url => {
              const current = new URL(url.toString());
              const target = new URL(expected);
              return current.origin === target.origin && current.pathname === target.pathname && current.search === target.search;
            }, { timeout: 7000 });
            break;
          }
          case 'expect':
            if (!await assertSelectedValue(page, step)) {
              if (step.value) await page.waitForSelector(`${step.selector}:has-text("${step.value}")`, { state: 'visible' });
              else await page.waitForSelector(step.selector, { state: 'visible' });
            }
            break;
          case 'waitfornavigation':
            await page.waitForLoadState('networkidle', { timeout: 10000 });
            break;
          case 'asserttext': {
            await page.waitForTimeout(500); // allow time for text to update
            if (!await assertSelectedValue(page, step)) {
              const content = await page.textContent(step.selector);
              if (!content.includes(step.value)) {
                throw new Error(`Text validation failed. Expected "${step.value}" but found "${content}"`);
              }
            }
            break;
          }
          default:
            throw new Error(`Unknown action: ${step.action}`);
        }

        results.push({ index: i, step, status: 'success' });
        if (onStep) onStep(i, step, 'success');

      } catch (stepError) {
        status = 'failed';
        error  = stepError.message;
        const detail = `Step ${i} (${step.action}) failed: ${stepError.message}`;

        results.push({ index: i, step, status: 'failed', error: detail });
        if (onStep) onStep(i, step, 'failed');
        if (onLog)  onLog(detail, 'error');

        // ── KEY: call onFail with live page BEFORE closing context ────────────
        if (onFail) {
          try { await onFail(page); } catch (e) { /* non-fatal */ }
        }
        if (screenshotPath) {
          try {
            await page.screenshot({ path: screenshotPath, fullPage: true });
            screenshotCaptured = true;
          } catch {}
        }

        break;
      }
    }
  } finally {
    if (screenshotPath && !screenshotCaptured) {
      try {
        await page.screenshot({ path: screenshotPath, fullPage: true });
        screenshotCaptured = true;
      } catch {}
    }
    await page.waitForTimeout(800);
    if (tracePath) {
      try { await context.tracing.stop({ path: tracePath }); } catch {}
    }
    await context.close();
    if (ownsBrowser) await internalBrowser.close();
  }

  return {
    status,
    results,
    error,
    evidence: {
      screenshotPath: screenshotCaptured ? screenshotPath : null,
      tracePath,
    },
  };
}
