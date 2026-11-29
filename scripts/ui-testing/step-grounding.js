import crypto from 'crypto';
import { canonicalUiAction } from '../../shared/ui-actions.js';

export const STEP_GROUNDING_VERSION = 6;

function cleanCandidate(value) {
  return String(value || '').trim().replace(/^[`("' ]+|[`)",.; ]+$/g, '');
}

function sameOriginUrl(candidate, applicationUrl) {
  try {
    const target = new URL(cleanCandidate(candidate), applicationUrl);
    return target.origin === applicationUrl.origin ? target.href : null;
  } catch {
    return null;
  }
}

function expectedStateBySelector(expectedResults) {
  const states = new Map();
  for (const result of Array.isArray(expectedResults) ? expectedResults : []) {
    const text = String(result || '');
    const selectors = [...text.matchAll(/#[a-z][a-z0-9_-]*/gi)].map(match => match[0]);
    if (!selectors.length) continue;
    const quotedValues = [...text.matchAll(/`([^`]+)`|'([^']+)'|"([^"]+)"/g)]
      .map(match => match[1] || match[2] || match[3])
      .filter(value => value && !value.startsWith('#') && !value.startsWith('/'));
    for (const selector of selectors) {
      states.set(selector, {
        text,
        value: quotedValues.at(-1) || null,
        empty: /\b(?:is|be|becomes?|cleared?|resets?)\s+empty\b|\bis cleared\b/i.test(text),
        selected: /\b(?:defaults?|resets?|selected)\b/i.test(text),
      });
    }
  }
  return states;
}

export function buildReadOnlyGroundedPlan({
  scenario,
  targetUrl,
  browserContext = '',
} = {}) {
  const description = `${scenario?.name || ''} ${scenario?.objective || scenario?.description || ''}`;
  if (/\b(?:submit(?:ting)?|send(?:ing)?|click(?:ing)?|enter(?:ing)?|typ(?:e|ing)|fill(?:ing)?|add(?:ing)?|creat(?:e|ing)|updat(?:e|ing)|remov(?:e|ing)|delet(?:e|ing)|filter(?:ing)?|sort(?:ing)?|export(?:ing)?|chang(?:e|ing)|replac(?:e|ing)|prevent)\b/i.test(description)) {
    return null;
  }
  const expectedResults = Array.isArray(scenario?.expectedResults) ? scenario.expectedResults : [];
  const states = expectedStateBySelector(expectedResults);
  if (!states.size) return null;
  let targetPath;
  try {
    const parsed = new URL(targetUrl);
    targetPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
  const steps = [{ action: 'navigate', value: targetPath }];
  if (expectedResults.some(result => /\b(?:browser\s+)?url\b/i.test(result))) {
    steps.push({ action: 'expectUrl', value: targetPath });
  }
  for (const [selector, state] of states) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (state.empty && new RegExp(`\\binput\\s+${escaped}\\b[^\\n]*placeholder=`, 'i').test(browserContext)) {
      steps.push({ action: 'expect', selector: `${selector}:placeholder-shown` });
    } else if (state.selected && state.value && new RegExp(`\\bselect\\s+${escaped}\\b`, 'i').test(browserContext)) {
      steps.push({ action: 'assertText', selector, value: state.value });
    } else if (state.value) {
      steps.push({ action: 'assertText', selector, value: state.value });
    } else if (/\b(?:visible|displayed|appears?|present)\b/i.test(state.text)) {
      steps.push({ action: 'expect', selector });
    }
  }
  if (steps.length === 1) return null;
  return {
    id: scenario.id,
    module: scenario.module,
    scenario: scenario.id,
    steps,
  };
}

export function normalizeGroundedPlanState(plan, {
  targetUrl,
  expectedResults = [],
  browserContext = '',
} = {}) {
  const states = expectedStateBySelector(expectedResults);
  const expectedSelectors = new Set(states.keys());
  const browserSelectors = extractBrowserSelectors(browserContext);
  const expectedText = (Array.isArray(expectedResults) ? expectedResults : []).join('\n').toLowerCase();
  let targetPath = null;
  try {
    const parsed = new URL(targetUrl);
    targetPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {}
  const steps = (plan?.steps || []).map(step => {
      const action = canonicalUiAction(step.action);
      let selector = String(step.selector || '').trim();
      if (['expect', 'assertText'].includes(action) && selector.startsWith('#')
        && !browserSelectors.has(selector) && !expectedSelectors.has(selector)) {
        const suffix = selector.split('-').at(-1);
        const matches = [...expectedSelectors].filter(candidate =>
          candidate.split('-').at(-1) === suffix && browserSelectors.has(candidate));
        if (matches.length === 1) selector = matches[0];
      }
      if (action === 'assertText' && expectedText
        && String(step.value || '').trim()
        && !expectedText.includes(String(step.value).trim().toLowerCase())) {
        return null;
      }
      if (action === 'assertText' && expectedSelectors.size && !expectedSelectors.has(selector)) {
        const stableContainer = [...expectedSelectors].find(expected =>
          selector.startsWith(`${expected} `) || selector.startsWith(`${expected}>`)
        );
        if (stableContainer) selector = stableContainer;
        else return null;
      }
      const state = states.get(selector);
      if (action === 'expectUrl' && targetPath && !/^(?:https?:\/\/|\/)/i.test(String(step.value || ''))) {
        return { ...step, action, value: targetPath };
      }
      if (action === 'assertText' && state?.selected && state.value
        && new RegExp(`\\bselect\\s+${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(browserContext)) {
        return { ...step, action, selector, value: state.value };
      }
      if (action === 'assertText' && !String(step.value || '').trim()) {
        if (state?.value) return { ...step, action, selector, value: state.value };
        if (state?.empty && new RegExp(`\\binput\\s+${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[^\\n]*placeholder=`, 'i').test(browserContext)) {
          const normalized = { ...step, action: 'expect', selector: `${selector}:placeholder-shown` };
          delete normalized.value;
          return normalized;
        }
        if (state && /\b(?:visible|displayed|appears?|present)\b/i.test(state.text)
          && browserSelectors.has(selector)) {
          const normalized = { ...step, action: 'expect', selector };
          delete normalized.value;
          return normalized;
        }
      }
      return selector !== step.selector ? { ...step, selector } : step;
    }).filter(Boolean);
  return {
    ...plan,
    steps,
  };
}

export function resolveScenarioUrl(docContent, fallbackUrl) {
  let applicationUrl;
  try {
    applicationUrl = new URL(fallbackUrl);
  } catch {
    return fallbackUrl;
  }

  const source = String(docContent || '');
  const candidates = [
    source.match(/##\s*URL\s*\n\s*`?([^\s`]+)/i)?.[1],
    source.match(/(?:test environment page|application page|target page|browser url)\s*:\s*`?([^\s`]+)/i)?.[1],
    ...[...source.matchAll(/https?:\/\/[^\s`|)]+/gi)].map(match => match[0]),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const resolved = sameOriginUrl(candidate, applicationUrl);
    if (resolved) return resolved;
  }
  return applicationUrl.href;
}

export function extractDocumentedSelectors(docContent) {
  const selectors = new Set();
  for (const match of String(docContent || '').matchAll(/`([^`\n]+)`/g)) {
    const candidate = match[1].trim();
    if (/^(?:#|\.|\[[^\]]+\]|[a-z][a-z0-9-]*(?:[#.\[]))[^\s]*$/i.test(candidate)) {
      selectors.add(candidate);
    }
  }
  return selectors;
}

export function extractBrowserSelectors(browserContext) {
  const selectors = new Set();
  for (const match of String(browserContext || '').matchAll(/#[a-z][a-z0-9_-]*/gi)) {
    selectors.add(match[0]);
  }
  return selectors;
}

function selectorIsGrounded(selector, docContent, browserContext, allowedSelectors) {
  if (allowedSelectors.has(selector)) return true;
  const anchoredSelector = selector.match(/^(#[a-z][a-z0-9_-]*)(?::placeholder-shown|\s+option:checked)$/i)?.[1];
  if (anchoredSelector && allowedSelectors.has(anchoredSelector)) return true;
  if (String(browserContext || '').includes(selector)) return true;

  const textMatch = selector.match(/^text=(.+)$/i);
  if (textMatch) {
    const text = cleanCandidate(textMatch[1]);
    return text.length >= 2
      && (String(browserContext || '').includes(text) || String(docContent || '').includes(text));
  }

  const roleName = selector.match(/^role=[^\[]+\[name=["']?(.+?)["']?\]$/i)?.[1];
  if (roleName) {
    return String(browserContext || '').toLowerCase().includes(roleName.toLowerCase());
  }
  return false;
}

export function validatePlanGrounding(plan, {
  applicationBaseUrl,
  targetUrl,
  docContent = '',
  browserContext = '',
  expectedResults = [],
} = {}) {
  const documented = extractDocumentedSelectors(docContent);
  const browser = extractBrowserSelectors(browserContext);
  const allowedSelectors = new Set([...documented, ...browser]);
  const expectedText = (Array.isArray(expectedResults) ? expectedResults : []).join('\n');
  const expectedSelectors = extractBrowserSelectors(expectedText);
  const selectorActions = new Set(['type', 'fill', 'click', 'expect', 'select', 'assertText']);
  const assertionActions = new Set(['expect', 'assertText', 'expectUrl']);
  let expectedOutcomeAssertions = 0;
  let assertionCount = 0;
  const assertedExpectedSelectors = new Set();

  for (const [index, step] of (plan?.steps || []).entries()) {
    const action = canonicalUiAction(step.action);
    if (assertionActions.has(action)) assertionCount += 1;
    if (selectorActions.has(action)
      && !selectorIsGrounded(String(step.selector || '').trim(), docContent, browserContext, allowedSelectors)) {
      const documentedList = [...documented].sort().join(', ');
      throw new Error(`Step ${index + 1} selector "${step.selector}" is not present in the target page or supplied requirements.${documentedList ? ` Use an exact documented selector: ${documentedList}.` : ''}`);
    }
    const expectedSelector = String(step.selector || '').trim()
      .replace(/:placeholder-shown$/i, '')
      .replace(/\s+option:checked$/i, '');
    if (action === 'assertText' && expectedSelectors.size && !expectedSelectors.has(expectedSelector)) {
      throw new Error(`Step ${index + 1} asserts "${step.selector}", but that selector is not part of this scenario's expected results. Use one of: ${[...expectedSelectors].sort().join(', ')}.`);
    }
    if (new Set(['assertText', 'expect']).has(action) && expectedSelectors.has(expectedSelector)) {
      expectedOutcomeAssertions += 1;
      assertedExpectedSelectors.add(expectedSelector);
    }
    if (action === 'assertText' && expectedText
      && !expectedText.toLowerCase().includes(String(step.value || '').trim().toLowerCase())) {
      throw new Error(`Step ${index + 1} asserts text "${step.value}" that is not stated in this scenario's expected results.`);
    }
    if (action === 'wait' && !Number.isFinite(Number(step.value))
      && !selectorIsGrounded(String(step.value || '').trim(), docContent, browserContext, allowedSelectors)) {
      throw new Error(`Step ${index + 1} wait selector "${step.value}" is not grounded in the target page.`);
    }
    if (action === 'navigate' || action === 'expectUrl') {
      let application;
      try {
        application = new URL(applicationBaseUrl || targetUrl);
      } catch {
        throw new Error('The active application URL is invalid.');
      }
      if (!sameOriginUrl(step.value, application)) {
        throw new Error(`Step ${index + 1} navigation leaves the active application origin.`);
      }
    }
  }
  // Explicit text belongs to its own outcome, not any other requirement.
  // A visibility check (or a short shared substring) cannot verify that text.
  for (const result of Array.isArray(expectedResults) ? expectedResults : []) {
    const selectors = [...extractBrowserSelectors(String(result))];
    if (selectors.length !== 1) continue; // Do not infer ambiguous text ownership.
    const selector = selectors[0];
    const values = [...String(result).matchAll(/`([^`]+)`|'([^']+)'|"([^"]+)"/g)]
      .map(match => match[1] || match[2] || match[3])
      .filter(value => value.trim() && !value.startsWith('#') && !value.startsWith('/'));
    for (const value of values) {
      const verified = (plan?.steps || []).some(step =>
        ['expect', 'assertText'].includes(canonicalUiAction(step.action))
        && String(step.selector || '').trim().replace(/\s+option:checked$/i, '') === selector
        && String(step.value ?? '').includes(value));
      if (!verified) {
        throw new Error(`The generated plan does not verify the documented text "${value}" for ${selector}. A visibility check or partial text is insufficient.`);
      }
    }
  }
  if (expectedSelectors.size && expectedOutcomeAssertions === 0) {
    throw new Error(`The generated plan does not assert any documented scenario outcome. Assert at least one of: ${[...expectedSelectors].sort().join(', ')}.`);
  }
  const missingExpectedSelectors = [...expectedSelectors].filter(selector => !assertedExpectedSelectors.has(selector));
  if (missingExpectedSelectors.length) {
    throw new Error(`The generated plan does not verify every documented outcome selector. Missing: ${missingExpectedSelectors.sort().join(', ')}.`);
  }
  if ((Array.isArray(expectedResults) ? expectedResults : []).length && assertionCount === 0) {
    throw new Error('The generated plan performs actions but does not assert an observable expected result.');
  }
  return true;
}

export function preparationContextHash({
  definitionHash = '',
  targetUrl = '',
  docContent = '',
} = {}) {
  return crypto.createHash('sha256').update(JSON.stringify({
    groundingVersion: STEP_GROUNDING_VERSION,
    definitionHash,
    targetUrl,
    selectors: [...extractDocumentedSelectors(docContent)].sort(),
  })).digest('hex');
}
