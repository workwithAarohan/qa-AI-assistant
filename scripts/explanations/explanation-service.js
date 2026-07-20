import crypto from 'crypto';
import { classifyFailure, DECISION_META, FAILURE_TYPE } from '../failure-classifier.js';
import { generate as defaultGenerate } from '../llm.js';

const CONTEXT_TYPES = new Set(['plan', 'run', 'scenario_result', 'heal']);
const PASS_STATUSES = new Set(['success', 'pass', 'passed']);
const FAIL_STATUSES = new Set(['failed', 'fail']);

function isPassed(status) { return PASS_STATUSES.has(String(status || '').toLowerCase()); }
function isFailed(status) { return FAIL_STATUSES.has(String(status || '').toLowerCase()); }

function stepText(step = {}) {
  const target = step.selector || step.value || step.label || '';
  return `${step.action || 'step'}${target ? ` ${target}` : ''}`;
}

function normalizeContext(input = {}) {
  const type = CONTEXT_TYPES.has(input.type) ? input.type : null;
  if (!type) throw new Error('Unsupported explanation context.');
  const context = {
    type,
    planId: input.planId ? String(input.planId).slice(0, 120) : null,
    runId: input.runId ? String(input.runId).slice(0, 120) : null,
    scenarioId: input.scenarioId ? String(input.scenarioId).slice(0, 160) : null,
  };
  if (type === 'plan' && !context.planId) throw new Error('A plan is required for this explanation.');
  if (type !== 'plan' && !context.runId) throw new Error('A run is required for this explanation.');
  if (['scenario_result', 'heal'].includes(type) && !context.scenarioId) throw new Error('A scenario is required for this explanation.');
  return context;
}

function contextKey(context) {
  if (context.type === 'plan') return `plan:${context.planId}${context.scenarioId ? `:scenario:${context.scenarioId}` : ''}`;
  const base = `run:${context.runId}`;
  return context.scenarioId ? `${base}:scenario:${context.scenarioId}` : base;
}

function evidenceFactory() {
  const evidence = [];
  return {
    evidence,
    add(label, value, tone = 'neutral') {
      const id = `e${evidence.length + 1}`;
      evidence.push({ id, label, value: String(value ?? ''), tone });
      return id;
    },
  };
}

function action(id, label, mode, payload = {}) {
  return { id, label, mode, payload };
}

function reportToRun(report, runId = 'latest') {
  return {
    id: report.runId || runId,
    planId: report.uiPlanId || null,
    planName: report.planName || 'Latest UI test run',
    status: report.status,
    summary: report.summary || {},
    startedAt: report.startedAt,
    completedAt: report.completedAt,
    durationMs: report.durationMs,
    results: (report.scenarios || []).map(row => {
      const failed = (row.result?.results || row.result?.steps || []).find(item => isFailed(item.status));
      const classification = row.result?._classification || row.healMeta?.classification || null;
      return {
        testCaseId: row.scenario?.testCaseId || null,
        scenarioId: row.scenario?.id,
        scenarioName: row.scenario?.name || row.scenario?.id || 'Scenario',
        featureId: row.scenario?.module || row.layer || 'UI',
        status: row.result?.status,
        healCount: row.healCount || 0,
        error: failed?.error || row.result?.error || row.healMeta?.error || null,
        failure: failed ? {
          stepIndex: failed.index,
          step: failed.step || null,
          error: failed.error || row.result?.error || null,
          classification,
          confidence: classification?.confidence || null,
        } : null,
        healing: row.healMeta ? {
          failedStep: row.healMeta.failedStep || null,
          failedIndex: row.healMeta.failedIndex,
          fixedStep: row.healMeta.fixedStep || null,
          diff: row.healMeta.diff || null,
          classification: row.healMeta.classification || null,
          error: row.healMeta.error || null,
        } : null,
      };
    }),
  };
}

function findResult(run, scenarioId) {
  return (run.results || []).find(result => [result.scenarioId, result.testCaseId, result.draftCaseId].filter(Boolean).includes(scenarioId));
}

