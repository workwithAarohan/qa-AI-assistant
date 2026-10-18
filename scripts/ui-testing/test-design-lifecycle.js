export const TEST_DESIGN_PHASES = Object.freeze({
  UNDERSTAND: 'UNDERSTAND',
  DECIDE: 'DECIDE',
  VALIDATE: 'VALIDATE',
  RUN: 'RUN',
  REUSE: 'REUSE',
});

export const TEST_DESIGN_STATUSES = Object.freeze({
  INITIAL: 'INITIAL',
  COLLECTING_CONTEXT: 'COLLECTING_CONTEXT',
  ANALYZING_REQUIREMENTS: 'ANALYZING_REQUIREMENTS',
  SEARCHING_BROWSER_CONTEXT: 'SEARCHING_BROWSER_CONTEXT',
  REQUIREMENTS_NEED_INPUT: 'REQUIREMENTS_NEED_INPUT',
  SELECTING_TESTING_LAYERS: 'SELECTING_TESTING_LAYERS',
  GENERATING_PROPOSAL: 'GENERATING_PROPOSAL',
  PROPOSAL_READY: 'PROPOSAL_READY',
  AWAITING_PROPOSAL_APPROVAL: 'AWAITING_PROPOSAL_APPROVAL',
  PREFLIGHT_PREPARING: 'PREFLIGHT_PREPARING',
  PREFLIGHT_RUNNING: 'PREFLIGHT_RUNNING',
  VALIDATION_REQUIRES_REVIEW: 'VALIDATION_REQUIRES_REVIEW',
  VALIDATION_COMPLETE: 'VALIDATION_COMPLETE',
  PREPARING_CERTIFICATION: 'PREPARING_CERTIFICATION',
  CERTIFYING: 'CERTIFYING',
  AWAITING_REPAIR_REVIEW: 'AWAITING_REPAIR_REVIEW',
  CERTIFICATION_BLOCKED: 'CERTIFICATION_BLOCKED',
  CONVERTING: 'CONVERTING',
  READY_TO_RUN: 'READY_TO_RUN',
  EXECUTING: 'EXECUTING',
  EXECUTION_FAILED: 'EXECUTION_FAILED',
  READY_FOR_REUSE: 'READY_FOR_REUSE',
  REUSABLE: 'REUSABLE',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  SUPERSEDED: 'SUPERSEDED',
  PLAN_STATE_UNKNOWN: 'PLAN_STATE_UNKNOWN',
});

export const TEST_DESIGN_GATES = Object.freeze({
  NONE: 'NONE',
  NEEDS_CONTEXT: 'NEEDS_CONTEXT',
  NEEDS_REQUIREMENT_DECISION: 'NEEDS_REQUIREMENT_DECISION',
  NEEDS_PROPOSAL_APPROVAL: 'NEEDS_PROPOSAL_APPROVAL',
  NEEDS_VALIDATION_REVIEW: 'NEEDS_VALIDATION_REVIEW',
  NEEDS_VALIDATION_APPROVAL: 'NEEDS_VALIDATION_APPROVAL',
  NEEDS_REPAIR_APPROVAL: 'NEEDS_REPAIR_APPROVAL',
  NEEDS_FAILURE_REVIEW: 'NEEDS_FAILURE_REVIEW',
  READY_TO_RUN: 'READY_TO_RUN',
  READY_TO_REUSE: 'READY_TO_REUSE',
});

export const TEST_DESIGN_NEXT_ACTIONS = Object.freeze({
  NONE: 'NONE',
  PROVIDE_CONTEXT: 'PROVIDE_CONTEXT',
  WAIT_FOR_ANALYSIS: 'WAIT_FOR_ANALYSIS',
  WAIT_FOR_BROWSER_CONTEXT: 'WAIT_FOR_BROWSER_CONTEXT',
  RESOLVE_REQUIREMENT_GAPS: 'RESOLVE_REQUIREMENT_GAPS',
  SELECT_TESTING_LAYERS: 'SELECT_TESTING_LAYERS',
  WAIT_FOR_TEST_CASES: 'WAIT_FOR_TEST_CASES',
  REVIEW_TEST_CASES: 'REVIEW_TEST_CASES',
  APPROVE_TEST_CASES: 'APPROVE_TEST_CASES',
  WAIT_FOR_VALIDATION: 'WAIT_FOR_VALIDATION',
  REVIEW_VALIDATION: 'REVIEW_VALIDATION',
  APPROVE_VALIDATION: 'APPROVE_VALIDATION',
  WAIT_FOR_CERTIFICATION: 'WAIT_FOR_CERTIFICATION',
  REVIEW_REPAIR: 'REVIEW_REPAIR',
  REVIEW_FAILURE: 'REVIEW_FAILURE',
  RUN_TESTS: 'RUN_TESTS',
  REVIEW_EXECUTION_RESULT: 'REVIEW_EXECUTION_RESULT',
  SAVE_TO_TEST_LIBRARY: 'SAVE_TO_TEST_LIBRARY',
  PREPARE_TEST_PLAN: 'PREPARE_TEST_PLAN',
});

