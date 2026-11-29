/**
 * failure-classifier.js
 *
 * Classifies WHY a test failed before deciding whether to heal.
 * AUTOMATION failures are healable. FUNCTIONAL/ASSERTION are real bugs.
 */

// Patterns = automation problem (selector changed, timing) → HEALABLE
const AUTOMATION_PATTERNS = [
  // Playwright locator errors
  /locator.*not found/i,
  /no element.*matching/i,
  /element.*not visible/i,
  /waiting for.*selector/i,
  /waiting for.*locator/i,
  /timeout.*(?:locator|selector|element)/i,
  /(?:locator|selector|element).*timeout/i,
  /element.*not attached/i,
  /element.*detached/i,
  /selector.*did not match/i,
  /failed to find/i,
  /strict mode violation/i,
  /element.*intercept.*pointer/i,
  // The exact phrase from screenshot 2:
  /selector not found or not clickable/i,
  /not found or not clickable/i,
  /is not clickable/i,
  /is not attached to the dom/i,
  /element handle.*disposed/i,
  /node is detached/i,
  /cannot find/i,
  /unable to find/i,
  /no node found/i,
];

const ENVIRONMENT_PATTERNS = [
  /target (?:page|browser|context).*closed/i,
  /(?:page|browser|context).*(?:closed|crashed|disconnected)/i,
  /browser.*(?:launch|start).*(?:timed?\s*out|timeout)/i,
  /(?:reset|seed|health check).*(?:failed|unavailable|timed?\s*out)/i,
];
const TIMEOUT_PATTERN = /timed?\s*out|timeout.*exceeded/i;

// Patterns = real bug (element found but wrong state/value/url) → NOT healable
const FUNCTIONAL_PATTERNS = [
  /expected.*to (be|contain|have|equal)/i,
  /text validation failed/i,
  /expected.*but (found|got|received)/i,
  /assertion.*failed/i,
  /value mismatch/i,
  /wrong.*text/i,
  /incorrect.*value/i,
];

const NAVIGATION_PATTERNS = [
  /url.*does not match/i,
  /expected url/i,
  /navigation.*unexpected/i,
  /waiting for url.*to include/i,
];

export const FAILURE_TYPE = {
  AUTOMATION:  'AUTOMATION',
  FUNCTIONAL:  'FUNCTIONAL',
  ASSERTION:   'ASSERTION',
  NAVIGATION:  'NAVIGATION',
  NETWORK:     'NETWORK',
  ENVIRONMENT: 'ENVIRONMENT',
  UNKNOWN:     'UNKNOWN',
};

export const HEAL_DECISION = {
  HEAL:       'HEAL',
  BUG_REPORT: 'BUG_REPORT',
  RETRY:      'RETRY',
  ASK:        'ASK',
};

function expectedAssertionText(errorMessage) {
  return String(errorMessage || '').match(/Expected\s+["']([^"']+)["']/i)?.[1] || null;
}