function planFacts(plan, context) {
  const ev = evidenceFactory();
  const items = plan.items || [];
  const selected = context.scenarioId
    ? items.filter(item => [item.scenarioId, item.testCaseId, item.draftCaseId].filter(Boolean).includes(context.scenarioId))
    : items;
  if (context.scenarioId && !selected.length) throw new Error('The requested scenario is not part of this plan.');
  const dependencies = items.filter(item => item.autoAdded);
  const drafts = items.filter(item => item.status !== 'verified');
  const missing = items.filter(item => !item.steps?.length);
  const scopeId = ev.add('Plan scope', `${items.length} test case${items.length === 1 ? '' : 's'} in immutable order`);
  const readinessId = ev.add('Preparation', missing.length ? `${missing.length} case${missing.length === 1 ? '' : 's'} still need browser steps` : 'Every case has reviewed browser steps', missing.length ? 'warning' : 'success');
  const lifecycleId = ev.add('Lifecycle', drafts.length ? `${drafts.length} case${drafts.length === 1 ? '' : 's'} are not yet Verified` : 'All cases are Verified', drafts.length ? 'warning' : 'success');
  if (dependencies.length) ev.add('Dependencies', dependencies.map(item => item.title).join(', '), 'info');

  let summary = `This plan will run ${items.length} UI test case${items.length === 1 ? '' : 's'} in the displayed order.`;
  let outcome = missing.length ? 'Preparation is required before execution.' : 'The plan is ready for QA review or execution.';
  if (context.scenarioId) {
    const item = selected[0];
    summary = item.autoAdded
      ? `${item.title} was added because another selected test declares it as a prerequisite.`
      : `${item.title} is present because QA selected it explicitly.`;
    outcome = item.steps?.length ? 'Its browser steps are ready.' : 'Its browser steps still need preparation.';
  }

  return {
    kind: 'plan',
    title: context.scenarioId ? selected[0].title : plan.name || 'UI test plan',
    outcome,
    summary,
    sections: [
      { title: 'What will happen', body: selected.map((item, index) => `${items.indexOf(item) + 1}. ${item.title}${item.autoAdded ? ' (dependency)' : ''}`).join('\n'), evidenceIds: [scopeId] },
      { title: 'Why this conclusion', body: context.scenarioId ? summary : 'The explanation uses the immutable selected cases, declared dependencies, lifecycle states, and saved step readiness.', evidenceIds: [scopeId, readinessId, lifecycleId] },
      { title: 'Recommended next action', body: missing.length ? 'Prepare the missing steps, review the exact sequence, and then run the plan.' : 'Review the sequence and run it when the scope is correct.', evidenceIds: [readinessId] },
    ],
    evidence: ev.evidence,
    technicalDetails: selected.map(item => ({ label: item.title, value: `${item.status || 'draft'} · ${item.steps?.length || 0} steps${item.autoAdded ? ' · dependency-added' : ''}` })),
    followUps: context.scenarioId ? ['Show the saved steps', 'Can I remove this case?'] : ['Why was a dependency added?', 'Which cases are still Draft?', 'Show the execution order'],
    actions: [
      action('view_plan', 'View plan', 'immediate', { planId: plan.id }),
      action('modify_plan', 'Modify selection', 'confirm', { planId: plan.id }),
    ],
    limitedEvidence: false,
  };
}

function resultFailure(result) {
  if (result.failure) return result.failure;
  const step = result.healing?.failedStep || null;
  const error = result.error || result.healing?.error || null;
  if (!step && !error) return null;
  const classification = result.healing?.classification || classifyFailure(step, error, []);
  return {
    stepIndex: result.healing?.failedIndex ?? null,
    step,
    error,
    classification,
    confidence: classification?.confidence || null,
  };
}