export const TEST_DESIGN_WAITING_FOR = Object.freeze({
  NONE: 'NONE',
  USER: 'USER',
  SYSTEM: 'SYSTEM',
});

export const TEST_DESIGN_OUTCOMES = Object.freeze({
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  SUPERSEDED: 'SUPERSEDED',
});

const {
  UNDERSTAND, DECIDE, VALIDATE, RUN, REUSE,
} = TEST_DESIGN_PHASES;
const STATUS = TEST_DESIGN_STATUSES;
const GATE = TEST_DESIGN_GATES;
const ACTION = TEST_DESIGN_NEXT_ACTIONS;
const WAITING = TEST_DESIGN_WAITING_FOR;
const OUTCOME = TEST_DESIGN_OUTCOMES;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function activity(type, source, status, timestamp, details) {
  if (!status || status === 'not_started') return null;
  const result = { type, source, status };
  if (timestamp) result.timestamp = timestamp;
  if (details !== undefined && details !== null) result.details = clone(details);
  return result;
}

function projectActivities({ intake, session, run }) {
  const owner = intake || session;
  if (!owner) return [];
  const analysis = owner.analysis;
  const reconnaissance = intake?.reconnaissance;
  const preflight = intake?.preflight;
  const certification = intake?.certification || session?.certification;
  return [
    activity(
      'REQUIREMENT_ANALYSIS',
      'analysis',
      analysis?.status,
      analysis?.analyzedAt,
      analysis?.error ? { error: analysis.error } : undefined,
    ),
    activity(
      'BROWSER_RECONNAISSANCE',
      'reconnaissance',
      reconnaissance?.status,
      reconnaissance?.inspectedAt,
      reconnaissance ? {
        environmentStatus: reconnaissance.environmentStatus || null,
        browserContextAvailable: !!reconnaissance.browserContextAvailable,
        fallbackReason: reconnaissance.fallbackReason || null,
      } : undefined,
    ),
    activity(
      'PREFLIGHT',
      'preflight',
      preflight?.status,
      preflight?.completedAt || preflight?.updatedAt || preflight?.startedAt || preflight?.activity?.at,
      preflight ? {
        completedCases: Number(preflight.completedCases) || 0,
        totalCases: Number(preflight.totalCases) || 0,
        activity: preflight.activity || null,
      } : undefined,
    ),
    activity(
      'CERTIFICATION',
      'certification',
      certification?.status,
      certification?.completedAt || certification?.updatedAt || certification?.startedAt || certification?.activity?.at,
      certification ? {
        cycle: Number(certification.cycle) || 0,
        completedCases: Number(certification.completedCases) || 0,
        totalCases: Number(certification.totalCases) || 0,
        activity: certification.activity || null,
      } : undefined,
    ),
    activity(
      'EXECUTION',
      'run',
      run?.status,
      run?.completedAt || run?.startedAt || run?.createdAt,
      run ? { summary: run.summary || null, durationMs: run.durationMs ?? null } : undefined,
    ),
  ].filter(Boolean);
}

function state(phase, status, gate, nextAction, waitingFor, options = {}) {
  return {
    phase,
    status,
    gate,
    nextAction,
    waitingFor,
    outcome: options.outcome || OUTCOME.IN_PROGRESS,
    terminal: options.terminal === true,
    ambiguities: options.ambiguities || [],
  };
}

