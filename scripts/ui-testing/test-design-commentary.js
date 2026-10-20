export const TEST_DESIGN_COMMENTARY_SCHEMA_VERSION = 1;

const SEMANTIC_PHASES = Object.freeze({
  repairing_preflight: 'recovery_started',
  retrying_preflight_case: 'recovery_started',
  recovery_completed: 'recovery_result',
  preflight_needs_review: 'escalation',
  preflight_blocked: 'escalation',
  awaiting_repair_review: 'waiting_for_user',
  blocked: 'escalation',
});

const LLM_MOMENTS = new Set([
  'important_observation',
  'meaningful_decision',
  'recovery_result',
  'escalation',
  'waiting_for_user',
]);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function text(value) {
  return String(value || '').trim();
}

function latestIssue(intake, event) {
  const issues = (intake?.preflight?.caseIssues || []).filter(issue => issue.status !== 'resolved');
  const caseId = event?.caseId || intake?.preflight?.currentCaseId || intake?.preflight?.blockedIssue?.caseId;
  return issues.find(issue => String(issue.caseId) === String(caseId))
    || intake?.preflight?.blockedIssue
    || issues[0]
    || null;
}

function latestAttempt(intake, issue) {
  const attempts = intake?.recoveryAttempts || [];
  return attempts.findLast(attempt => !issue?.caseId || String(attempt.caseId) === String(issue.caseId)) || null;
}

function addFact(facts, id, value) {
  const normalized = text(value);
  if (!normalized) return;
  facts.push({ id, text: normalized });
}

export function buildTestDesignCommentaryPacket({ intake = null, event = null } = {}) {
  const semanticMoment = event?.semanticMoment || SEMANTIC_PHASES[event?.phase] || null;
  if (!semanticMoment || !intake?.id) return null;
  const issue = latestIssue(intake, event);
  const attempt = latestAttempt(intake, issue);
  const policy = event?.recoveryPolicy || issue?.recoveryPolicy || null;
  const evaluation = event?.recoveryEvaluation || issue?.recoveryEvaluation || null;
  const facts = [];
  addFact(facts, 'activity', event?.label || event?.message || event?.phase);
  addFact(facts, 'case', event?.caseTitle || issue?.caseTitle || issue?.caseId);
  addFact(facts, 'failure', event?.error || issue?.error || attempt?.observation?.error);
  addFact(facts, 'failed_step', JSON.stringify(event?.failedStep || issue?.failedStep || attempt?.observation?.failedStep || null));
  addFact(facts, 'classification', event?.classification?.type || issue?.classification?.type || attempt?.classification?.type || issue?.type);
  addFact(facts, 'classification_decision', event?.classification?.decision || issue?.classification?.decision || attempt?.classification?.decision);
  addFact(facts, 'policy_decision', event?.recoveryDecision || policy?.outcome || attempt?.decision);
  addFact(facts, 'policy_reason', event?.recoveryReason || policy?.reason);
  addFact(facts, 'mechanism', event?.recoveryMechanism || attempt?.mechanism);
  addFact(facts, 'recovery_result', event?.recoveryResult || evaluation?.status || attempt?.result?.status);
  addFact(facts, 'attempt_count', event?.attemptCount ?? issue?.attempts);
  addFact(facts, 'recovery_budget', policy?.budget
    ? `${policy.budget.usedAttempts} of ${policy.budget.maxAttempts} attempts used`
    : null);
  return {
    schemaVersion: TEST_DESIGN_COMMENTARY_SCHEMA_VERSION,
    intakeId: intake.id,
    semanticMoment,
    activity: text(event?.phase || 'test_design'),
    caseId: issue?.caseId || event?.caseId || null,
    facts: facts.slice(0, 12),
    sourceEvent: {
      phase: event?.phase || null,
      at: event?.at || null,
    },
  };
}

function fact(packet, id) {
  return packet?.facts?.find(item => item.id === id)?.text || '';
}

export function deterministicTestDesignCommentary(packet) {
  if (!packet) return null;
  const caseName = fact(packet, 'case') || 'The current case';
  const failure = fact(packet, 'failure');
  const decision = fact(packet, 'policy_decision');
  const reason = fact(packet, 'policy_reason');
  const mechanism = fact(packet, 'mechanism').replace(/_/g, ' ');
  const result = fact(packet, 'recovery_result').replace(/_/g, ' ').toLowerCase();
  if (packet.semanticMoment === 'recovery_started') {
    return `${caseName} produced an automation issue${failure ? `: ${failure}` : ''}. ${mechanism || 'The permitted recovery'} is now checking a bounded correction.`;
  }
  if (packet.semanticMoment === 'recovery_result') {
    if (/recover|pass|success/.test(result)) return `${caseName} passed after the permitted recovery was validated.`;
    return `${caseName} still needs review after recovery${reason ? ` because ${reason.replace(/_/g, ' ')}` : ''}.`;
  }
  if (packet.semanticMoment === 'waiting_for_user') {
    return `${caseName} is waiting for QA approval before the validated recovery can continue.`;
  }
  if (packet.semanticMoment === 'escalation') {
    if (decision === 'STOP_REDUNDANT') return `${caseName} produced the same failure after the same correction, so another redundant attempt was stopped.`;
    if (decision === 'STOP_EXHAUSTED') return `${caseName} exhausted the permitted recovery budget and now needs QA review.`;
    if (decision === 'ESCALATE') return `${caseName} cannot be changed safely by automation and now needs QA review.`;
    return `${caseName} needs QA review${failure ? `: ${failure}` : ''}.`;
  }
  return fact(packet, 'activity') || 'The Test Design state changed.';
}