function scenarioFacts(run, result, context) {
  const ev = evidenceFactory();
  const healed = Number(result.healCount || 0) > 0;
  const failed = isFailed(result.status);
  const failure = resultFailure(result);
  const classification = failure?.classification || result.healing?.classification || null;
  const limitedEvidence = (failed || healed) && !failure?.step && !failure?.error;
  const statusId = ev.add('Final result', healed ? 'Passed after auto-heal and retry' : failed ? 'Failed' : 'Passed', healed ? 'warning' : failed ? 'error' : 'success');
  if (failure?.step) ev.add('Affected step', `${Number.isInteger(failure.stepIndex) ? `Step ${failure.stepIndex + 1}: ` : ''}${stepText(failure.step)}`, failed ? 'error' : 'warning');
  if (failure?.error) ev.add('Captured error', failure.error, 'error');
  if (classification) ev.add('Classification', `${classification.type || 'UNKNOWN'} (${classification.confidence || failure?.confidence || 'unknown'} confidence): ${classification.reason || 'No classification reason was captured.'}`, classification.type === FAILURE_TYPE.UNKNOWN ? 'warning' : 'info');
  if (healed && result.healing?.fixedStep) ev.add('Repaired step', stepText(result.healing.fixedStep), 'success');
  if (limitedEvidence) ev.add('Evidence limitation', 'This older run did not store the exact failed step or error.', 'warning');

  let outcome = 'The expected browser flow completed without repair.';
  let summary = `${result.scenarioName || 'The scenario'} passed using its prepared browser steps.`;
  let recommendation = 'No corrective action is required. Keep the result as regression evidence.';
  if (failed) {
    outcome = classification?.type === FAILURE_TYPE.UNKNOWN ? 'The run failed, but the cause could not be classified.' : `The run failed and was classified as ${String(classification?.type || 'an unclassified failure').toLowerCase()}.`;
    summary = failure?.step ? `${result.scenarioName || 'The scenario'} stopped at ${stepText(failure.step)}.` : `${result.scenarioName || 'The scenario'} stopped before completing its expected flow.`;
    recommendation = classification?.type === FAILURE_TYPE.UNKNOWN || !classification
      ? 'Review the captured error and application state manually. Auto-heal is not appropriate without a recognized automation cause.'
      : DECISION_META[classification.decision]?.canHeal
        ? 'Review the selector evidence before choosing whether to repair and retry.'
        : 'Treat this as application behavior to investigate rather than changing the automation.';
  } else if (healed) {
    outcome = 'An automation mismatch was repaired and the retry passed.';
    summary = `${result.scenarioName || 'The scenario'} first failed at ${stepText(result.healing?.failedStep)}, then passed after that step was replaced with ${stepText(result.healing?.fixedStep)}.`;
    recommendation = 'Review and approve the repaired steps before treating this test-case version as Verified.';
  }

  const actions = [action('view_plan', 'View plan', 'immediate', { planId: run.planId })];
  if (failed) actions.push(action('open_report', 'Open failed step', 'immediate', { runId: run.id, scenarioId: result.scenarioId }));
  if (healed) {
    actions.push(action('preview_heal', 'Preview heal', 'immediate', { runId: run.id, scenarioId: result.scenarioId }));
    if (result.testCaseId) actions.push(action('approve_heal', 'Approve healed steps', 'confirm', { testCaseId: result.testCaseId }));
  }
  if (run.planId) actions.push(action('run_again', 'Run again', 'confirm', { planId: run.planId }));

  return {
    kind: healed ? 'heal' : failed ? 'failure' : 'result',
    title: result.scenarioName || 'Scenario result',
    outcome,
    summary,
    sections: [
      { title: 'What happened', body: summary, evidenceIds: [statusId] },
      { title: 'Why this conclusion', body: classification?.reason || (limitedEvidence ? 'The result is known, but detailed failure evidence was not stored.' : 'The recorded browser steps completed with the shown final status.'), evidenceIds: ev.evidence.slice(1).map(item => item.id) },
      { title: 'Recommended next action', body: recommendation, evidenceIds: classification ? ev.evidence.filter(item => item.label === 'Classification').map(item => item.id) : [statusId] },
    ],
    evidence: ev.evidence,
    technicalDetails: [
      { label: 'Scenario ID', value: result.scenarioId || 'Unavailable' },
      { label: 'Feature', value: result.featureName || result.featureId || 'UI' },
      { label: 'Run ID', value: run.id || 'Unavailable' },
    ],
    followUps: healed
      ? ['What changed during healing?', 'Why was this safe to heal?', 'What should QA review?']
      : failed
        ? ['Show the failed step', 'Why was this classified this way?', 'What should QA verify manually?']
        : ['What did this test verify?', 'Show the execution plan', 'Should this remain in regression coverage?'],
    actions,
    limitedEvidence,
  };
}