export function classifyFailure(step, errorMessage, results = [], context = {}) {
  const err    = errorMessage || '';
  const action = (step?.action || '').toLowerCase();
  const automationEvidence = AUTOMATION_PATTERNS.some(pattern => pattern.test(err));

  // Network errors
  if (/net::err|ERR_CONNECTION|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ERR_TIMED_OUT/i.test(err)) {
    return { type: FAILURE_TYPE.NETWORK, decision: HEAL_DECISION.RETRY, confidence: 'high', reason: 'Network or connection error — the app may not be running.' };
  }

  if (ENVIRONMENT_PATTERNS.some(pattern => pattern.test(err))) {
    return { type: FAILURE_TYPE.ENVIRONMENT, decision: HEAL_DECISION.ASK, confidence: 'high', reason: 'Browser or test-environment infrastructure prevented valid application verification.' };
  }

  // A grounded URL assertion can establish a product mismatch. A navigation
  // action with the same error text cannot distinguish test input from app behavior.
  if (['expecturl', 'verifyurl'].includes(action)) {
    return { type: FAILURE_TYPE.NAVIGATION, decision: HEAL_DECISION.BUG_REPORT, confidence: 'high', reason: 'Navigation went to the wrong URL — this is a functional bug, not a selector issue.' };
  }
  if (NAVIGATION_PATTERNS.some(pattern => pattern.test(err))) {
    return { type: FAILURE_TYPE.UNKNOWN, decision: HEAL_DECISION.ASK, confidence: 'low', reason: 'The URL differed, but the available evidence does not show whether the test navigated incorrectly or the application did.' };
  }
  if (TIMEOUT_PATTERN.test(err) && !automationEvidence) {
    return { type: FAILURE_TYPE.UNKNOWN, decision: HEAL_DECISION.ASK, confidence: 'low', reason: 'The operation timed out without enough locator, network, or browser evidence to determine the cause.' };
  }

  // expect/assert/verify steps
  if (['expect', 'assert', 'asserttext', 'verify'].includes(action)) {
    if (context.unverifiedPlan) {
      const expected = expectedAssertionText(err);
      if (expected && String(context.liveDom || '').includes(expected)) {
        return {
          type: FAILURE_TYPE.AUTOMATION,
          decision: HEAL_DECISION.HEAL,
          confidence: 'high',
          reason: 'The expected text exists elsewhere in the live page, so the generated assertion selector is incorrect.',
        };
      }
      return {
        type: FAILURE_TYPE.ASSERTION,
        decision: HEAL_DECISION.BUG_REPORT,
        confidence: 'high',
        reason: 'The expected outcome is absent from the live page, so changing the assertion would hide a possible application defect.',
      };
    }
    if (automationEvidence) {
      return { type: FAILURE_TYPE.AUTOMATION, decision: HEAL_DECISION.HEAL, confidence: 'high', reason: 'Expected element was not found in the DOM — likely a selector or timing issue.' };
    }
    return { type: FAILURE_TYPE.ASSERTION, decision: HEAL_DECISION.BUG_REPORT, confidence: 'high', reason: 'Assertion failed — the element exists but its content or state is wrong. This is a real application bug.' };
  }

  // click / type / fill — selector errors are automation problems
  if (['click', 'type', 'fill', 'press'].includes(action)) {
    if (automationEvidence) {
      return { type: FAILURE_TYPE.AUTOMATION, decision: HEAL_DECISION.HEAL, confidence: 'high', reason: 'Element not found or not interactable — the selector may have changed in the application.' };
    }
    if (FUNCTIONAL_PATTERNS.some(p => p.test(err))) {
      return { type: FAILURE_TYPE.FUNCTIONAL, decision: HEAL_DECISION.BUG_REPORT, confidence: 'medium', reason: 'Interaction failed due to unexpected element state — may be a real bug.' };
    }
  }

  // Generic fallback matching
  if (automationEvidence) {
    return { type: FAILURE_TYPE.AUTOMATION, decision: HEAL_DECISION.HEAL, confidence: 'medium', reason: 'Element not found or timing issue — auto-heal may resolve this.' };
  }
  if (FUNCTIONAL_PATTERNS.some(p => p.test(err))) {
    return { type: FAILURE_TYPE.FUNCTIONAL, decision: HEAL_DECISION.BUG_REPORT, confidence: 'medium', reason: 'Functional mismatch detected — this looks like a real application bug.' };
  }

  return { type: FAILURE_TYPE.UNKNOWN, decision: HEAL_DECISION.ASK, confidence: 'low', reason: 'Could not determine failure cause. Review manually.' };
}

export const DECISION_META = {
  [HEAL_DECISION.HEAL]:       { label: 'Automation issue — selector may have changed', colour: 'amber', canHeal: true },
  [HEAL_DECISION.BUG_REPORT]: { label: 'Application bug — healing will not fix this',  colour: 'red',   canHeal: false },
  [HEAL_DECISION.RETRY]:      { label: 'Network issue — retry recommended',             colour: 'sky',   canHeal: false },
  [HEAL_DECISION.ASK]:        { label: 'Unknown cause — manual review required',         colour: 'gray',  canHeal: false },
};