function projectIntake(intake) {
  const status = String(intake?.status || 'collecting_context');
  const analysisStatus = String(intake?.analysis?.status || 'not_started');
  const reconnaissanceStatus = String(intake?.reconnaissance?.status || 'not_started');
  const preflightStatus = String(intake?.preflight?.status || '');
  const certificationStatus = String(intake?.certification?.status || '');

  if (status === 'failed' || analysisStatus === 'failed') {
    return state(UNDERSTAND, STATUS.FAILED, GATE.NEEDS_FAILURE_REVIEW, ACTION.REVIEW_FAILURE, WAITING.USER, {
      outcome: OUTCOME.FAILED,
    });
  }
  if (status === 'superseded') {
    return state(UNDERSTAND, STATUS.SUPERSEDED, GATE.NONE, ACTION.NONE, WAITING.NONE, {
      outcome: OUTCOME.SUPERSEDED,
      terminal: true,
    });
  }
  if (status === 'converted') {
    return state(REUSE, STATUS.COMPLETED, GATE.NONE, ACTION.NONE, WAITING.NONE, {
      outcome: OUTCOME.COMPLETED,
      terminal: true,
    });
  }
  if (status === 'converting' || certificationStatus === 'converting') {
    return state(REUSE, STATUS.CONVERTING, GATE.NONE, ACTION.WAIT_FOR_CERTIFICATION, WAITING.SYSTEM);
  }
  if (status === 'awaiting_repair_review' || certificationStatus === 'awaiting_repair_review') {
    return state(VALIDATE, STATUS.AWAITING_REPAIR_REVIEW, GATE.NEEDS_REPAIR_APPROVAL, ACTION.REVIEW_REPAIR, WAITING.USER);
  }
  if (status === 'certification_blocked' || ['blocked', 'interrupted'].includes(certificationStatus)) {
    return state(VALIDATE, STATUS.CERTIFICATION_BLOCKED, GATE.NEEDS_FAILURE_REVIEW, ACTION.REVIEW_FAILURE, WAITING.USER, {
      outcome: OUTCOME.FAILED,
    });
  }
  if (status === 'certifying' || ['running', 'repairing', 'final_sweep'].includes(certificationStatus)) {
    return state(VALIDATE, STATUS.CERTIFYING, GATE.NONE, ACTION.WAIT_FOR_CERTIFICATION, WAITING.SYSTEM);
  }
  if (status === 'preparing_plan' || ['queued', 'preparing'].includes(certificationStatus)) {
    return state(VALIDATE, STATUS.PREPARING_CERTIFICATION, GATE.NONE, ACTION.WAIT_FOR_CERTIFICATION, WAITING.SYSTEM);
  }
  if (status === 'preparation_complete') {
    return state(VALIDATE, STATUS.VALIDATION_COMPLETE, GATE.NEEDS_VALIDATION_APPROVAL, ACTION.APPROVE_VALIDATION, WAITING.USER, {
      commentary: 'Browser steps are structurally validated. The application run starts only after certification approval.',
    });
  }
  if (status === 'validation_complete' || preflightStatus === 'passed') {
    return state(VALIDATE, STATUS.VALIDATION_COMPLETE, GATE.NEEDS_VALIDATION_APPROVAL, ACTION.APPROVE_VALIDATION, WAITING.USER);
  }
  if (status === 'preflight_blocked' || ['blocked', 'needs_review'].includes(preflightStatus)) {
    return state(VALIDATE, STATUS.VALIDATION_REQUIRES_REVIEW, GATE.NEEDS_VALIDATION_REVIEW, ACTION.REVIEW_VALIDATION, WAITING.USER, {
      outcome: OUTCOME.FAILED,
    });
  }
  if (status === 'environment_blocked') {
    return state(UNDERSTAND, STATUS.VALIDATION_REQUIRES_REVIEW, GATE.NEEDS_FAILURE_REVIEW, ACTION.REVIEW_FAILURE, WAITING.USER, {
      outcome: OUTCOME.FAILED,
    });
  }
  if (status === 'preflighting') {
    const preparing = ['queued', 'preparing'].includes(preflightStatus);
    return state(
      VALIDATE,
      preparing ? STATUS.PREFLIGHT_PREPARING : STATUS.PREFLIGHT_RUNNING,
      GATE.NONE,
      ACTION.WAIT_FOR_VALIDATION,
      WAITING.SYSTEM,
    );
  }
  if (status === 'reviewing_cases') {
    return state(DECIDE, STATUS.AWAITING_PROPOSAL_APPROVAL, GATE.NEEDS_PROPOSAL_APPROVAL, ACTION.APPROVE_TEST_CASES, WAITING.USER);
  }
  if (status === 'waiting_for_confirmation') {
    return state(DECIDE, STATUS.PROPOSAL_READY, GATE.NEEDS_PROPOSAL_APPROVAL, ACTION.REVIEW_TEST_CASES, WAITING.USER);
  }
  if (status === 'generating_cases') {
    return state(DECIDE, STATUS.GENERATING_PROPOSAL, GATE.NONE, ACTION.WAIT_FOR_TEST_CASES, WAITING.SYSTEM);
  }
  if (status === 'awaiting_answers') {
    return state(DECIDE, STATUS.REQUIREMENTS_NEED_INPUT, GATE.NEEDS_REQUIREMENT_DECISION, ACTION.RESOLVE_REQUIREMENT_GAPS, WAITING.USER);
  }
  if (status === 'awaiting_layer_selection') {
    return state(DECIDE, STATUS.SELECTING_TESTING_LAYERS, GATE.NONE, ACTION.SELECT_TESTING_LAYERS, WAITING.USER);
  }
  if (status === 'analyzing') {
    if (['inspecting', 'running'].includes(reconnaissanceStatus)) {
      return state(UNDERSTAND, STATUS.SEARCHING_BROWSER_CONTEXT, GATE.NONE, ACTION.WAIT_FOR_BROWSER_CONTEXT, WAITING.SYSTEM);
    }
    return state(UNDERSTAND, STATUS.ANALYZING_REQUIREMENTS, GATE.NONE, ACTION.WAIT_FOR_ANALYSIS, WAITING.SYSTEM);
  }
  if (['inspecting', 'running'].includes(reconnaissanceStatus)) {
    return state(UNDERSTAND, STATUS.SEARCHING_BROWSER_CONTEXT, GATE.NONE, ACTION.WAIT_FOR_BROWSER_CONTEXT, WAITING.SYSTEM);
  }
  return state(UNDERSTAND, STATUS.COLLECTING_CONTEXT, GATE.NEEDS_CONTEXT, ACTION.PROVIDE_CONTEXT, WAITING.USER);
}