function runFacts(run, context) {
  const result = context.scenarioId ? findResult(run, context.scenarioId) : null;
  if (context.scenarioId && !result) throw new Error('The requested scenario is not part of this run.');
  if (result) return scenarioFacts(run, result, context);

  const ev = evidenceFactory();
  const summary = run.summary || {};
  const total = summary.total ?? run.results?.length ?? 0;
  const failed = summary.failed ?? (run.results || []).filter(item => isFailed(item.status)).length;
  const healed = summary.healed ?? (run.results || []).filter(item => item.healCount > 0).length;
  const passed = summary.passed ?? Math.max(0, total - failed - healed);
  const outcomeId = ev.add('Outcome', failed ? `${failed} failed` : healed ? `${healed} passed after healing` : 'All selected tests passed', failed ? 'error' : healed ? 'warning' : 'success');
  ev.add('Coverage', `${total} total · ${passed} passed · ${failed} failed · ${healed} healed`);
  if (run.durationMs != null) ev.add('Duration', `${Math.max(0, Math.round(run.durationMs / 1000))} seconds`);
  const limitedEvidence = !(run.results || []).length;
  if (limitedEvidence) ev.add('Evidence limitation', 'This older run contains summary counts but no scenario-level evidence.', 'warning');

  return {
    kind: 'run',
    title: run.planName || 'UI test run',
    outcome: failed ? 'The run completed with behavior that requires review.' : healed ? 'The run passed after repairing an automation mismatch.' : 'The selected browser flows completed successfully.',
    summary: failed
      ? `${failed} of ${total} scenarios did not complete their expected flow.`
      : healed
        ? `${healed} scenario${healed === 1 ? '' : 's'} required an automation repair before passing.`
        : `${total} scenario${total === 1 ? '' : 's'} completed without repair.`,
    sections: [
      { title: 'What happened', body: (run.results || []).map(item => `${item.scenarioName || item.scenarioId}: ${item.healCount ? 'healed and passed' : isPassed(item.status) ? 'passed' : 'failed'}`).join('\n') || 'Only aggregate counts were stored for this run.', evidenceIds: [outcomeId] },
      { title: 'Why this conclusion', body: 'The explanation uses the final scenario statuses, captured failures, and healing outcomes from this immutable run.', evidenceIds: ev.evidence.map(item => item.id) },
      { title: 'Recommended next action', body: failed ? 'Open a failed scenario explanation and review its captured evidence.' : healed ? 'Review each healed step before approving it for reuse.' : 'Keep the successful run as regression evidence or inspect the immutable plan.', evidenceIds: [outcomeId] },
    ],
    evidence: ev.evidence,
    technicalDetails: [{ label: 'Run ID', value: run.id || 'Unavailable' }, { label: 'Plan ID', value: run.planId || 'Unavailable' }],
    followUps: failed ? ['Which scenario failed first?', 'What should QA review manually?'] : healed ? ['Which steps were healed?', 'What needs approval?'] : ['What did this run verify?', 'Show the immutable plan'],
    actions: [
      action('view_plan', 'View plan', 'immediate', { planId: run.planId }),
      action('open_report', 'Open report', 'immediate', { runId: run.id }),
      ...(run.planId ? [action('run_again', 'Run again', 'confirm', { planId: run.planId })] : []),
    ],
    limitedEvidence,
  };
}

