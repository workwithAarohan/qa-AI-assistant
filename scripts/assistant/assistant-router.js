const GENERAL_QUESTION = /\b(?:what does|what is|tell me about|how does|how do|where can|which module|application overview|about the application|about aegis)\b/i;
const REFERENTIAL_FOLLOW_UP = /^(?:why|how|what happened|explain|show me|change it|update it|modify it|do that|yes|no)\b/i;

const CONTEXT_TERMS = Object.freeze({
  test_design_intake: /\b(?:feature|change|requirement|acceptance criteria|testing goal|expected outcome|uploaded|attached|document|test data|create test design)\b/i,
  test_design: /\b(?:this design|requirement|acceptance criteria|test case|cases|priority|expected result|negative case|edge case|split|remove|approve|proposal|uploaded|attached|document|test data)\b/i,
  plan: /\b(?:this plan|the plan|dependency|included|execution order|scope|draft|preparation|selected case|run order)\b/i,
  run: /\b(?:this run|the run|result|failed|failure|passed|healed|healing|error|evidence|step|selector|retry)\b/i,
  scenario_result: /\b(?:this scenario|result|failed|failure|passed|healed|healing|error|evidence|step|selector|retry)\b/i,
  heal: /\b(?:heal|healed|healing|repair|selector|retry|changed step)\b/i,
  insight: /\b(?:this insight|trend|recurring|stale|coverage gap|metric|evidence|failure distribution)\b/i,
});

export function normalizeAssistantContext(context = {}) {
  const type = String(context.type || 'general');
  if (type === 'general') return { type: 'general' };
  const entityId = String(context.entityId || context.planId || context.runId || context.sessionId || '').trim();
  return {
    type,
    entityId: entityId || null,
    label: String(context.label || '').trim().slice(0, 120) || null,
    scenarioId: context.scenarioId ? String(context.scenarioId) : null,
  };
}

export function routeAssistantMessage({ text, context, session = null }) {
  const question = String(text || '').trim();
  const attached = normalizeAssistantContext(context);
  if (!question || attached.type === 'general') return { route: 'general', context: attached };

  const contextualTerms = CONTEXT_TERMS[attached.type];
  const explicitGeneralQuestion = GENERAL_QUESTION.test(question) && !contextualTerms?.test(question);
  if (explicitGeneralQuestion) return { route: 'general', context: attached };

  if (attached.type === 'test_design') {
    const incompleteIntake = session
      && (!session.title || /^untitled\b/i.test(session.title) || String(session.goal || '').trim().length < 12);
    return contextualTerms?.test(question) || REFERENTIAL_FOLLOW_UP.test(question) || incompleteIntake
      ? { route: 'test_design', context: attached }
      : { route: 'general', context: attached };
  }

  if (attached.type === 'test_design_intake') {
    return { route: 'test_design_intake', context: attached };
  }

  if (['plan', 'run', 'scenario_result', 'heal'].includes(attached.type)
    && (contextualTerms?.test(question) || REFERENTIAL_FOLLOW_UP.test(question))) {
    return { route: 'explanation', context: attached };
  }

  return { route: 'general', context: attached };
}