function runPassed(run) {
  return ['success', 'pass', 'passed', 'completed'].includes(String(run?.status || '').toLowerCase());
}

function allCasesPromoted(session) {
  const cases = Array.isArray(session?.draftCases) ? session.draftCases : [];
  const promoted = new Set(Array.isArray(session?.promotedDraftCaseIds) ? session.promotedDraftCaseIds.map(String) : []);
  return cases.length > 0 && cases.every(testCase => promoted.has(String(testCase.id)));
}

function projectSession(session, plan, run) {
  if (session?.status === 'completed' || session?.status === 'archived') {
    return state(REUSE, STATUS.COMPLETED, GATE.NONE, ACTION.NONE, WAITING.NONE, {
      outcome: OUTCOME.COMPLETED,
      terminal: true,
    });
  }

  if (run && ['running', 'starting'].includes(String(run.status).toLowerCase())) {
    return state(RUN, STATUS.EXECUTING, GATE.NONE, ACTION.NONE, WAITING.SYSTEM);
  }
  if (run) {
    if (!runPassed(run)) {
      return state(RUN, STATUS.EXECUTION_FAILED, GATE.NEEDS_FAILURE_REVIEW, ACTION.REVIEW_EXECUTION_RESULT, WAITING.USER, {
        outcome: OUTCOME.FAILED,
      });
    }
    if (allCasesPromoted(session)) {
      return state(REUSE, STATUS.REUSABLE, GATE.NONE, ACTION.NONE, WAITING.NONE, {
        outcome: OUTCOME.COMPLETED,
      });
    }
    return state(REUSE, STATUS.READY_FOR_REUSE, GATE.READY_TO_REUSE, ACTION.SAVE_TO_TEST_LIBRARY, WAITING.USER);
  }

  const planStatus = String(plan?.status || '').toLowerCase();
  const preparationStatus = String(plan?.preparationStatus || '').toLowerCase();
  if (plan && ['preparing', 'running'].includes(preparationStatus)) {
    return state(VALIDATE, STATUS.PREFLIGHT_RUNNING, GATE.NONE, ACTION.WAIT_FOR_VALIDATION, WAITING.SYSTEM);
  }
  if (plan && (planStatus === 'failed' || preparationStatus === 'failed')) {
    return state(VALIDATE, STATUS.VALIDATION_REQUIRES_REVIEW, GATE.NEEDS_VALIDATION_REVIEW, ACTION.REVIEW_VALIDATION, WAITING.USER, {
      outcome: OUTCOME.FAILED,
    });
  }
  if (plan && planStatus === 'completed') {
    return state(REUSE, STATUS.READY_FOR_REUSE, GATE.READY_TO_REUSE, ACTION.SAVE_TO_TEST_LIBRARY, WAITING.USER);
  }
  if (plan && (planStatus === 'ready' || preparationStatus === 'ready')) {
    return state(RUN, STATUS.READY_TO_RUN, GATE.READY_TO_RUN, ACTION.RUN_TESTS, WAITING.USER);
  }
  if (session?.planId && !plan) {
    return state(VALIDATE, STATUS.PLAN_STATE_UNKNOWN, GATE.NONE, ACTION.NONE, WAITING.NONE, {
      ambiguities: ['The session references a plan, but no plan snapshot was provided to the projection.'],
    });
  }

  const analysisStatus = String(session?.analysis?.status || session?.analysisStatus || 'not_started');
  const unresolvedGaps = (session?.analysis?.gaps || []).some(gap => gap.blocking !== false && !gap.selectedOptionId);
  if (unresolvedGaps || analysisStatus === 'awaiting_gap_resolution') {
    return state(DECIDE, STATUS.REQUIREMENTS_NEED_INPUT, GATE.NEEDS_REQUIREMENT_DECISION, ACTION.RESOLVE_REQUIREMENT_GAPS, WAITING.USER);
  }
  if (analysisStatus === 'awaiting_layer_selection') {
    return state(DECIDE, STATUS.SELECTING_TESTING_LAYERS, GATE.NONE, ACTION.SELECT_TESTING_LAYERS, WAITING.USER);
  }
  if (['analyzing', 'generating_cases'].includes(analysisStatus)) {
    return state(
      analysisStatus === 'analyzing' ? UNDERSTAND : DECIDE,
      analysisStatus === 'analyzing' ? STATUS.ANALYZING_REQUIREMENTS : STATUS.GENERATING_PROPOSAL,
      GATE.NONE,
      analysisStatus === 'analyzing' ? ACTION.WAIT_FOR_ANALYSIS : ACTION.WAIT_FOR_TEST_CASES,
      WAITING.SYSTEM,
    );
  }
  if (analysisStatus === 'failed') {
    return state(UNDERSTAND, STATUS.FAILED, GATE.NEEDS_FAILURE_REVIEW, ACTION.REVIEW_FAILURE, WAITING.USER, {
      outcome: OUTCOME.FAILED,
    });
  }
  if (Array.isArray(session?.draftCases) && session.draftCases.length) {
    return state(VALIDATE, STATUS.PROPOSAL_READY, GATE.NEEDS_VALIDATION_APPROVAL, ACTION.PREPARE_TEST_PLAN, WAITING.USER);
  }
  return state(UNDERSTAND, STATUS.COLLECTING_CONTEXT, GATE.NEEDS_CONTEXT, ACTION.PROVIDE_CONTEXT, WAITING.USER);
}

/**
 * Projects existing Test Design records into one read-only lifecycle view.
 * Related plan and run snapshots are optional; ambiguity is reported when a
 * session references a plan but the caller does not provide that snapshot.
 */
export function projectTestDesignLifecycle({ intake = null, session = null, plan = null, run = null } = {}) {
  if (!intake && !session) {
    return {
      schemaVersion: 1,
      entity: { type: 'none', id: null },
      ...state(UNDERSTAND, STATUS.INITIAL, GATE.NEEDS_CONTEXT, ACTION.PROVIDE_CONTEXT, WAITING.USER),
      activities: [],
    };
  }
  const useSession = !!session && (!intake || ['converted', 'superseded'].includes(intake.status));
  const projected = useSession ? projectSession(session, plan, run) : projectIntake(intake);
  const entity = useSession
    ? { type: 'session', id: session.id || null }
    : intake ? { type: 'intake', id: intake.id || null } : { type: 'none', id: null };
  return {
    schemaVersion: 1,
    entity,
    ...projected,
    activities: projectActivities({ intake: useSession ? null : intake, session: useSession ? session : null, run }),
  };
}
