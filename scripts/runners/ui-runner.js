/**
 * runners/ui-runner.js
 *
 * UI test runner — wraps executor.js (Playwright) into the unified Runner interface.
 * This is what the existing QA Assistant uses for all browser automation tests.
 *
 * Unified RunResult shape (all runners return this):
 * {
 *   runnerId:  'ui' | 'api' | 'data' | 'perf',
 *   status:    'pass' | 'fail' | 'skip',
 *   scenario:  { id, name, module, description },
 *   steps:     [{ index, action, target, status, error?, duration }],
 *   summary:   { total, passed, failed, duration },
 *   artifacts: { screenshots?: [], logs: [] },
 *   healMeta:  null | { from, to, diff },
 * }
 */

import { resolveApplicationUrl } from '../../shared/app-url.js';
import { canonicalUiAction } from '../../shared/ui-actions.js';

export const RUNNER_ID = 'ui';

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

export async function run(scenario, config = {}) {
  const { chromium } = await import('playwright');
  const { steps, baseUrl, headless = false, onStep, onLog } = config;
  if (!steps?.length) {
    return makeResult(scenario, 'skip', [], 0, ['No steps provided']);
  }

  const start    = Date.now();
  const results  = [];
  const logs     = [];
  const addLog   = (text, level = 'info') => { logs.push({ text, level, ts: Date.now() }); onLog?.(text, level); };

  const browser = await chromium.launch({ headless });
  const ctx     = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page    = await ctx.newPage();
  page.setDefaultTimeout(10000);

  let status = 'pass';
  let failPage = null;

  try {
    for (let i = 0; i < steps.length; i++) {
      const step    = steps[i];
      const stepStart = Date.now();
      onStep?.(i, step, 'running');
      addLog(`Step ${i+1}: ${step.action} ${step.selector || step.value || ''}`);

      try {
        await executeStep(page, step, baseUrl);
        const duration = Date.now() - stepStart;
        results.push({ index: i, action: step.action, target: step.selector || step.value || '', status: 'pass', duration });
        onStep?.(i, step, 'success');
      } catch (e) {
        const duration = Date.now() - stepStart;
        status = 'fail';
        addLog(`Step ${i+1} failed: ${e.message}`, 'error');
        results.push({ index: i, action: step.action, target: step.selector || step.value || '', status: 'fail', error: e.message, duration });
        onStep?.(i, step, 'failed');
        failPage = page; // keep reference for live DOM capture
        break;
      }
    }
  } finally {
    await ctx.close();
    await browser.close();
  }

  const duration = Date.now() - start;
  return makeResult(scenario, status, results, duration, logs, failPage);
}

async function executeStep(page, step, baseUrl) {
  const action = canonicalUiAction(step.action);
  if (!action) throw new Error(`Unknown action: ${step.action}`);
  switch (action.toLowerCase()) {
    case 'navigate':
    {
      const url = resolveApplicationUrl(step.value, baseUrl);
      await page.goto(url, { waitUntil: 'networkidle' });
      break;
    }
    case 'click':
      await page.click(step.selector, { timeout: 5000 });
      break;
    case 'type':
    case 'fill':
      await page.waitForSelector(step.selector, { state: 'visible' });
      await page.fill(step.selector, step.value);
      break;
    case 'select':
      await page.waitForSelector(step.selector, { state: 'visible' });
      await page.selectOption(step.selector, step.value);
      break;
    case 'expect':
    case 'assert':
      if (!await assertSelectedValue(page, step)) {
        if (step.value) await page.waitForSelector(`${step.selector}:has-text("${step.value}")`, { state: 'visible' });
        else await page.waitForSelector(step.selector, { state: 'visible' });
      }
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
    case 'asserttext':
    {
      if (!await assertSelectedValue(page, step)) {
        const content = await page.textContent(step.selector);
        if (!content?.includes(step.value)) throw new Error(`Expected "${step.value}" in "${content?.slice(0,60)}"`);
      }
      break;
    }
    case 'waitfornavigation':
      await page.waitForLoadState('networkidle', { timeout: 10000 });
      break;
    case 'wait':
      if (!isNaN(step.value)) await page.waitForTimeout(parseInt(step.value));
      else await page.waitForSelector(step.value);
      break;
    default:
      throw new Error(`Unknown action: ${step.action}`);
  }
}

function makeResult(scenario, status, steps, duration, logs = [], _failPage = null) {
  const passed = steps.filter(s => s.status === 'pass').length;
  const failed = steps.filter(s => s.status === 'fail').length;
  return {
    runnerId: RUNNER_ID,
    status,
    scenario,
    steps,
    summary: { total: steps.length, passed, failed, duration },
    artifacts: { logs },
    healMeta: null,
  };
}