function responseText(result) {
  if (typeof result === 'string') return result;
  if (typeof result?.response?.text === 'function') return result.response.text();
  return '';
}

function parseModelCommentary(result) {
  const raw = responseText(result).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function modelCommentaryIsGrounded(value, packet) {
  const message = text(value?.message);
  const evidenceIds = Array.isArray(value?.evidenceIds) ? value.evidenceIds.map(String) : [];
  const allowedIds = new Set(packet.facts.map(item => item.id));
  if (!message || message.length < 20 || !evidenceIds.length) return false;
  if (evidenceIds.some(id => !allowedIds.has(id))) return false;
  if (/chain[- ]of[- ]thought|scratchpad|internal reasoning/i.test(message)) return false;
  const evidenceText = packet.facts.map(item => item.text).join(' ');
  const unsupportedNumbers = [...message.matchAll(/\b\d+(?:\.\d+)?\b/g)]
    .map(match => match[0])
    .filter(number => !evidenceText.includes(number));
  const unsupportedSelectors = [...message.matchAll(/#[A-Za-z][\w-]*/g)]
    .map(match => match[0])
    .filter(selector => !evidenceText.includes(selector));
  return !unsupportedNumbers.length && !unsupportedSelectors.length;
}

function commentaryPrompt(packet) {
  return `You write a complete, useful QA-agent update from supplied facts only.
Explain what was checked, what the evidence means, what has completed, what remains, and what the user should expect or do next when those facts are available. Preserve relevant details; do not compress the update into a short status line. Do not expose hidden reasoning.
Do not invent selectors, counts, causes, requirements, outcomes, or actions.
Return JSON only: {"message":"complete user-facing update","evidenceIds":["fact_id"]}.

Semantic moment: ${packet.semanticMoment}
Facts:
${JSON.stringify(packet.facts)}`;
}

export function createTestDesignCommentaryService({ generate = null } = {}) {
  const completed = new Map();
  const accounting = {
    eventsConsidered: 0,
    deterministicEvents: 0,
    commentaryLlmCalls: 0,
    semanticLlmCalls: 0,
    invalidModelResponses: 0,
    deduplicatedRequests: 0,
  };

  async function describe({ intake, event } = {}) {
    accounting.eventsConsidered += 1;
    const packet = buildTestDesignCommentaryPacket({ intake, event });
    if (!packet) {
      accounting.deterministicEvents += 1;
      return null;
    }
    const fallback = deterministicTestDesignCommentary(packet);
    const shouldUseModel = typeof generate === 'function'
      && LLM_MOMENTS.has(packet.semanticMoment)
      && event?.commentaryMode !== 'deterministic'
      && packet.facts.length >= 2;
    if (!shouldUseModel) {
      accounting.deterministicEvents += 1;
      return {
        message: fallback,
        semanticMoment: packet.semanticMoment,
        evidence: { factIds: packet.facts.map(item => item.id), packet: clone(packet) },
        llmUsed: false,
        surfaceInChat: ['escalation', 'waiting_for_user'].includes(packet.semanticMoment),
      };
    }
    const key = JSON.stringify([packet.intakeId, packet.semanticMoment, packet.caseId, packet.facts]);
    if (completed.has(key)) {
      accounting.deduplicatedRequests += 1;
      return clone(completed.get(key));
    }
    accounting.commentaryLlmCalls += 1;
    accounting.semanticLlmCalls += 1;
    let modelValue = null;
    try {
      modelValue = parseModelCommentary(await generate(commentaryPrompt(packet), { maxAttempts: 1 }));
    } catch {
      modelValue = null;
    }
    const valid = modelCommentaryIsGrounded(modelValue, packet);
    if (!valid) accounting.invalidModelResponses += 1;
    const result = {
      message: valid ? text(modelValue.message) : fallback,
      semanticMoment: packet.semanticMoment,
      evidence: {
        factIds: valid ? modelValue.evidenceIds.map(String) : packet.facts.map(item => item.id),
        packet: clone(packet),
      },
      llmUsed: valid,
      surfaceInChat: ['escalation', 'waiting_for_user'].includes(packet.semanticMoment),
    };
    completed.set(key, clone(result));
    return result;
  }

  return {
    describe,
    accounting: () => clone(accounting),
  };
}