function parseJsonResponse(text) {
  const cleaned = String(text || '').replace(/```json|```/gi, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Explanation refinement was not valid JSON.');
  return JSON.parse(match[0]);
}

function validateRefinement(value, evidence) {
  const validIds = new Set(evidence.map(item => item.id));
  const fields = ['summary', 'whatHappened', 'reasoning', 'recommendation'];
  if (!value || fields.some(field => typeof value[field] !== 'string' || !value[field].trim())) throw new Error('Explanation refinement is incomplete.');
  if (!Array.isArray(value.evidenceIds) || (validIds.size && !value.evidenceIds.length)) throw new Error('Explanation refinement did not cite evidence.');
  if (value.evidenceIds.some(id => !validIds.has(id))) throw new Error('Explanation refinement cited unknown evidence.');
  return {
    summary: value.summary.trim(),
    whatHappened: value.whatHappened.trim(),
    reasoning: value.reasoning.trim(),
    recommendation: value.recommendation.trim(),
    evidenceIds: [...new Set(value.evidenceIds)],
  };
}

export function appendAssistantMessage(workspace, threadKey, context, message) {
  workspace.assistantThreads ||= {};
  const thread = workspace.assistantThreads[threadKey] || { context, messages: [], updatedAt: null };
  thread.context = context;
  thread.messages.push(message);
  thread.messages = thread.messages.slice(-12);
  thread.updatedAt = new Date().toISOString();
  workspace.assistantThreads[threadKey] = thread;
  workspace.activeAssistantContextKey = threadKey;
  return thread;
}

export function createExplanationService({ repository, generate = defaultGenerate } = {}) {
  if (!repository) throw new Error('Explanation service requires a UI testing repository.');

  function buildFacts(appId, inputContext, workspace = {}) {
    const context = normalizeContext(inputContext);
    if (context.type === 'plan') {
      const plan = repository.getPlan(appId, context.planId);
      if (!plan) throw new Error('UI test plan not found.');
      return { requestId: crypto.randomUUID(), threadKey: contextKey(context), context, explanation: planFacts(plan, context) };
    }
    const stored = context.runId === 'latest' ? null : repository.getRun(appId, context.runId);
    const latest = workspace.lastRun && (!context.runId || context.runId === 'latest' || workspace.lastRun.runId === context.runId)
      ? reportToRun(workspace.lastRun, context.runId)
      : null;
    const run = stored || latest;
    if (!run) throw new Error('UI test run not found.');
    return { requestId: crypto.randomUUID(), threadKey: contextKey({ ...context, runId: run.id }), context: { ...context, runId: run.id }, explanation: runFacts(run, context) };
  }

  async function refine(facts, question = '', priorMessages = []) {
    const prompt = `You clarify QA evidence without adding facts. Return ONLY JSON.\n\nEvidence packet:\n${JSON.stringify({
      title: facts.explanation.title,
      outcome: facts.explanation.outcome,
      summary: facts.explanation.summary,
      sections: facts.explanation.sections,
      evidence: facts.explanation.evidence,
      limitedEvidence: facts.explanation.limitedEvidence,
    })}\n\nUser question: ${String(question || 'Explain this clearly for a QA reviewer.').slice(0, 1000)}\nRecent scoped conversation:\n${JSON.stringify(priorMessages.slice(-6).map(message => ({ role: message.role, text: message.text || message.refinement?.summary || message.explanation?.summary || '' })))}\n\nRules:\n- Use only supplied evidence.\n- If evidence is limited, say so.\n- Do not invent selectors, requirements, causes, or actions.\n- Cite only evidence IDs from the packet.\n\nSchema:\n{"summary":"...","whatHappened":"...","reasoning":"...","recommendation":"...","evidenceIds":["e1"]}`;
    const response = await generate(prompt, { maxAttempts: 1 });
    return validateRefinement(parseJsonResponse(response.response.text()), facts.explanation.evidence);
  }

  return { buildFacts, refine };
}

export { contextKey, normalizeContext, validateRefinement };
