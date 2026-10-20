import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import fs from 'fs';
import crypto from 'crypto';
import { EventEmitter } from 'events';
dotenv.config();

import { think, planFeature, generateAllScenarioSteps, fixSteps, recordOutcome, recordHeal, recordFailure } from '../agent.js';
import { runSteps } from '../executor.js';
import { validatePlan } from '../validator.js';
import { saveToMemory, findSimilarPlan, repairMemory } from '../memory.js';
import { loadAllDocs } from '../context.js';
import { captureBrowserContext } from '../browser-context.js';
import { classifyFailure, DECISION_META } from '../failure-classifier.js';
import { guardCheck, IDENTITY_ANCHOR } from '../guard.js';
import { generate as llm, generateOllama as llmOllama, generateStream as llmStream } from '../llm.js';
import { runScenario as runWithRunner } from '../runners/runner-orchestrator.js';
import { decideConversation } from '../conversation-decision.js';
import {
  speakClarification,
  speakPlanReady,
  speakExecutionProposal,
  speakExploreFallback,
  speakDesignPrompt,
  speakResultQuestion,
} from '../conversation-speaker.js';
import { loadApps, getApp } from '../applications/registry.js';
import { loadModulesForApp, parseScenariosFromDoc } from '../applications/module-catalog.js';
import { createWorkspaceStore, pushHistory, resetHistory } from '../workspaces/workspace-store.js';
import { sendWorkspaceState as emitWorkspaceState } from '../workspaces/workspace-service.js';
import { createMainApp } from './create-main-app.js';
import { createDataApp } from './create-data-app.js';
import { send, log, phase, planProgress } from './websocket-events.js';
import {
  buildPlanInput,
  speakExploreDecision,
  enforcePlanScope,
  scenarioKeyId,
  isPlanRemoveRequest,
  isPlanOnlyRequest,
  isPlanAddRequest,
  isPlanRefinementRequest,
  requestedScenarioDescriptors,
  slugify,
  titleCase,
  findDocumentedScenario,
  inferPlanModule,
  createTemporaryScenario,
  addScenarioToPlan,
  removeScenarioFromPlan,
  applyOnlyScenarioScope,
  refineCurrentPlan,
  speakPlanRefined,
} from '../planning/plan-refinement.js';
import { waitForHealAnswer, waitForApiConsoleClosed } from '../execution/execution-waits.js';
import {
  captureLiveDom,
  buildHealContext as buildHealCtx,
  splicePlan,
  computeDiff,
} from '../execution/healing-service.js';
import {
  createSpecialistSuite,
  runnerAppliesToScenario,
  reportFromRunnerResults,
} from '../execution/specialist-suite.js';
import { createSessionHandler } from '../websocket-handlers/session-handler.js';
import { createWorkspaceHandler } from '../websocket-handlers/workspace-handler.js';
import { createPlanHandlers } from '../websocket-handlers/plan-handler.js';
import { createUiTestRepository } from '../ui-testing/repository.js';
import { createFeatureSessionService } from '../ui-testing/feature-session-service.js';
import { createIntakeCertificationService } from '../ui-testing/certification-service.js';
import {
  projectTestDesignActivity,
  projectTestDesignActivityEvent,
} from '../ui-testing/test-design-activity.js';
import { createTestDesignCommentaryService } from '../ui-testing/test-design-commentary.js';
import { createIntakePreflightService } from '../ui-testing/preflight-service.js';
import { createPostApprovalAutoRunService } from '../ui-testing/post-approval-auto-run.js';
import { createBrowserReconnaissanceService } from '../ui-testing/browser-reconnaissance.js';
import { createTestEnvironmentAdapterRegistry } from '../applications/test-environment-adapters.js';
import { createExecutionLeaseManager } from '../execution/execution-lease.js';
import { createExplanationService } from '../explanations/explanation-service.js';
import { createExplanationHandler } from '../websocket-handlers/explanation-handler.js';
import { createQualityService } from '../quality/quality-service.js';
import { createHelpService } from '../knowledge/help-service.js';
import { routeAssistantMessage } from '../assistant/assistant-router.js';
import {
  STEP_GROUNDING_VERSION,
  buildReadOnlyGroundedPlan,
  normalizeGroundedPlanState,
  preparationContextHash,
  resolveScenarioUrl,
  validatePlanGrounding,
} from '../ui-testing/step-grounding.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const uiTestRepository = createUiTestRepository({ root: ROOT });
const executionLeases = createExecutionLeaseManager();
const testEnvironmentAdapters = createTestEnvironmentAdapterRegistry();
const testDesignCommentaryService = createTestDesignCommentaryService({ generate: llm });
const reconnaissanceService = createBrowserReconnaissanceService({
  adapterRegistry: testEnvironmentAdapters,
  getApplication: appId => getApp(appId),
});

async function prepareIntakePlans({ appId, intake, selectedCases, context, runtime = {} }) {
  const targetApp = getApp(appId);
  const featureId = intake.featureTarget?.id || slugify(intake.featureTarget?.name || intake.title);
  const preparedPlans = new Array(selectedCases.length);
  const domByRoute = new Map();
  let nextIndex = 0;
  let completedCount = 0;
  const concurrency = Math.min(3, selectedCases.length);

  async function prepareCase(index) {
    const testCase = selectedCases[index];
    runtime.onProgress?.({ index, total: selectedCases.length, completedCount, testCase, status: 'preparing' });
    const definitionHash = crypto.createHash('sha256').update(JSON.stringify(testCase)).digest('hex');
    const scenario = {
      id: testCase.id,
      module: featureId,
      name: testCase.title,
      description: testCase.objective,
      objective: testCase.objective,
      preconditions: testCase.preconditions || [],
      testDataRows: testCase.testDataRows || [],
      expectedResults: testCase.expectedResults || [],
      temporary: true,
      sessionDraft: true,
      definitionHash,
    };
    const targetRoute = testCase.route || null;
    const resolvedRoute = targetRoute || resolveScenarioUrl(context, targetApp.baseUrl);
    const routeSnapshot = (intake.reconnaissance?.routes || []).find(route => {
      if (!route.ok || !route.domSnapshot) return false;
      if (!resolvedRoute) return false;
      try {
        return new URL(route.requestedUrl).pathname === new URL(resolvedRoute, targetApp.baseUrl).pathname;
      } catch {
        return route.requestedUrl === resolvedRoute;
      }
    })?.domSnapshot || null;
    let browserContext = routeSnapshot ? routeSnapshot.slice(0, 50000) : null;
    if (!browserContext) {
      const routeKey = resolvedRoute || targetApp.baseUrl;
      if (!domByRoute.has(routeKey)) {
        domByRoute.set(routeKey, captureBrowserContext(routeKey).catch(() => ''));
      }
      browserContext = (await domByRoute.get(routeKey)).slice(0, 50000);
    }
    const prepared = await getPlan(scenario, targetApp, runtime.ws || null, {
      allowMemorySave: false,
      definitionHash,
      docContext: context,
      strictGrounding: true,
      targetUrl: targetRoute,
      browserContext,
      validationFeedback: runtime.validationFeedback || '',
    });
    preparedPlans[index] = { ...prepared, draftCaseId: testCase.id };
    completedCount += 1;
    runtime.onProgress?.({
      index,
      total: selectedCases.length,
      completedCount,
      testCase,
      status: 'ready',
    });
  }

  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= selectedCases.length) return;
      await prepareCase(index);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return preparedPlans;
}

async function executeIntakePlan({ appId, intakeId, testCase, plan, cycle = 0, finalSweep = false, attempt = 0, preflight = false }) {
  const targetApp = getApp(appId);
  const evidenceDir = path.join(
    uiTestRepository.appDir(appId),
    'artifacts',
    String(intakeId).replace(/[^a-z0-9_-]/gi, '_'),
    preflight ? 'preflight' : 'certification',
  );
  fs.mkdirSync(evidenceDir, { recursive: true });
  const prefix = `${String(testCase.id).replace(/[^a-z0-9_-]/gi, '_')}-c${cycle}-a${attempt}-${Date.now()}`;
  const screenshotPath = path.join(evidenceDir, `${prefix}.png`);
  const tracePath = path.join(evidenceDir, `${prefix}.zip`);
  const browser = await launchChromium({ headless: true });
  const startedAt = Date.now();
  let liveDom = null;
  let liveUrl = null;
  try {
    const finalPlan = injectUrl(plan, targetApp.baseUrl);
    const result = await runSteps(finalPlan.steps, {
      browser,
      baseUrl: targetApp.baseUrl,
      screenshotPath,
      tracePath,
      onFail: async page => {
        liveUrl = page.url();
        liveDom = await captureLiveDom(page);
      },
    });
    return {
      result,
      liveDom,
      liveUrl,
      durationMs: Date.now() - startedAt,
      evidence: {
        screenshotPath: result.evidence?.screenshotPath || null,
        tracePath: result.evidence?.tracePath || null,
        preflight: !!preflight,
        finalSweep: !!finalSweep,
      },
    };
  } finally {
    await browser.close();
  }
}

async function repairIntakePlan({
  appId,
  intakeId,
  testCase,
  plan,
  execution,
  failedStepResult,
  failedIndex,
}) {
  const targetApp = getApp(appId);
  const intakeContext = featureSessionService.getIntakeContext(appId, intakeId);
  const healContext = buildHealCtx(plan, execution.result, failedStepResult, execution.liveDom);
  const fixedRaw = await fixSteps(plan, execution.result?.error || failedStepResult?.error || '', '', healContext);
  const fixedPlan = splicePlan(plan, fixedRaw, failedIndex);
  const groundedPlan = normalizeGroundedPlanState(injectUrl(fixedPlan, targetApp.baseUrl), {
    targetUrl: testCase.route || resolveScenarioUrl(intakeContext, targetApp.baseUrl),
    expectedResults: testCase.expectedResults || [],
    browserContext: execution.liveDom || '',
  });
  validatePlan(groundedPlan);
  validatePlanGrounding(groundedPlan, {
    applicationBaseUrl: targetApp.baseUrl,
    targetUrl: testCase.route || resolveScenarioUrl(intakeContext, targetApp.baseUrl),
    docContent: intakeContext,
    browserContext: execution.liveDom || '',
    expectedResults: testCase.expectedResults || [],
  });
  return {
    plan: groundedPlan,
    diff: computeDiff(plan.steps || [], groundedPlan.steps || []),
    llmUsed: true,
  };
}

const automaticExecutionChannels = new Map();

const certificationService = createIntakeCertificationService({
  repository: uiTestRepository,
  preparePlans: prepareIntakePlans,
  executionLeases,
  adapterRegistry: testEnvironmentAdapters,
  getApplication: appId => getApp(appId),
  classifyFailure,
  onEvent: event => broadcastCertificationEvent(event),
  onCompleted: ({ appId, session, plan }) => startApprovedDesignRun(appId, session, plan),
  onCompletedError: ({ appId, session, plan, error }) => reportPostApprovalAutoRunFailure(appId, session, plan, error),
  executePlan: executeIntakePlan,
  repairPlan: repairIntakePlan,
});

const preflightService = createIntakePreflightService({
  repository: uiTestRepository,
  preparePlans: prepareIntakePlans,
  executePlan: executeIntakePlan,
  repairPlan: repairIntakePlan,
  classifyFailure,
  adapterRegistry: testEnvironmentAdapters,
  getApplication: appId => getApp(appId),
  executionLeases,
  onEvent: event => broadcastCertificationEvent(event),
});

const featureSessionService = createFeatureSessionService({
  repository: uiTestRepository,
  generate: llmOllama,
  reviewGenerate: llmOllama,
  generateStream: llmStream,
  certificationService,
  reconnaissanceService,
  preflightService,
  getApplication: appId => getApp(appId),
  onIntakeApproved: ({ appId, session, plan }) => startApprovedDesignRun(appId, session, plan),
  onActivity: ({ appId, intakeId, ...data }) => broadcastCertificationEvent({
    appId,
    intakeId,
    type: 'activity',
    data,
  }),
});
const explanationService = createExplanationService({ repository: uiTestRepository });
const qualityService = createQualityService({ repository: uiTestRepository });
const helpService = createHelpService({
  root: ROOT,
  repository: uiTestRepository,
  qualityService,
  loadDocs: loadAllDocs,
});

async function launchChromium(options) {
  const { chromium } = await import('playwright');
  return chromium.launch(options);
}

for (const configuredApp of loadApps()) {
  uiTestRepository.migrateApplication(configuredApp, loadAllDocs(configuredApp.docsDir), findSimilarPlan);
  uiTestRepository.interruptActiveCertifications(configuredApp.id);
  uiTestRepository.interruptActiveAutoRuns(configuredApp.id);
}

// ── Per-connection state ──────────────────────────────────────────────────────
const workspaceStore = createWorkspaceStore();
const { getState, getWorkspace, getActiveContext } = workspaceStore;

function sendWorkspaceState(ws, st, app = getCurrentApp(st)) {
  hydrateWorkspaceExecution(app.id, getWorkspace(st, app.id));
  emitWorkspaceState(send, ws, st, app, getWorkspace);
}

function getCurrentApp(st) {
  return getApp(st.currentAppId || loadApps()[0]?.id);
}

const sessionHandler = createSessionHandler({
  workspaceStore,
  getActiveContext,
  loadApps,
  loadModulesForApp,
  sendWorkspaceState,
  send,
});

const workspaceHandler = createWorkspaceHandler({
  getApp,
  getWorkspace,
  loadModulesForApp,
  sendWorkspaceState,
  send,
});

const planHandlers = createPlanHandlers({
  loadAllDocs,
  loadModulesForApp,
  appendScenarioToDocs: (...args) => appendScenarioToDocs(...args),
  saveToMemory,
  pushHistory,
  send,
  planRefinement: {
    addScenarioToPlan,
    createTemporaryScenario,
    findDocumentedScenario,
    inferPlanModule,
    removeScenarioFromPlan,
    requestedScenarioDescriptors,
    slugify,
    speakPlanRefined,
    titleCase,
  },
});

const explanationHandler = createExplanationHandler({ explanationService, send, guardCheck });

const commandHandlers = new Map([
  ['session_init', sessionHandler],
  ['set_app', workspaceHandler],
  ['edit_plan', planHandlers.editPlan],
  ['save_temp_scenario', planHandlers.saveTemporaryScenario],
  ['explain_context', explanationHandler],
]);

// ── Express ───────────────────────────────────────────────────────────────────
const app = createMainApp({ root: ROOT, uiTestRepository, featureSessionService, qualityService });
const server = createServer(app);
const wss = new WebSocketServer({ server });

function applicationClients(appId) {
  return [...wss.clients].filter(client => {
    try {
      return getActiveContext(getState(client)).app.id === appId;
    } catch {
      return false;
    }
  });
}

function persistedRunState(run) {
  if (!run) return null;
  return {
    id: run.id,
    appId: run.appId,
    planId: run.planId || null,
    planName: run.planName || 'UI test plan',
    status: run.status,
    completed: Number(run.summary?.total) || (run.results || []).length,
    total: Number(run.summary?.total) || (run.planSnapshot?.items || []).length,
    startedAt: run.startedAt || run.createdAt || null,
    completedAt: run.completedAt || null,
    durationMs: Number(run.durationMs) || 0,
    summary: run.summary || null,
    executionMode: run.executionMode || 'user_explicit',
  };
}

function persistedRunReport(run) {
  if (!run) return null;
  return {
    type: 'plan',
    status: run.status,
    runId: run.id,
    uiPlanId: run.planId || null,
    startedAt: run.startedAt || run.createdAt || null,
    completedAt: run.completedAt || null,
    durationMs: Number(run.durationMs) || 0,
    healCount: Number(run.healingSummary?.total) || 0,
    summary: run.summary || null,
    scenarios: run.results || [],
  };
}

function hydrateWorkspaceExecution(appId, workspace) {
  const runs = uiTestRepository.listRuns(appId, { limit: 25 });
  const active = runs.find(run => ['starting', 'running'].includes(String(run.status || '').toLowerCase()));
  if (active) {
    workspace.activeRun = persistedRunState(active);
    return;
  }
  if (workspace.activeRun && ['starting', 'running'].includes(String(workspace.activeRun.status || '').toLowerCase())) {
    const persisted = runs.find(run => run.id === workspace.activeRun.id);
    if (persisted) workspace.activeRun = persistedRunState(persisted);
  }
  const latest = runs[0];
  if (latest && !['starting', 'running'].includes(String(latest.status || '').toLowerCase())) {
    workspace.lastRun = persistedRunReport(latest);
    if (!workspace.activeRun || workspace.activeRun.id === latest.id) {
      workspace.activeRun = persistedRunState(latest);
    }
  }
}

function designIntakeActivityLabel(data = {}) {
  const total = Number(data.totalCases) || 0;
  const completed = Number(data.completedCases) || 0;
  const current = total ? Math.min(total, completed + 1) : 0;
  const progress = (verb, fallback) => total ? `${verb} ${current} of ${total}` : fallback;
  return data.label || {
    reading_files: 'Reading uploaded files',
    understanding_requirements: 'Understanding requirements',
    inspecting_application: 'Inspecting the application',
    checking_requirements: 'Checking requirement gaps',
    generating_cases: 'Generating test cases',
    reviewing_test_design: 'Reviewing proposed test coverage',
    test_design_review_completed: 'Test design review completed',
    test_design_review_unavailable: 'Test design review unavailable',
    preparing: progress('Preparing test', 'Compiling browser steps'),
    preparing_preflight: progress('Preparing test', 'Compiling browser steps'),
    prepared: 'Browser steps prepared',
    preflighting: progress('Running preflight', 'Running sandbox preflight'),
    running_preflight: progress('Running preflight', 'Running sandbox preflight'),
    repairing: 'Reviewing automation evidence',
    repairing_preflight: 'Reviewing automation evidence',
    retrying_preflight_case: data.caseTitle ? `Retrying ${data.caseTitle}` : 'Retrying test case',
    final_sweep: progress('Verifying test', 'Running final verification'),
    running: progress('Certifying test', 'Running certification'),
    awaiting_repair_review: 'Reviewing automation evidence',
    converting: 'Creating Test Design',
    completed: 'Test Design ready',
    preflight_passed: 'Test cases ready for approval',
  }[data.phase] || data.message || 'Updating Test Design';
}

function testDesignSessionContext(appId, sessionId, runOverride = null) {
  const session = uiTestRepository.getSession(appId, sessionId);
  if (!session) return null;
  const plan = session.planId ? uiTestRepository.getPlan(appId, session.planId) : null;
  const runId = session.planId
    ? runOverride?.id || session.initialAutoRun?.runId || session.runIds?.at(-1) || null
    : null;
  const candidateRun = runOverride || (runId ? uiTestRepository.getRun(appId, runId) : null);
  const run = candidateRun?.planId === session.planId ? candidateRun : null;
  return { session, plan, run };
}

function testDesignIntakePayload(appId, intake, event = null) {
  if (!intake) return intake;
  return {
    ...intake,
    activityTimeline: event
      ? projectTestDesignActivityEvent({ intake, event })
      : projectTestDesignActivity({ intake }),
  };
}

function sendDesignIntakeState(client, appId, intake, extra = {}) {
  if (!intake) return;
  send(client, 'design_intake_state', {
    ...testDesignIntakePayload(appId, intake),
    artifacts: uiTestRepository.listArtifacts(appId, intake.id),
    ...extra,
  });
}

function testDesignSessionPayload(appId, session, { plan = null, run = null } = {}) {
  if (!session) return session;
  const resolvedPlan = plan || (session.planId ? uiTestRepository.getPlan(appId, session.planId) : null);
  const runId = session.planId
    ? run?.id || session.initialAutoRun?.runId || session.runIds?.at(-1) || null
    : null;
  const candidateRun = run || (runId ? uiTestRepository.getRun(appId, runId) : null);
  const resolvedRun = candidateRun?.planId === session.planId ? candidateRun : null;
  return {
    ...session,
    activityTimeline: projectTestDesignActivity({ session, plan: resolvedPlan, run: resolvedRun }),
  };
}

function sendFeatureSessionState(client, appId, session) {
  if (!session) return;
  send(client, 'feature_session_state', {
    ...testDesignSessionPayload(appId, session),
    artifacts: uiTestRepository.listArtifacts(appId, session.id),
  });
}

function emitTestDesignActivity(clients, timeline) {
  if (!timeline?.entity?.id) return;
  for (const client of clients) send(client, 'test_design_activity', timeline);
}

async function publishSemanticTestDesignCommentary(appId, intakeId, event, recipients) {
  const intake = uiTestRepository.getIntake(appId, intakeId);
  const commentary = await testDesignCommentaryService.describe({ intake, event });
  if (!commentary) return;
  const enrichedEvent = {
    ...event,
    semanticMoment: commentary.semanticMoment,
    commentary: {
      kind: commentary.semanticMoment,
      message: commentary.message,
      evidence: commentary.evidence,
      llmUsed: commentary.llmUsed,
      surfaceInChat: commentary.surfaceInChat,
    },
  };
  const latest = uiTestRepository.getIntake(appId, intakeId);
  if (!latest) return;
  emitTestDesignActivity(recipients, projectTestDesignActivityEvent({ intake: latest, event: enrichedEvent }));
  if (!commentary.surfaceInChat) return;
  const messageId = [
    'test-design-commentary',
    intakeId,
    commentary.semanticMoment,
    event.caseId || 'intake',
    event.recoveryDecision || event.phase || 'event',
  ].join(':');
  recipients.forEach(client => send(client, 'chat_reply', {
    text: commentary.message,
    intent: 'INTAKE_ACTIVITY',
    designIntakeId: intakeId,
    messageId,
    technicalDetails: commentary.evidence?.packet
      ? JSON.stringify(commentary.evidence.packet, null, 2)
      : null,
  }));
}

function sendDesignIntakeActivity(client, appId, intakeId, event) {
  const intake = uiTestRepository.getIntake(appId, intakeId);
  const label = designIntakeActivityLabel(event);
  send(client, 'design_intake_activity', {
    intakeId,
    ...event,
    label,
    persistent: event.persistent === true,
  });
  if (intake) emitTestDesignActivity(
    [client],
    projectTestDesignActivityEvent({ intake, event: { ...event, label } }),
  );
}

function broadcastSessionActivity(appId, sessionId, run = null) {
  const context = testDesignSessionContext(appId, sessionId, run);
  if (!context) return;
  emitTestDesignActivity(
    applicationClients(appId),
    projectTestDesignActivity(context),
  );
}

function createAssistantStream(ws, metadata = {}) {
  const streamId = crypto.randomUUID();
  send(ws, 'assistant_stream_start', {
    streamId,
    messageId: metadata.messageId || null,
    contextKey: metadata.contextKey || null,
    intent: metadata.intent || null,
    source: metadata.source || 'model',
  });
  return {
    delta(text) {
      if (!text) return;
      send(ws, 'assistant_stream_delta', { streamId, delta: String(text) });
    },
    reset() {
      send(ws, 'assistant_stream_reset', { streamId });
    },
    end(data = {}) {
      send(ws, 'assistant_stream_end', {
        streamId,
        messageId: data.messageId || metadata.messageId || null,
        text: data.text || '',
        intent: data.intent || metadata.intent || null,
      });
    },
  };
}

function broadcastCertificationEvent({ appId, intakeId, type, data }) {
  const recipients = applicationClients(appId);
  const intake = uiTestRepository.getIntake(appId, intakeId);
  if (!intake) return;
  const withArtifacts = {
    ...testDesignIntakePayload(appId, intake),
    artifacts: uiTestRepository.listArtifacts(appId, intake.id),
  };
  if (type === 'activity') {
    const label = designIntakeActivityLabel(data);
    recipients.forEach(client => send(client, 'design_intake_activity', {
      intakeId,
      ...data,
      label,
      persistent: data.persistent === true,
    }));
    emitTestDesignActivity(
      recipients,
      projectTestDesignActivityEvent({ intake, event: { ...data, label } }),
    );
    if (!data.suppressSemanticCommentary) {
      void publishSemanticTestDesignCommentary(
        appId,
        intakeId,
        { ...data, label },
        recipients,
      ).catch(error => console.warn(`[test-design-commentary] ${error.message}`));
    }
    return;
  }
  if (type === 'result' && data.status === 'completed' && data.session) {
    const { preparedPlan, ...session } = data.session;
    const convertedPlan = data.plan || preparedPlan || null;
    recipients.forEach(client => {
      send(client, 'design_intake_state', {
        ...withArtifacts,
        convertedPlan,
        convertedSession: {
          ...testDesignSessionPayload(appId, session, { plan: convertedPlan }),
          artifacts: uiTestRepository.listArtifacts(appId, session.id),
        },
      });
      send(client, 'feature_session_state', {
        ...testDesignSessionPayload(appId, session, { plan: convertedPlan }),
        artifacts: uiTestRepository.listArtifacts(appId, session.id),
        preparedPlan: convertedPlan,
        openStage: 'plan',
      });
      send(client, 'design_intake_certification_result', {
        intakeId,
        certificationId: data.certificationId,
        status: 'completed',
        sessionId: session.id,
        planId: convertedPlan?.id || null,
      });
    });
    const projectedSession = testDesignSessionPayload(appId, session, { plan: convertedPlan });
    emitTestDesignActivity(recipients, projectedSession.activityTimeline);
    return;
  }
  recipients.forEach(client => {
    send(client, 'design_intake_state', withArtifacts);
    if (type === 'result') {
      send(client, 'design_intake_certification_result', {
        intakeId,
        ...data,
      });
    }
  });
}

function layerLabel(type) {
  return ({
    API: 'API checks',
    DATA_VALIDATION: 'data validation',
    UI: 'UI testing',
    PERFORMANCE: 'performance testing',
  })[type] || String(type || 'testing').replace(/_/g, ' ').toLowerCase();
}

function summarizePlanForChat(plan) {
  return speakPlanReady(plan);
}

function appendScenarioToDocs(docsDir, scenario) {
  const file = path.join(process.cwd(), docsDir || './docs', `${scenario.module}.md`);
  if (!fs.existsSync(file)) throw new Error(`No docs file found for module "${scenario.module}".`);
  let content = fs.readFileSync(file, 'utf8');
  const line = `- ${scenario.id}: ${scenario.description || scenario.name || scenario.id}`;
  const section = content.match(/##\s*Test Scenarios\s*\n([\s\S]*?)(?=\n##|$)/i);
  if (section) {
    if (new RegExp(`[-*]\\s*${scenario.id}\\s*:`, 'i').test(section[1])) return false;
    const insertAt = section.index + section[0].length;
    const needsNewline = content[insertAt - 1] === '\n' ? '' : '\n';
    content = content.slice(0, insertAt) + needsNewline + line + '\n' + content.slice(insertAt);
  } else {
    content = content.replace(/\s*$/, '') + `\n\n## Test Scenarios\n${line}\n`;
  }
  fs.writeFileSync(file, content);
  return true;
}

function buildPlanFromTemporaryScenario(scenario, app) {
  const steps = Array.isArray(scenario.steps) && scenario.steps.length
    ? scenario.steps
    : [
        { action: 'navigate', value: '/testapp' },
        { action: 'click', selector: '#login-btn' },
        { action: 'expect', selector: '#error' },
      ];
  return {
    module: scenario.module,
    scenario: scenario.id,
    name: scenario.name,
    description: scenario.description,
    steps: injectUrl({ steps }, app.baseUrl).steps,
  };
}

function maybePromptTemporaryScenarioSave(ws, st, rpt) {
  const passed = (rpt.scenarios || []).filter(r =>
    r.scenario?.temporary && !r.scenario?.sessionDraft &&
    (r.result?.status === 'success' || r.result?.status === 'pass')
  );
  if (!passed.length) return;

  st.pendingScenarioSaves = passed.map(r => {
    const key = scenarioKeyId(r.layer || 'UI', r.scenario);
    return {
      scenario: r.scenario,
      plan: st.temporaryScenarioPlans?.[key] || buildPlanFromTemporaryScenario(r.scenario, st.currentApp),
    };
  });

  const names = st.pendingScenarioSaves.map(p => p.scenario.name || p.scenario.id).join(', ');
  send(ws, 'temp_scenario_save_prompt', { scenarios: st.pendingScenarioSaves.map(p => p.scenario) });
  send(ws, 'chat_reply', {
    text: `The temporary scenario **${names}** passed. Save it to the module docs and reusable memory, or keep it only for this session?`,
    intent: 'TEMP_SAVE',
  });
}

async function requestApiConsoleCloseBeforeContinue(ws, scenario, remaining) {
  send(ws, 'api_console_continue_required', {
    scenario,
    remaining,
    text: `Close the API console to continue ${remaining} remaining API scenario${remaining === 1 ? '' : 's'}.`,
  });
  log(ws, `Waiting for API console to close before continuing ${remaining} remaining scenario${remaining === 1 ? '' : 's'}.`, 'info');
  try {
    await waitForApiConsoleClosed(ws);
  } catch {
    log(ws, 'API console close wait timed out. Continuing the run.', 'warn');
  }
}

const runSpecialistSuite = createSpecialistSuite({
  runWithRunner,
  send,
  log,
  phase,
  requestApiConsoleCloseBeforeContinue,
});

function injectUrl(plan, baseUrl) {
  if (!baseUrl || !plan?.steps) return plan;
  let application;
  try { application = new URL(baseUrl); } catch { return plan; }
  const navActions = new Set(['navigate', 'goto', 'navigateto']);
  return {
    ...plan,
    steps: plan.steps.map(s => {
      const action = String(s.action || '').toLowerCase().replace(/[_\s-]/g, '');
      const value = s.value || s.url || s.target || s.href;
      if (!navActions.has(action) || !value) return s;
      let target;
      try { target = new URL(String(value), `${application.origin}/`); } catch { return s; }
      return { ...s, action: 'navigate', value: `${application.origin}${target.pathname}${target.search}${target.hash}` };
    }),
  };
}

function actionablePlanValidationFeedback(error) {
  const message = String(error?.message || error || 'Generated steps were invalid.');
  if (/assertText.*empty value/i.test(message)) {
    return `${message}. assertText can only verify non-empty documented text. Replace it with an assertText using an exact expected message, heading, count, or status from the requirements, or use expect with a grounded selector to verify visibility. Do not use assertText to verify an empty input.`;
  }
  return message;
}

// ── Get or generate plan ──────────────────────────────────────────────────────
// ws is optional — when provided, logs generation progress to the execution panel
async function getPlan(scenario, app, ws = null, options = {}) {
  const allowMemorySave = options.allowMemorySave !== false && !scenario?.temporary;
  const strictGrounding = options.strictGrounding === true || scenario?.sessionDraft === true;
  const logGen = (text, level = 'info') => {
    console.log(`[getPlan] ${text}`);
    if (ws) send(ws, 'log', { text, level });
  };

  if (Array.isArray(scenario?.preparedSteps) && scenario.preparedSteps.length) {
    if (scenario.sessionDraft && Number(scenario.groundingVersion || 0) < STEP_GROUNDING_VERSION) {
      throw new Error(`Prepared steps for "${scenario.name}" use outdated page grounding. Prepare the plan again.`);
    }
    const prepared = injectUrl({
      id: scenario.id,
      module: scenario.module,
      scenario: scenario.id,
      testCaseId: scenario.testCaseId,
      version: scenario.version,
      definitionHash: scenario.definitionHash,
      groundingVersion: scenario.groundingVersion || null,
      preparationContextHash: scenario.preparationContextHash || null,
      steps: scenario.preparedSteps,
    }, app.baseUrl);
    validatePlan(prepared);
    logGen(`Using reviewed plan steps: ${prepared.module}/${prepared.scenario} (${prepared.steps.length} steps)`, 'success');
    return prepared;
  }

  if (scenario?.temporary && Array.isArray(scenario.steps) && scenario.steps.length) {
    const plan = buildPlanFromTemporaryScenario(scenario, app);
    validatePlan(plan);
    logGen(`Prepared temporary plan: ${plan.module}/${plan.scenario} (${plan.steps.length} steps)`, 'info');
    return plan;
  }

  // 1. Memory cache — fast path
  const cached = allowMemorySave ? findSimilarPlan(app.id, scenario.module, scenario.id) : null;
  if (cached && (!options.definitionHash || !cached.definitionHash || cached.definitionHash === options.definitionHash)) {
    try {
      validatePlan(cached);
      logGen(`Cache hit: ${scenario.module}/${scenario.id} (${cached.steps?.length} steps)`, 'success');
      return cached;
    } catch (error) {
      logGen(`Cached steps are no longer valid (${error.message}); preparing a strict replacement.`, 'warn');
    }
  }

  // 2. Not cached — generate via LLM
  logGen(`No cached plan for "${scenario.name}" — generating via LLM...`, 'warn');
  if (ws) send(ws, 'log', { text: 'Loading documentation context...', level: 'info' });

  const docs    = loadAllDocs(app.docsDir);
  const docCtx  = options.docContext || docs.find(d => d.name === scenario.module)?.content || '';
  const scenarioBaseUrl = options.targetUrl || resolveScenarioUrl(docCtx, app.baseUrl);

  if (ws) send(ws, 'log', { text: 'Capturing live browser DOM...', level: 'info' });
  const browserCtx = options.browserContext
    || await captureBrowserContext(scenarioBaseUrl).catch(() => '');

  const deterministicPlan = buildReadOnlyGroundedPlan({
    scenario,
    targetUrl: scenarioBaseUrl,
    browserContext: browserCtx,
  });
  if (deterministicPlan) {
    const plan = {
      ...deterministicPlan,
      testCaseId: options.testCaseId || scenario.testCaseId || null,
      version: options.version || scenario.version || null,
      definitionHash: options.definitionHash || scenario.definitionHash || null,
      groundingVersion: STEP_GROUNDING_VERSION,
      preparationContextHash: preparationContextHash({
        definitionHash: options.definitionHash || scenario.definitionHash || null,
        targetUrl: scenarioBaseUrl,
        docContent: docCtx,
      }),
    };
    validatePlan(plan);
    validatePlanGrounding(plan, {
      applicationBaseUrl: app.baseUrl,
      targetUrl: scenarioBaseUrl,
      docContent: docCtx,
      browserContext: browserCtx,
      expectedResults: scenario.expectedResults || [],
    });
    if (allowMemorySave) saveToMemory(app.id, plan);
    logGen(`Prepared deterministic read-only plan: ${plan.module}/${plan.scenario} (${plan.steps.length} steps)`, 'success');
    return plan;
  }

  if (ws) send(ws, 'log', { text: 'Asking LLM to generate test steps...', level: 'info' });

  let plan = null;
  let validationFeedback = options.validationFeedback || '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let batch;
    try {
      batch = await generateAllScenarioSteps(
        [scenario],
        docCtx,
        browserCtx,
        scenarioBaseUrl,
        validationFeedback,
        { strictGrounding },
      );
    } catch (error) {
      validationFeedback = actionablePlanValidationFeedback(error);
      if (attempt === 0) {
        logGen('Generated steps were malformed; retrying with strict validation feedback.', 'warn');
        continue;
      }
      break;
    }
    plan = normalizeGroundedPlanState(injectUrl(batch[0], app.baseUrl), {
      targetUrl: scenarioBaseUrl,
      expectedResults: scenario.expectedResults || [],
      browserContext: browserCtx,
    });
    if (!plan || !plan.steps?.length) {
      validationFeedback = `The result had no steps for ${scenario.name}.`;
      continue;
    }
    plan.module = scenario.module || plan.module;
    plan.scenario = scenario.id || plan.scenario || plan.id;
    plan.id = scenario.id || plan.id || plan.scenario;
    plan.testCaseId = options.testCaseId || scenario.testCaseId || null;
    plan.version = options.version || scenario.version || null;
    plan.definitionHash = options.definitionHash || scenario.definitionHash || null;
    plan.groundingVersion = STEP_GROUNDING_VERSION;
    plan.preparationContextHash = preparationContextHash({
      definitionHash: plan.definitionHash,
      targetUrl: scenarioBaseUrl,
      docContent: docCtx,
    });
    try {
      validatePlan(plan);
      validatePlanGrounding(plan, {
        applicationBaseUrl: app.baseUrl,
        targetUrl: scenarioBaseUrl,
        docContent: docCtx,
        browserContext: browserCtx,
        expectedResults: scenario.expectedResults || [],
      });
      validationFeedback = '';
      break;
    } catch (error) {
      validationFeedback = actionablePlanValidationFeedback(error);
      plan = null;
      if (attempt === 0) logGen(`Generated steps failed validation (${validationFeedback}); retrying with grounded feedback.`, 'warn');
    }
  }
  if (!plan) throw new Error(`Could not prepare valid steps for "${scenario.name}": ${validationFeedback}`);
  if (allowMemorySave) {
    saveToMemory(app.id, plan);
    logGen(`Generated & cached: ${plan.module}/${plan.scenario} (${plan.steps.length} steps)`, 'success');
  } else {
    logGen(`Generated temporary plan: ${plan.module}/${plan.scenario} (${plan.steps.length} steps)`, 'info');
  }
  return plan;
}

function uiPlanToExecutionPlan(plan) {
  return {
    feature: plan.name,
    risk: plan.containsDrafts ? 'medium' : 'low',
    risk_reason: plan.containsDrafts ? 'This plan contains Draft or Review Required test cases.' : 'All selected test-case versions are verified.',
    ui_only: true,
    uiPlanId: plan.id,
    featureSessionId: plan.featureSessionId || null,
    preparationStatus: plan.preparationStatus,
    layers: [{
      type: 'UI',
      reason: 'Execute the exact test cases selected from the UI Test Library.',
      runner: 'ui',
      depends_on: null,
      scenarios: plan.items.map(item => ({
        id: item.scenarioId,
        name: item.title,
        module: item.featureId,
        description: item.objective,
        testCaseId: item.testCaseId,
        version: item.version,
        definitionHash: item.definitionHash,
        preparedSteps: item.steps,
        groundingVersion: item.groundingVersion || null,
        preparationContextHash: item.preparationContextHash || null,
        status: item.status,
        autoAdded: item.autoAdded,
        draftCaseId: item.draftCaseId || null,
        temporary: plan.source === 'feature_session' && !item.testCaseId,
        sessionDraft: plan.source === 'feature_session' && !item.testCaseId,
      })),
    }],
    recommended_order: ['UI'],
  };
}

function recordRuntimeRecoveryAttempt(appId, ownerId, attempt) {
  if (!ownerId) return null;
  try {
    return uiTestRepository.addRecoveryAttempt(appId, ownerId, attempt);
  } catch {
    return null;
  }
}

// ── Execute one scenario ──────────────────────────────────────────────────────
async function executeScenario(ws, plan, scenario, baseUrl, browser, appId = 'default', options = {}) {
  const allowMemorySave = options.allowMemorySave !== false && !scenario?.temporary;
  const finalPlan = injectUrl(plan, baseUrl);
  send(ws, 'execution_plan', { ...finalPlan, scenarioId: scenario.id });
  let liveDom = null, liveUrl = null;

  let result = await runSteps(finalPlan.steps, {
    browser, baseUrl,
    onStep:  (i, s, st) => send(ws, 'step', { index: i, step: s, status: st }),
    onLog:   (t, l) => log(ws, t, l),
    onFail:  async (page) => { try { liveUrl = page.url(); liveDom = await captureLiveDom(page); log(ws, `DOM captured: ${liveUrl}`, 'info'); } catch {} },
  });

  let healCount = 0, healMeta = null;

  if (result.status === 'failed') {
    phase(ws, '── Analysing failure ──');
      const initialError = result.error;
      const failedSR = (result.results||[]).find(r => r.status === 'failed') || null;
    const fi = failedSR ? result.results.indexOf(failedSR) : -1;
    const clf = classifyFailure(
      failedSR?.step,
      result.error,
      result.results,
      { unverifiedPlan: !!scenario?.sessionDraft, liveDom },
    );
    log(ws, `Failure: ${clf.type} — ${clf.reason}`, 'warn');

    if (!liveDom && DECISION_META[clf.decision].canHeal) {
      try { liveDom = await captureBrowserContext(liveUrl || baseUrl); } catch {}
    }
    const candidates = (liveDom || '').split('\n')
      .filter(l => /^\s+(button|input|\[type=submit\]|\[role=button\])/.test(l))
      .map(l => l.trim()).slice(0, 6);

    send(ws, 'heal_prompt', {
      error: result.error, classification: clf,
      canHeal: DECISION_META[clf.decision].canHeal,
      failedStep: failedSR?.step ?? null, failedIndex: fi,
      passedCount: (result.results||[]).filter(r=>r.status==='success').length,
      totalSteps: finalPlan.steps.length,
      healPreview: { failedSelector: failedSR?.step?.selector||'', liveUrl: liveUrl||baseUrl, candidates, domElementCount: (liveDom||'').split('\n').filter(l=>l.startsWith('  ')).length },
    });

    const choice = await waitForHealAnswer(ws);

    if (/yes|heal|fix/i.test(choice) && DECISION_META[clf.decision].canHeal) {
      const recoveryAttemptId = crypto.randomUUID();
      const recoveryStartedAt = new Date().toISOString();
      const observedUrl = liveUrl || baseUrl;
      phase(ws, '── Auto-healing ──');
      log(ws, 'Sending live DOM to LLM...', 'info');
      let fixedPlan = null;
      let diff = null;
      try {
        const healCtx  = buildHealCtx(finalPlan, result, failedSR, liveDom);
        const fixedRaw = await fixSteps(finalPlan, result.error, '', healCtx);
        fixedPlan = splicePlan(finalPlan, fixedRaw, fi);
        validatePlan(fixedPlan);
        const fixedU = injectUrl(fixedPlan, baseUrl);
        diff = computeDiff(finalPlan.steps, fixedU.steps);
        send(ws, 'heal_diff', diff);
        send(ws, 'execution_plan', { ...fixedU, scenarioId: scenario.id });
        phase(ws, '── Retrying healed plan ──');
        liveDom = null; liveUrl = null;
        result = await runSteps(fixedU.steps, {
          browser, baseUrl,
          onStep: (i,s,st) => send(ws,'step',{index:i,step:s,status:st}),
          onLog:  (t,l) => log(ws,t,l),
          onFail: async (page) => { try { liveUrl=page.url(); liveDom=await captureLiveDom(page); } catch {} },
        });
        healCount++;
        if (result.status === 'success') {
          log(ws, 'Heal succeeded ✓', 'success');
          if (allowMemorySave && !scenario.testCaseId) saveToMemory(appId, fixedPlan);
          healMeta = { failedStep: failedSR?.step??null, failedIndex: fi, fixedStep: fixedPlan.steps[fi]??null, healedSteps: fixedU.steps, diff, classification: clf, error: failedSR?.error || initialError || null };
          // Record heal outcome in learning memory
          if (failedSR?.step?.selector && fixedPlan.steps[fi]?.selector) {
            recordHeal(appId, failedSR.step.selector, fixedPlan.steps[fi].selector, scenario.module);
          }
        } else {
          log(ws, 'Heal also failed.', 'error');
          send(ws, 'heal_failed', { error: result.error, classification: clf });
        }
      } catch (error) {
        recordRuntimeRecoveryAttempt(appId, options.recoveryOwnerId, {
          attemptId: recoveryAttemptId,
          caseId: scenario.testCaseId || scenario.draftCaseId || scenario.id,
          stepId: failedSR?.step?.id || (fi >= 0 ? String(fi) : null),
          phase: 'runtime',
          mechanism: 'runtime_heal',
          startedAt: recoveryStartedAt,
          observation: {
            error: failedSR?.error || initialError || null,
            failedStep: failedSR?.step || null,
            failedIndex: fi,
            url: observedUrl,
          },
          classification: clf,
          decision: clf.decision,
          action: {
            type: 'runtime_heal',
            originalStep: failedSR?.step || null,
            repairedStep: fixedPlan?.steps?.[fi] || null,
            diff,
          },
          result: { status: 'failed', error: error.message },
          evidence: { liveUrl: liveUrl || observedUrl },
        });
        throw error;
      }
      recordRuntimeRecoveryAttempt(appId, options.recoveryOwnerId, {
        attemptId: recoveryAttemptId,
        caseId: scenario.testCaseId || scenario.draftCaseId || scenario.id,
        stepId: failedSR?.step?.id || (fi >= 0 ? String(fi) : null),
        phase: 'runtime',
        mechanism: 'runtime_heal',
        startedAt: recoveryStartedAt,
        observation: {
          error: failedSR?.error || initialError || null,
          failedStep: failedSR?.step || null,
          failedIndex: fi,
          url: observedUrl,
        },
        classification: clf,
        decision: clf.decision,
        action: {
          type: 'runtime_heal',
          originalStep: failedSR?.step || null,
          repairedStep: fixedPlan?.steps?.[fi] || null,
          diff,
        },
        result: { status: result.status === 'success' ? 'success' : 'failed', error: result.error || null },
        evidence: { liveUrl: liveUrl || observedUrl },
      });
    } else {
      log(ws, 'Stopped by user.', 'warn');
    }
    result._classification = clf;
  } else {
    if (allowMemorySave) {
      saveToMemory(appId, finalPlan);
      log(ws, `Cached: "${finalPlan.module}__${finalPlan.scenario}"`, 'success');
    } else {
      log(ws, `Temporary scenario kept in this session: "${finalPlan.module}__${finalPlan.scenario}"`, 'info');
    }
  }

  return { result, healCount, healMeta };
}

function applicationExecutionIsActive(appId) {
  if (executionLeases.isBusy(appId)) return true;
  if (uiTestRepository.listRuns(appId, { limit: 100 })
    .some(run => ['starting', 'running'].includes(String(run.status || '').toLowerCase()))) return true;
  return applicationClients(appId).some(client => {
    try {
      const activeRun = getActiveContext(getState(client)).workspace.activeRun;
      return ['starting', 'running'].includes(String(activeRun?.status || '').toLowerCase());
    } catch {
      return false;
    }
  });
}

function createAutomaticExecutionChannel(appId) {
  const channel = new EventEmitter();
  channel.readyState = 1;
  channel.send = raw => {
    for (const client of applicationClients(appId)) {
      if (client.readyState === 1) client.send(raw);
    }
  };
  return channel;
}

function persistedScenarioResults(allResults) {
  return allResults.map(item => {
    const failedStepResult = (item.result?.results || item.result?.steps || [])
      .find(step => step.status === 'failed' || step.status === 'fail') || null;
    const classification = item.result?._classification || item.healMeta?.classification || null;
    const error = failedStepResult?.error || item.result?.error || item.healMeta?.error || null;
    const failedStep = failedStepResult?.step || item.healMeta?.failedStep || null;
    return {
      testCaseId: item.scenario?.testCaseId || null,
      draftCaseId: item.scenario?.draftCaseId || null,
      scenarioId: item.scenario?.id,
      scenarioName: item.scenario?.name || item.scenario?.id || 'Scenario',
      featureId: item.scenario?.module || null,
      featureName: item.scenario?.module || null,
      layer: item.layer || 'UI',
      status: item.result?.status,
      healCount: item.healCount || 0,
      error,
      failure: failedStep || error ? {
        stepIndex: failedStepResult?.index ?? item.healMeta?.failedIndex ?? null,
        step: failedStep,
        error,
        classification,
        confidence: classification?.confidence || null,
      } : null,
      healing: item.healMeta ? {
        failedStep: item.healMeta.failedStep || null,
        failedIndex: item.healMeta.failedIndex ?? null,
        fixedStep: item.healMeta.fixedStep || null,
        diff: item.healMeta.diff || null,
        classification: item.healMeta.classification || null,
        error: item.healMeta.error || null,
      } : null,
    };
  });
}

async function launchApprovedTestDesignExecution({ appId, session, plan, runId, executionMode }) {
  if (executionLeases.isBusy(appId)) throw new Error('Another execution already owns this application.');
  const release = await executionLeases.acquire(appId, `auto-run:${runId}`);
  const ws = createAutomaticExecutionChannel(appId);
  automaticExecutionChannels.set(appId, ws);
  const targetApp = getApp(appId);
  const executionPlan = uiPlanToExecutionPlan(plan);
  const startedAt = new Date().toISOString();
  const activeRun = {
    id: runId,
    appId,
    planId: plan.id,
    planName: plan.name || executionPlan.feature,
    status: 'running',
    completed: 0,
    total: plan.items.length,
    startedAt,
    executionMode,
  };

  try {
    for (const client of applicationClients(appId)) {
      const workspace = getActiveContext(getState(client)).workspace;
      workspace.activeRun = { ...activeRun };
      send(client, 'agent_state', 'running');
      send(client, 'ui_run_state', workspace.activeRun);
    }
    broadcastSessionActivity(appId, session.id, activeRun);
    send(ws, 'execution_start', {
      module: executionPlan.feature,
      scenario: 'layer-plan',
      app: targetApp.name,
      runId,
      executionMode,
    });
    phase(ws, `── Plan: ${executionPlan.feature} ──`);
    executionPlan.layers.forEach(layer => planProgress(ws, { layer: layer.type, status: 'pending' }));

    const allResults = [];
    let totalHealed = 0;
    let completed = 0;
    for (const layer of executionPlan.layers) {
      planProgress(ws, { layer: layer.type, status: 'running' });
      phase(ws, `── Layer: ${layer.type} (${layer.runner}) ──`);
      let layerFailed = false;
      let layerHealed = false;
      for (const scenario of layer.scenarios || []) {
        const scenarioWithRunner = { ...scenario, runner: layer.runner };
        const item = plan.items.find(candidate =>
          String(candidate.draftCaseId || candidate.testCaseId || candidate.scenarioId)
            === String(scenarioWithRunner.draftCaseId || scenarioWithRunner.testCaseId || scenarioWithRunner.id)
        );
        send(ws, 'scenario_start', scenarioWithRunner);
        planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: 'running' });
        let browser = null;
        try {
          if (!item?.steps?.length) throw new Error(`Approved steps are missing for "${scenarioWithRunner.name}".`);
          const preparedPlan = {
            module: scenarioWithRunner.module,
            scenario: scenarioWithRunner.id,
            name: scenarioWithRunner.name,
            definitionHash: item.definitionHash || null,
            groundingVersion: item.groundingVersion || null,
            preparationContextHash: item.preparationContextHash || null,
            steps: item.steps,
          };
          browser = await launchChromium({ headless: true });
          const { result, healCount, healMeta } = await executeScenario(
            ws,
            preparedPlan,
            scenarioWithRunner,
            targetApp.baseUrl,
            browser,
            appId,
            { allowMemorySave: false, recoveryOwnerId: session.id },
          );
          allResults.push({ scenario: scenarioWithRunner, result, healCount, healMeta, layer: layer.type });
          totalHealed += healCount;
          if (result.status === 'failed' || result.status === 'fail') layerFailed = true;
          if (healCount > 0) layerHealed = true;
          planProgress(ws, {
            layer: layer.type,
            scenario: scenarioWithRunner,
            status: healCount > 0 ? 'healed' : (result.status === 'success' ? 'passed' : result.status),
          });
        } catch (error) {
          log(ws, `${scenarioWithRunner.name}: ${error.message}`, 'error');
          allResults.push({
            scenario: scenarioWithRunner,
            result: { status: 'failed', results: [], error: error.message },
            healCount: 0,
            healMeta: null,
            layer: layer.type,
          });
          layerFailed = true;
          planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: 'failed' });
        } finally {
          if (browser) await browser.close();
        }
        completed += 1;
        for (const client of applicationClients(appId)) {
          const workspace = getActiveContext(getState(client)).workspace;
          workspace.activeRun = { ...activeRun, completed };
          send(client, 'ui_run_state', workspace.activeRun);
        }
        broadcastSessionActivity(appId, session.id, { ...activeRun, completed });
      }
      planProgress(ws, { layer: layer.type, status: layerFailed ? 'failed' : layerHealed ? 'healed' : 'passed' });
    }

    const passed = allResults.filter(item => ['success', 'pass', 'passed'].includes(item.result?.status)).length;
    const failed = allResults.filter(item => ['failed', 'fail', 'error'].includes(item.result?.status)).length;
    const skipped = allResults.filter(item => ['skipped', 'skip'].includes(item.result?.status)).length;
    const completedAt = new Date().toISOString();
    const durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(startedAt).getTime());
    const summary = {
      total: allResults.length,
      passed: Math.max(0, passed - totalHealed),
      failed,
      skipped,
      healed: totalHealed,
    };
    const status = failed === 0 ? 'success' : 'failed';
    const report = {
      type: 'plan',
      status,
      runId,
      uiPlanId: plan.id,
      startedAt,
      completedAt,
      durationMs,
      healCount: totalHealed,
      scenarios: allResults,
      summary,
      executionMode,
    };
    send(ws, 'report', report);
    for (const client of applicationClients(appId)) {
      const workspace = getActiveContext(getState(client)).workspace;
      workspace.lastRun = report;
      workspace.activeRun = {
        ...activeRun,
        status,
        completed,
        completedAt,
        durationMs,
        summary,
      };
      send(client, 'ui_run_state', workspace.activeRun);
      send(client, 'agent_state', 'idle');
      send(client, 'modules', loadModulesForApp(targetApp));
    }
    broadcastSessionActivity(appId, session.id, {
      ...activeRun,
      status,
      completed,
      completedAt,
      durationMs,
      summary,
    });
    return {
      status,
      targetUrl: targetApp.baseUrl,
      summary,
      results: persistedScenarioResults(allResults),
      startedAt,
      completedAt,
      durationMs,
      healingSummary: { total: totalHealed, reviewRequired: totalHealed > 0 },
    };
  } finally {
    automaticExecutionChannels.delete(appId);
    release();
  }
}

function broadcastPostApprovalAutoRunResult(appId, sessionId, planId, result) {
  const session = uiTestRepository.getSession(appId, sessionId);
  const plan = uiTestRepository.getPlan(appId, planId);
  const run = result?.run || (session?.initialAutoRun?.runId
    ? uiTestRepository.getRun(appId, session.initialAutoRun.runId)
    : null);
  for (const client of applicationClients(appId)) {
    const workspace = getActiveContext(getState(client)).workspace;
    if (run) {
      workspace.activeRun = persistedRunState(run);
      if (!['starting', 'running'].includes(String(run.status || '').toLowerCase())) {
        workspace.lastRun = persistedRunReport(run);
      }
      send(client, 'ui_run_state', workspace.activeRun);
    }
    if (session) {
      send(client, 'feature_session_state', {
        ...testDesignSessionPayload(appId, session, { plan, run }),
        artifacts: uiTestRepository.listArtifacts(appId, session.id),
        preparedPlan: plan,
        run,
        openStage: run ? 'run' : 'plan',
      });
    }
    if (plan) send(client, 'ui_plan_state', { plan, executionPlan: uiPlanToExecutionPlan(plan) });
    if (['launch_failed', 'handoff_failed'].includes(result?.reason)) {
      send(client, 'ui_testing_error', {
        message: `The Test Design was created, but its automatic run could not start: ${result.error || 'The execution service did not respond.'}`,
        area: 'execution',
      });
      send(client, 'agent_state', 'idle');
    }
  }
  if (session) broadcastSessionActivity(appId, session.id, run);
}

const postApprovalAutoRunService = createPostApprovalAutoRunService({
  repository: uiTestRepository,
  launchExecution: launchApprovedTestDesignExecution,
  isExecutionActive: applicationExecutionIsActive,
  onStarted: ({ appId, sessionId, planId }) => {
    broadcastPostApprovalAutoRunResult(appId, sessionId, planId, null);
  },
});

async function startApprovedDesignRun(appId, session, plan) {
  const result = await postApprovalAutoRunService.start({
    appId,
    sessionId: session.id,
    planId: plan.id,
    approvalId: session.executionApproval?.id || null,
    certificationId: session.certification?.id || null,
  });
  if (!result.started && !['already_claimed', 'launch_failed'].includes(result.reason)) {
    const blockerMessage = result.readModel?.blockers?.[0]?.message;
    const explanation = result.reason === 'execution_active'
      ? 'Another test run is still using this application, so these approved tests will wait. Once that run finishes, retry the automatic run from Run.'
      : blockerMessage
        ? `The Test Design is ready, but I did not start its run because ${blockerMessage} Resolve that item before running the approved tests.`
        : result.reason === 'stale_scope'
          ? 'The approved test steps changed during the final check, so I stopped before running a different version. Review the Test Design and approve the current steps again.'
          : `The Test Design is ready, but its automatic run did not start (${String(result.reason || 'readiness check did not pass').replaceAll('_', ' ')}). Review the plan before running it.`;
    const approvalId = session.executionApproval?.id || session.certification?.id || 'unknown';
    const messageId = `auto-run:${approvalId}:blocked`;
    if (!uiTestRepository.getSession(appId, session.id)?.conversation?.some(message => message.id === messageId)) {
      uiTestRepository.addConversation(appId, session.id, 'agent', {
        id: messageId,
        kind: 'process_milestone',
        text: explanation,
        structured: {
          phase: 'auto_run_blocked',
          reason: result.reason || 'unknown',
          blocker: result.readModel?.blockers?.[0] || null,
        },
      });
    }
  }
  broadcastPostApprovalAutoRunResult(appId, session.id, plan.id, result);
  return result;
}

function reportPostApprovalAutoRunFailure(appId, session, plan, error) {
  const latest = uiTestRepository.getSession(appId, session.id);
  const certificationId = session.certification?.id || 'unknown';
  const messageId = `auto-run:${certificationId}:handoff-failed`;
  const message = `The Test Design was created, but I could not hand it to the automatic runner: ${error?.message || 'the execution service failed unexpectedly'}. No application run started. Review the plan, then start it from Run.`;
  if (!latest?.conversation?.some(item => item.id === messageId)) {
    uiTestRepository.addConversation(appId, session.id, 'agent', {
      id: messageId,
      kind: 'process_milestone',
      text: message,
      structured: { phase: 'auto_run_handoff_failed', error: error?.message || null },
    });
  }
  broadcastPostApprovalAutoRunResult(appId, session.id, plan.id, {
    started: false,
    reason: 'handoff_failed',
    error: error?.message || 'Automatic execution handoff failed.',
  });
}

// ── WebSocket ─────────────────────────────────────────────────────────────────
wss.on('connection', ws => {
  const rootState = getState(ws);
  const { app: initialApp } = getActiveContext(rootState);
  console.log('Client connected');
  try {
    send(ws, 'apps', loadApps());
    send(ws, 'modules', loadModulesForApp(initialApp));
    sendWorkspaceState(ws, rootState, initialApp);
    send(ws, 'agent_state', 'idle');
  } catch {}

  ws.on('message', async raw => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    let { type, data } = msg;
    const rootState = getState(ws);
    let { app: currentApp, workspace: st } = getActiveContext(rootState);

    if (type === 'heal_answer') {
      automaticExecutionChannels.get(currentApp.id)?.emit('message', raw);
    }

    if (type === 'assistant_message') {
      const text = String(data?.text || '').trim();
      const context = data?.context || { type: 'general' };
      const session = context.type === 'test_design' && context.entityId
        ? uiTestRepository.getSession(currentApp.id, context.entityId)
        : null;
      const decision = routeAssistantMessage({ text, context, session });
      if (decision.route === 'test_design_intake') {
        type = 'design_intake_chat';
        data = {
          intakeId: context.entityId,
          text,
          messageId: data?.messageId,
          autoAnalyze: !!data?.autoAnalyze,
        };
      } else if (decision.route === 'test_design') {
        type = 'feature_session_chat';
        data = {
          sessionId: context.entityId,
          text,
          messageId: data?.messageId,
          autoAnalyze: !!data?.autoAnalyze,
        };
      } else if (decision.route === 'explanation') {
        const explanationContext = {
          type: context.type,
          planId: context.type === 'plan' ? context.entityId : undefined,
          runId: ['run', 'scenario_result', 'heal'].includes(context.type) ? context.entityId : undefined,
          scenarioId: context.scenarioId || undefined,
        };
        await explanationHandler({
          ws,
          data: { context: explanationContext, question: text, messageId: data?.messageId },
          rootState,
          workspace: st,
          app: currentApp,
        });
        return;
      } else {
        if (context.type === 'test_design_intake' && context.entityId) {
          const superseded = featureSessionService.supersedeIntake(
            currentApp.id,
            context.entityId,
            'unrelated_question',
          );
          if (superseded) {
            sendDesignIntakeState(ws, currentApp.id, superseded);
          }
        }
        type = 'chat';
        data = {
          text,
          context: {
            ...(data?.workspaceContext || {}),
            attachedContext: decision.context.type === 'general' ? null : decision.context,
          },
        };
      }
    }

    const commandHandler = commandHandlers.get(type);
    if (commandHandler) {
      await commandHandler({ ws, data, rootState, workspace: st, app: currentApp });
      return;
    }

    if (type === 'prepare_ui_plan') {
      try {
        const storedPlan = uiTestRepository.getPlan(currentApp.id, data?.planId);
        if (!storedPlan) throw new Error('UI test plan not found.');
        send(ws, 'agent_state', 'thinking');
        send(ws, 'ui_plan_state', { plan: { ...storedPlan, preparationStatus: 'preparing' }, executionPlan: uiPlanToExecutionPlan(storedPlan) });
        const targetApp = currentApp;
        const sessionDocs = storedPlan.featureSessionId ? featureSessionService.getContext(currentApp.id, storedPlan.featureSessionId) : '';
        const items = [];
        for (let index = 0; index < storedPlan.items.length; index++) {
          const item = storedPlan.items[index];
          const targetUrl = resolveScenarioUrl(sessionDocs, targetApp.baseUrl);
          const expectedPreparationHash = preparationContextHash({
            definitionHash: item.definitionHash,
            targetUrl,
            docContent: sessionDocs,
          });
          const itemReady = item.steps?.length
            && (!storedPlan.featureSessionId
              || (Number(item.groundingVersion || 0) >= STEP_GROUNDING_VERSION
                && item.preparationContextHash === expectedPreparationHash));
          send(ws, 'plan_progress', { layer: 'UI', scenario: { id: item.scenarioId, module: item.featureId }, status: itemReady ? 'ready' : 'preparing', index, total: storedPlan.items.length });
          if (itemReady) {
            items.push(item);
            continue;
          }
          const session = storedPlan.featureSessionId ? uiTestRepository.getSession(currentApp.id, storedPlan.featureSessionId) : null;
          const draftCase = item.draftCaseId ? session?.draftCases?.find(testCase => testCase.id === item.draftCaseId) : null;
          const testCase = item.testCaseId ? uiTestRepository.getTestCase(currentApp.id, item.testCaseId) : draftCase;
          if (!testCase) throw new Error(`Test case ${item.testCaseId || item.draftCaseId} no longer exists.`);
          const scenario = {
            id: testCase.scenarioId || testCase.id,
            module: testCase.featureId || item.featureId,
            name: testCase.title,
            description: testCase.objective,
            objective: testCase.objective,
            preconditions: testCase.preconditions || [],
            expectedResults: testCase.expectedResults || [],
            testCaseId: item.testCaseId,
            version: testCase.version || item.version,
            definitionHash: item.definitionHash,
            temporary: !item.testCaseId,
            sessionDraft: !item.testCaseId,
          };
          const prepared = await getPlan(scenario, targetApp, ws, {
            allowMemorySave: !!item.testCaseId,
            testCaseId: item.testCaseId,
            version: testCase.version || item.version,
            definitionHash: item.definitionHash,
            docContext: sessionDocs,
            strictGrounding: !!storedPlan.featureSessionId,
          });
          items.push({
            ...item,
            steps: prepared.steps,
            groundingVersion: prepared.groundingVersion,
            preparationContextHash: prepared.preparationContextHash,
          });
          if (item.testCaseId) uiTestRepository.updateTestCaseReadiness(currentApp.id, item.testCaseId, 'ready');
          send(ws, 'plan_progress', { layer: 'UI', scenario, status: 'ready', index, total: storedPlan.items.length });
        }
        const preparedPlan = uiTestRepository.updatePlan(currentApp.id, storedPlan.id, { items, status: 'ready', preparationStatus: 'ready' });
        const executionPlan = uiPlanToExecutionPlan(preparedPlan);
        if (!preparedPlan.featureSessionId) st.currentPlan = executionPlan;
        send(ws, 'ui_plan_state', { plan: preparedPlan, executionPlan });
        if (!preparedPlan.featureSessionId) {
          send(ws, 'test_plan_proposal', executionPlan);
          send(ws, 'ui_library_state', uiTestRepository.getLibrary(currentApp.id));
        }
      } catch (error) {
        if (data?.planId) {
          try { uiTestRepository.updatePlan(currentApp.id, data.planId, { status: 'draft', preparationStatus: 'failed' }); } catch {}
        }
        send(ws, 'ui_testing_error', { message: error.message, area: 'plan_preparation' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'analyze_feature_session') {
      try {
        send(ws, 'agent_state', 'thinking');
        const session = await featureSessionService.analyze(currentApp.id, data?.sessionId);
        sendFeatureSessionState(ws, currentApp.id, session);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_analysis' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'design_intake_chat') {
      let assistantStream = null;
      try {
        send(ws, 'agent_state', 'thinking');
        const currentIntake = uiTestRepository.getIntake(currentApp.id, data?.intakeId);
        sendDesignIntakeActivity(ws, currentApp.id, data?.intakeId, {
          phase: currentIntake?.status === 'reviewing_cases' ? 'refining_cases' : 'analyzing',
          label: currentIntake?.status === 'reviewing_cases' ? 'Refining test cases' : 'Understanding requirements',
          message: currentIntake?.status === 'reviewing_cases'
            ? 'Applying the requested test-case change.'
            : 'Reading the supplied context and checking requirement gaps.',
          persistent: false,
        });
        const response = await featureSessionService.chatIntake(
          currentApp.id,
          data?.intakeId,
          String(data?.text || '').trim(),
          { messageId: data?.messageId, autoAnalyze: !!data?.autoAnalyze },
        );
        const intake = {
          ...response.intake,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, response.intake.id),
        };
        assistantStream = createAssistantStream(ws, {
          contextKey: `intake:${intake.id}`,
          intent: 'INTAKE',
          source: 'validated',
        });
        assistantStream.delta(response.reply);
        assistantStream.end({
          text: response.reply,
          messageId: intake.conversation?.at(-1)?.id || null,
        });
        sendDesignIntakeState(ws, currentApp.id, intake);
        send(ws, 'chat_reply', {
          text: response.reply,
          intent: 'INTAKE',
          designIntakeId: intake.id,
          contextPatch: response.contextPatch || null,
          caseChange: response.change || null,
          readyForCreation: response.readyForCreation,
          messageId: intake.conversation?.at(-1)?.id || null,
        });
      } catch (error) {
        assistantStream?.reset();
        assistantStream?.end();
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'analyze_design_intake') {
      try {
        send(ws, 'agent_state', 'thinking');
        sendDesignIntakeActivity(ws, currentApp.id, data?.intakeId, {
          phase: 'reading_files',
          label: 'Reading uploaded files',
          message: 'Reading uploaded files',
          persistent: false,
        });
        const intake = await featureSessionService.analyzeIntake(currentApp.id, data?.intakeId);
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'resolve_design_intake_gap') {
      try {
        send(ws, 'agent_state', 'thinking');
        sendDesignIntakeActivity(ws, currentApp.id, data?.intakeId, {
          phase: 'checking_requirements',
          label: 'Checking requirement gaps',
          message: 'Applying the answer and checking whether more requirement decisions are needed.',
          persistent: false,
        });
        const intake = await featureSessionService.resolveIntakeGap(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_gap' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'update_design_intake_gap_drafts') {
      try {
        const intake = featureSessionService.updateIntakeGapDrafts(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', {
          message: error.message,
          area: 'design_intake_gap_drafts',
          gapId: error.gapId || null,
        });
      }
      return;
    }

    if (type === 'update_design_intake_strategy') {
      try {
        const intake = data?.generateCases
          ? await featureSessionService.generateIntakeCases(currentApp.id, data?.intakeId, data || {})
          : featureSessionService.updateIntakeTestStrategy(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_strategy' });
      }
      return;
    }

    if (type === 'submit_design_intake_gap_answers') {
      try {
        send(ws, 'agent_state', 'thinking');
        sendDesignIntakeActivity(ws, currentApp.id, data?.intakeId, {
          phase: 'checking_requirements',
          label: 'Checking requirement answers',
          message: 'Validating the requirement decisions before generating test cases.',
          persistent: false,
        });
        const intake = await featureSessionService.submitIntakeGapAnswers(
          currentApp.id,
          data?.intakeId,
          data || {},
        );
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', {
          message: error.message,
          area: 'design_intake_gap_submission',
          gapId: error.gapId || null,
        });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'update_design_intake_cases') {
      try {
        const intake = featureSessionService.updateIntakeCases(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_cases' });
      }
      return;
    }

    if (type === 'confirm_design_intake_cases') {
      try {
        if (data?.action === 'approve' && st.activeRun?.status === 'running') {
          throw new Error('Wait for the active application execution to finish before starting sandbox validation.');
        }
        const intake = featureSessionService.confirmIntakeCases(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_confirmation' });
      }
      return;
    }

    if (type === 'undo_design_intake_change') {
      try {
        const response = featureSessionService.undoIntakeChange(currentApp.id, data?.intakeId, data?.changeId);
        sendDesignIntakeState(ws, currentApp.id, response.intake);
        send(ws, 'chat_reply', {
          text: response.reply,
          intent: 'INTAKE',
          designIntakeId: response.intake.id,
          caseChange: response.change,
          messageId: response.intake.conversation?.at(-1)?.id || null,
        });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_cases' });
      }
      return;
    }

    if (type === 'approve_design_intake') {
      try {
        if (st.activeRun?.status === 'running') {
          throw new Error('Wait for the active application execution to finish before starting certification.');
        }
        send(ws, 'agent_state', 'thinking');
        const approvedSession = await featureSessionService.approveIntake(currentApp.id, data?.intakeId, data || {}, {
          ws,
          onProgress: progress => {
            const preparingIntake = uiTestRepository.getIntake(currentApp.id, data?.intakeId);
            sendDesignIntakeState(ws, currentApp.id, preparingIntake, { preparationProgress: progress });
          },
        });
        const intake = uiTestRepository.getIntake(currentApp.id, data?.intakeId);
        const session = uiTestRepository.getSession(currentApp.id, approvedSession.id);
        const plan = session?.planId ? uiTestRepository.getPlan(currentApp.id, session.planId) : null;
        const run = session?.initialAutoRun?.runId
          ? uiTestRepository.getRun(currentApp.id, session.initialAutoRun.runId)
          : null;
        sendDesignIntakeState(ws, currentApp.id, intake, session ? {
          convertedSession: {
            ...testDesignSessionPayload(currentApp.id, session, { plan, run }),
            artifacts: uiTestRepository.listArtifacts(currentApp.id, session.id),
            preparedPlan: plan,
            ...(run ? { run } : {}),
          },
          convertedPlan: plan,
        } : {});
      } catch (error) {
        const intake = uiTestRepository.getIntake(currentApp.id, data?.intakeId);
        if (intake) {
          sendDesignIntakeState(ws, currentApp.id, intake);
        }
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_approval' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'recheck_design_intake_environment') {
      try {
        send(ws, 'agent_state', 'thinking');
        const intake = await featureSessionService.recheckIntakeEnvironment(currentApp.id, data?.intakeId);
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_environment' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'retry_design_intake_preflight') {
      try {
        const intake = featureSessionService.retryIntakePreflight(currentApp.id, data?.intakeId);
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_preflight' });
      }
      return;
    }

    if (type === 'retry_design_intake_preflight_case') {
      try {
        const current = uiTestRepository.getIntake(currentApp.id, data?.intakeId);
        const testCase = current?.proposedCases?.find(candidate => candidate.id === data?.caseId);
        sendDesignIntakeActivity(ws, currentApp.id, data?.intakeId, {
          preflightId: data?.preflightId,
          caseId: data?.caseId,
          phase: 'retrying_preflight_case',
          label: `Retrying ${testCase?.title || 'test case'}`,
          message: `Retrying ${testCase?.title || 'test case'}...`,
          persistent: false,
        });
        const intake = featureSessionService.retryIntakePreflightCase(
          currentApp.id,
          data?.intakeId,
          data || {},
        );
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', {
          message: error.message,
          area: 'design_intake_preflight_case',
          caseId: data?.caseId || null,
        });
      }
      return;
    }

    if (type === 'resolve_design_intake_defect') {
      try {
        const intake = featureSessionService.resolveIntakeDefect(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_defect' });
      }
      return;
    }

    if (type === 'review_design_intake_repair') {
      try {
        const intake = certificationService.reviewRepair(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_certification' });
      }
      return;
    }

    if (type === 'resume_design_intake_certification') {
      try {
        const intake = certificationService.resume(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_certification' });
      }
      return;
    }

    if (type === 'retry_design_intake_case') {
      try {
        const intake = certificationService.retry(currentApp.id, data?.intakeId, data || {});
        sendDesignIntakeState(ws, currentApp.id, intake);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_certification' });
      }
      return;
    }

    if (type === 'supersede_design_intake') {
      try {
        const intake = featureSessionService.supersedeIntake(
          currentApp.id,
          data?.intakeId,
          data?.reason || 'context_changed',
        );
        if (intake) {
          sendDesignIntakeState(ws, currentApp.id, intake);
        }
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake' });
      }
      return;
    }

    if (type === 'approve_feature_session_cases') {
      try {
        const response = featureSessionService.approveProposedCases(currentApp.id, data?.sessionId, data || {});
        sendFeatureSessionState(ws, currentApp.id, response.session);
        send(ws, 'chat_reply', {
          text: response.reply,
          intent: 'SESSION',
          featureSessionId: response.session.id,
          messageId: response.session.conversation?.at(-1)?.id || null,
        });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_case_approval' });
      }
      return;
    }

    if (type === 'resolve_feature_session_gap') {
      try {
        send(ws, 'agent_state', 'thinking');
        const session = await featureSessionService.resolveGap(currentApp.id, data?.sessionId, data || {});
        sendFeatureSessionState(ws, currentApp.id, session);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_analysis' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'feature_session_chat') {
      let assistantStream = null;
      try {
        send(ws, 'agent_state', 'thinking');
        assistantStream = createAssistantStream(ws, {
          contextKey: `session:${data?.sessionId}`,
          intent: 'SESSION',
          source: 'model',
        });
        let response = await featureSessionService.chat(
          currentApp.id,
          data?.sessionId,
          String(data?.text || '').trim(),
          {
            messageId: data?.messageId,
            onDelta: delta => assistantStream.delta(delta),
            onReset: () => assistantStream.reset(),
          },
        );
        const replyMessageId = [...(response.session.conversation || [])].reverse()
          .find(message => message.role === 'agent' && message.text === response.reply)?.id || null;
        const hasReadyContext = response.session.title?.trim().length >= 4
          && !/^untitled\b/i.test(response.session.title)
          && response.session.goal?.trim().length >= 12;
        const hasSources = uiTestRepository.listArtifacts(currentApp.id, response.session.id).length > 0;
        if (data?.autoAnalyze && hasReadyContext && hasSources && response.session.analysis?.status === 'not_started') {
          response = {
            ...response,
            session: await featureSessionService.analyze(currentApp.id, response.session.id),
          };
        }
        assistantStream.end({ text: response.reply, messageId: replyMessageId });
        sendFeatureSessionState(ws, currentApp.id, response.session);
        send(ws, 'chat_reply', {
          text: response.reply,
          intent: 'SESSION',
          featureSessionId: response.session.id,
          caseChange: response.change || null,
          contextPatch: response.contextPatch || null,
          messageId: replyMessageId,
        });
        if (response.change) send(ws, 'feature_session_case_change', { sessionId: response.session.id, ...response.change });
      } catch (error) {
        assistantStream?.reset();
        assistantStream?.end();
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_chat' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'undo_feature_session_change') {
      try {
        const response = featureSessionService.undoCaseChange(currentApp.id, data?.sessionId, data?.changeId);
        sendFeatureSessionState(ws, currentApp.id, response.session);
        send(ws, 'feature_session_case_change', { sessionId: response.session.id, ...response.change });
        send(ws, 'chat_reply', {
          text: response.reply,
          intent: 'SESSION',
          featureSessionId: response.session.id,
          caseChange: response.change,
          messageId: response.session.conversation?.at(-1)?.id || null,
        });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_case_change' });
      }
      return;
    }

    if (type === 'reset_assistant_conversation') {
      resetHistory(st);
      send(ws, 'conversation_history', []);
      sendWorkspaceState(ws, rootState, currentApp);
      return;
    }

    // ── Chat — powered by think() ─────────────────────────────────────────────
    if (type === 'chat') {
      const chatPayload = typeof data === 'string' ? { text: data, context: {} } : (data || {});
      const text = String(chatPayload.text || '').trim();
      const chatContext = chatPayload.context && typeof chatPayload.context === 'object' ? chatPayload.context : {};
      if (!text) return;
      const g = guardCheck(text);
      if (!g.safe) { send(ws, 'chat_reply', { text: g.reason, intent: 'error' }); return; }

      send(ws, 'agent_state', 'thinking');
      pushHistory(st, 'user', text);
      log(ws, `Understanding request: "${text}"`, 'info');

      const docs       = loadAllDocs(st.currentApp.docsDir);
      const appContext = { ...st.currentApp, docs };
      const sessionCtx = { lastRun: st.lastRun, history: st.history.slice(-10), appId: st.currentApp.id };

      if (helpService.shouldHandle(text, chatContext)) {
        const reply = helpService.answer({ app: st.currentApp, text, context: chatContext });
        pushHistory(st, 'agent', reply.text);
        send(ws, 'chat_reply', reply);
        send(ws, 'agent_state', 'idle');
        return;
      }

      if (st.currentPlan && isPlanRefinementRequest(text)) {
        let refinement;
        if (isPlanOnlyRequest(text)) {
          refinement = applyOnlyScenarioScope(st.currentPlan, text, docs);
        } else if (isPlanAddRequest(text) && !isPlanRemoveRequest(text)) {
          const descriptor = requestedScenarioDescriptors(text)[0];
          if (!descriptor) {
            const reply = 'Which scenario should I add to the current plan?';
            pushHistory(st, 'agent', reply);
            send(ws, 'chat_reply', { text: reply, intent: 'CLARIFY' });
            send(ws, 'agent_state', 'idle');
            return;
          }
          const moduleId = inferPlanModule(st.currentPlan);
          const documented = findDocumentedScenario(docs, descriptor, moduleId);
          const scenario = documented || createTemporaryScenario(descriptor, moduleId);
          const added = addScenarioToPlan(st.currentPlan, scenario, 'UI', 'ui');
          refinement = { plan: added.plan, removed: [], added: added.changed ? [scenario] : [], changed: added.changed };
        } else {
          refinement = refineCurrentPlan(st.currentPlan, text);
        }
        if (refinement.changed) {
          st.currentPlan = refinement.plan;
          const reply = speakPlanRefined(refinement);
          pushHistory(st, 'agent', reply);
          send(ws, 'test_plan_proposal', refinement.plan);
          send(ws, 'chat_reply', { text: reply, intent: 'PLAN' });
          send(ws, 'agent_state', 'idle');
          return;
        }
      }

      log(ws, 'Checking conversation mode and readiness.', 'info');
      const conversationDecision = decideConversation(text, appContext, sessionCtx);
      log(ws, `Decision: ${conversationDecision.mode} -> ${conversationDecision.nextAction.type}`, 'info');

      if (conversationDecision.mode === 'RESULT') {
        const reply = speakResultQuestion(text, st.lastRun);
        pushHistory(st, 'agent', reply);
        send(ws, 'chat_reply', { text: reply, intent: 'RESULT' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      if (conversationDecision.nextAction.type === 'ask_question') {
        const reply = speakClarification(conversationDecision, st.currentApp.name);
        pushHistory(st, 'agent', reply);
        send(ws, 'chat_reply', { text: reply, intent: 'CLARIFY' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      if (conversationDecision.mode === 'PLAN') {
        const planInput = buildPlanInput(text, conversationDecision);
        log(ws, `Generating visual plan from: "${planInput}"`, 'info');
        let planResult = await planFeature(planInput, { ...st.currentApp, docs }, { lastRun: st.lastRun, appId: st.currentApp.id });
        planResult = enforcePlanScope(planResult, conversationDecision.intent?.scope?.module?.id, docs);
        if (isPlanOnlyRequest(text)) planResult = applyOnlyScenarioScope(planResult, text, docs).plan;
        const reply = speakPlanReady(planResult);
        st.currentPlan = planResult;
        pushHistory(st, 'agent', reply);
        send(ws, 'test_plan_proposal', planResult);
        send(ws, 'chat_reply', { text: reply, intent: 'PLAN' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      if (conversationDecision.mode === 'EXECUTE') {
        const scenarios = conversationDecision.scenarios || [];
        log(ws, `Resolved ${scenarios.length} runnable scenario${scenarios.length === 1 ? '' : 's'} for dashboard selection.`, 'success');
        const reply = speakExecutionProposal(scenarios);
        pushHistory(st, 'agent', reply);
        send(ws, 'chat_reply', { text: reply, intent: 'EXECUTE', scenarios });
        send(ws, 'agent_state', 'idle');
        return;
      }

      if (conversationDecision.mode === 'EXPLORE') {
        const reply = speakExploreDecision(conversationDecision, st.currentApp.name);
        pushHistory(st, 'agent', reply);
        send(ws, 'chat_reply', { text: reply, intent: 'EXPLORE' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      if (conversationDecision.mode === 'DESIGN' && !/create|build|generate|make|add|custom/i.test(text)) {
        const reply = speakDesignPrompt(conversationDecision);
        pushHistory(st, 'agent', reply);
        send(ws, 'chat_reply', { text: reply, intent: 'DESIGN' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      let decision;
      try {
        decision = await think(text, appContext, sessionCtx);
      } catch (err) {
        log(ws, `think() error: ${err.message}`, 'error');
        send(ws, 'chat_reply', { text: "Something went wrong reasoning about that. Try again or rephrase.", intent: 'error' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      const { intent, confidence, response, scenarios, needs_clarification, clarifying_question } = decision;

      // ── Clarification needed ───────────────────────────────────────────────
      if (needs_clarification && clarifying_question) {
        pushHistory(st, 'agent', clarifying_question);
        send(ws, 'chat_reply', { text: clarifying_question, intent: 'CLARIFY' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      // ── PLAN — QA analyst layer analysis before execution ────────────────────
      if (intent === 'PLAN') {
        send(ws, 'agent_state', 'thinking');
        let planResult = await planFeature(text, { ...st.currentApp, docs }, { lastRun: st.lastRun, appId: st.currentApp.id });
        if (isPlanOnlyRequest(text)) planResult = applyOnlyScenarioScope(planResult, text, docs).plan;
        st.currentPlan = planResult;
        pushHistory(st, 'agent', `Plan: ${planResult.feature}`);
        // Send structured plan to UI for confirmation
        send(ws, 'test_plan_proposal', planResult);
        // Also send a chat summary
        const reply = summarizePlanForChat(planResult);
        send(ws, 'chat_reply', { text: reply, intent: 'PLAN' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      // ── EXECUTE — agent identified runnable scenarios ──────────────────────
      if (intent === 'EXECUTE' && scenarios?.length) {
        if (scenarios.length === 1) {
          const s = scenarios[0];
          const replyText = `I found **${s.name}** in the ${s.module} module. I won’t run it from chat automatically — use the visible Run button for that scenario when you’re ready.`;
          pushHistory(st, 'agent', replyText);
          send(ws, 'chat_reply', { text: replyText, intent: 'EXECUTE', scenarios });
          send(ws, 'agent_state', 'idle');
        } else {
          // Multiple scenarios — show them, let user pick or run all from dashboard
          const list = scenarios.map((s,i) => `${i+1}. **${s.name}** (${s.module}) — ${s.description||''}`).join('\n');
          const replyText = `I found ${scenarios.length} matching scenarios. I’ll keep chat light and let the dashboard handle execution:\n\n${list}\n\nUse a scenario Run button, module Run all, or the regression control when you’re ready.`;
          pushHistory(st, 'agent', replyText);
          send(ws, 'chat_reply', { text: replyText, intent: 'EXECUTE', scenarios });

          // Emit each scenario so the dashboard can highlight them
          scenarios.forEach(s => {
            if (s.module === 'custom') {
              send(ws, 'new_custom_scenario', { id: s.id, name: s.name, description: s.description||'', module: s.module });
            }
          });
          send(ws, 'agent_state', 'idle');
        }
        return;
      }

      // ── DISCUSS — build a custom scenario ─────────────────────────────────
      if (intent === 'DISCUSS' && /create|build|generate|make|add|custom/i.test(text)) {
        const docCtx = docs.map(d=>`### ${d.name}\n${d.content}`).join('\n\n').slice(0,3000);
        const buildPrompt = `${IDENTITY_ANCHOR}
User wants a custom test: "${text}"
App: ${appContext.name} (${appContext.baseUrl})
Docs:
${docCtx}
Return ONLY valid JSON:
{"name":"short name","description":"one sentence","module":"module_name","id":"snake_case_id","steps":[{"action":"navigate","value":"http://..."},{"action":"type","selector":"#id","value":"text"},{"action":"click","selector":"#id"},{"action":"expect","selector":"#id"}]}`;
        try {
          const r   = await llm(buildPrompt, { maxAttempts: 1 });
          const txt = r.response.text().replace(/\`\`\`json|\`\`\`/g,'').trim();
          const match = txt.match(/\{[\s\S]*\}/);
          if (match) {
            const plan = JSON.parse(match[0]);
            plan.module   = plan.module   || 'custom';
            plan.scenario = plan.id       || plan.name.toLowerCase().replace(/\s+/g,'_');
            validatePlan(plan);
            const scenario = {
              id: plan.scenario,
              name: plan.name,
              module: plan.module,
              description: plan.description || 'Custom temporary test',
              temporary: true,
              source: 'temporary',
              steps: plan.steps,
            };
            const active = st.currentPlan || { feature: `${titleCase(plan.module)} Temporary Scenario`, risk: 'medium', risk_reason: 'User-created scenario pending validation.', ui_only: true, layers: [], recommended_order: [] };
            const added = addScenarioToPlan(active, scenario, 'UI', 'ui');
            st.currentPlan = added.plan;
            const msg = `Created temporary scenario **${plan.name}** with ${plan.steps.length} steps. Review it in Current Plan, run it, then save it only if it passes and you want it for future use.`;
            pushHistory(st, 'agent', msg);
            send(ws, 'chat_reply', { text: msg, intent: 'DISCUSS' });
            send(ws, 'test_plan_proposal', st.currentPlan);
            send(ws, 'agent_state', 'idle');
            return;
          }
        } catch (e) { console.error('Custom scenario build failed:', e.message); }
        const fallback = response || "Couldn't generate that scenario. Try: *'Create a test that logs in and checks the dashboard title'*";
        pushHistory(st, 'agent', fallback);
        send(ws, 'chat_reply', { text: fallback, intent: 'DISCUSS' });
        send(ws, 'agent_state', 'idle');
        return;
      }

      // ── EXPLORE / DISCUSS / POST_RUN_Q / OUT_OF_SCOPE — return response ───
      const reply = response || "I can help you explore modules, analyse test failures, or build custom scenarios.";
      pushHistory(st, 'agent', reply);
      send(ws, 'chat_reply', { text: reply, intent });
      send(ws, 'agent_state', 'idle');
      return;
    }

    // ── Run a full layer plan (from planFeature) ──────────────────────────────
    if (type === 'run_plan') {
      let { plan } = data;
      let recoveryOwnerId = null;
      const { layerIndex } = data; // layerIndex = null means run all layers
      const runApp = st.currentApp;
      if (executionLeases.isBusy(runApp.id)) {
        send(ws, 'ui_testing_error', {
          message: 'Test Design certification is using this application. Run the plan after certification pauses or completes.',
          area: 'execution',
        });
        return;
      }
      if (plan?.uiPlanId) {
        const storedPlan = uiTestRepository.getPlan(runApp.id, plan.uiPlanId);
        if (!storedPlan) {
          send(ws, 'ui_testing_error', { message: 'UI test plan not found.', area: 'plan_preparation' });
          return;
        }
        if (storedPlan.preparationStatus !== 'ready' || storedPlan.items.some(item => !item.steps?.length)) {
          send(ws, 'ui_testing_error', {
            message: 'The plan must be prepared with the current application context before it can run.',
            area: 'plan_preparation',
          });
          return;
        }
        recoveryOwnerId = storedPlan.featureSessionId || null;
        plan = uiPlanToExecutionPlan(storedPlan);
      }
      const layers = layerIndex != null ? [plan.layers[layerIndex]] : plan.layers;
      const preflightPlans = new Map();
      try {
        send(ws, 'agent_state', 'thinking');
        for (const layer of layers) {
          if (layer.runner !== 'ui') continue;
          for (const scenario of layer.scenarios || []) {
            const scenarioWithRunner = { ...scenario, runner: layer.runner };
            const prepared = await getPlan(scenarioWithRunner, runApp, ws, {
              allowMemorySave: !scenarioWithRunner.temporary,
              strictGrounding: !!scenarioWithRunner.sessionDraft,
            });
            preflightPlans.set(`${scenarioWithRunner.module}:${scenarioWithRunner.id}`, prepared);
          }
        }
      } catch (error) {
        send(ws, 'ui_testing_error', {
          message: `Plan preparation failed: ${error.message}`,
          area: 'plan_preparation',
        });
        send(ws, 'agent_state', 'idle');
        return;
      }
      const runId = crypto.randomUUID();
      const startedAt = new Date().toISOString();
      const totalPlannedScenarios = layers.reduce((n, l) => n + ((l.scenarios || []).length), 0);
      st.activeRun = {
        id: runId,
        appId: runApp.id,
        planId: plan.uiPlanId || null,
        planName: plan.feature || 'UI test plan',
        status: 'running',
        completed: 0,
        total: totalPlannedScenarios,
        startedAt,
      };

      send(ws, 'agent_state', 'running');
      send(ws, 'ui_run_state', st.activeRun);
      send(ws, 'execution_start', { module: plan.feature, scenario: 'layer-plan', app: runApp.name, runId });
      phase(ws, `── Plan: ${plan.feature} ──`);
      (plan.layers || []).forEach(l => planProgress(ws, { layer: l.type, status: 'pending' }));

      const allResults = [];
      let totalHealed = 0;
      let completedPlannedScenarios = 0;

      for (const layer of layers) {
        planProgress(ws, { layer: layer.type, status: 'running' });
        phase(ws, `── Layer: ${layer.type} (${layer.runner}) ──`);
        log(ws, `${layer.reason}`, 'info');
        let layerFailed = false;
        let layerHealed = false;

        for (let scenarioIndex = 0; scenarioIndex < layer.scenarios.length; scenarioIndex++) {
          const scenario = layer.scenarios[scenarioIndex];
          // Tag scenario with its runner
          const scenarioWithRunner = { ...scenario, runner: layer.runner };
          const allowMemorySave = !scenarioWithRunner.temporary;
          send(ws, 'scenario_start', scenarioWithRunner);
          planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: 'running' });

          if (layer.runner === 'ui') {
            // Standard Playwright execution
            let browser = null;
            try {
              const p = preflightPlans.get(`${scenarioWithRunner.module}:${scenarioWithRunner.id}`);
              if (!p) throw new Error(`Prepared steps are missing for "${scenarioWithRunner.name}".`);
              if (scenarioWithRunner.temporary) {
                st.temporaryScenarioPlans[scenarioKeyId(layer.type, scenarioWithRunner)] = p;
              }
              browser = await launchChromium({ headless: false });
              const { result, healCount, healMeta } = await executeScenario(ws, p, scenarioWithRunner, runApp.baseUrl, browser, runApp.id, {
                allowMemorySave,
                recoveryOwnerId,
              });
              allResults.push({ scenario: scenarioWithRunner, result, healCount, healMeta, layer: layer.type });
              totalHealed += healCount;
              if (result.status === 'failed') layerFailed = true;
              if (healCount > 0) layerHealed = true;
              planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: healCount > 0 ? 'healed' : (result.status === 'success' ? 'passed' : result.status) });
            } catch(e) {
              log(ws, `${scenario.name}: ${e.message}`, 'error');
              allResults.push({ scenario: scenarioWithRunner, result: { status:'failed', results:[], error: e.message }, healCount:0, healMeta:null, layer: layer.type });
              layerFailed = true;
              planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: 'failed' });
            } finally {
              if (browser) await browser.close();
            }
          } else {
            // Specialist runner (api / data / perf)
            try {
              const stepOffset = allResults.reduce((n, r) => n + (r.result?.steps?.length || 0), 0);
              const result = await runWithRunner(layer.runner, scenarioWithRunner, {
                baseUrl: runApp.baseUrl, headless: false,
                onStep: (i, s, st2) => send(ws, 'step', { index: stepOffset + i, step: s, status: st2 }),
                onLog:  (t, l) => log(ws, t, l),
              });
              allResults.push({ scenario: scenarioWithRunner, result, healCount: 0, healMeta: null, layer: layer.type });
              if (result.status === 'failed' || result.status === 'fail') layerFailed = true;
              planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: (result.status === 'success' || result.status === 'pass') ? 'passed' : result.status });
            } catch(e) {
              log(ws, `${scenario.name}: ${e.message}`, 'error');
              allResults.push({ scenario: scenarioWithRunner, result: { status:'failed', results:[], error: e.message }, healCount:0, healMeta:null, layer: layer.type });
              layerFailed = true;
              planProgress(ws, { layer: layer.type, scenario: scenarioWithRunner, status: 'failed' });
            }
          }
          completedPlannedScenarios++;
          st.activeRun = { ...st.activeRun, completed: completedPlannedScenarios };
          send(ws, 'ui_run_state', st.activeRun);
          if (layer.runner === 'api' && completedPlannedScenarios < totalPlannedScenarios) {
            await requestApiConsoleCloseBeforeContinue(ws, scenarioWithRunner, totalPlannedScenarios - completedPlannedScenarios);
          }
          await new Promise(r => setTimeout(r, 300));
        }
        planProgress(ws, { layer: layer.type, status: layerFailed ? 'failed' : layerHealed ? 'healed' : 'passed' });
      }

      const passed  = allResults.filter(r => r.result?.status === 'success' || r.result?.status === 'pass').length;
      const failed  = allResults.filter(r => r.result?.status === 'failed' || r.result?.status === 'fail').length;
      const skipped = allResults.filter(r => r.result?.status === 'skipped' || r.result?.status === 'skip').length;
      const completedAt = new Date().toISOString();
      const durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(startedAt).getTime());
      const rpt = {
        type: 'plan', status: failed === 0 ? 'success' : 'failed',
        runId, uiPlanId: plan.uiPlanId || null, startedAt, completedAt, durationMs,
        healCount: totalHealed, scenarios: allResults,
        summary: { total: allResults.length, passed: passed - totalHealed, failed, skipped, healed: totalHealed },
      };
      send(ws, 'report', rpt);
      st.lastRun = rpt;
      st.activeRun = {
        ...st.activeRun,
        status: rpt.status,
        completed: completedPlannedScenarios,
        completedAt,
        durationMs,
        summary: rpt.summary,
      };
      send(ws, 'ui_run_state', st.activeRun);
      if (plan.uiPlanId) {
        const storedPlan = uiTestRepository.getPlan(runApp.id, plan.uiPlanId);
        const runRecord = uiTestRepository.recordRun(runApp.id, {
          id: runId,
          planId: plan.uiPlanId,
          planName: storedPlan?.name || plan.feature || 'UI test plan',
          planSource: storedPlan?.source || 'library_selection',
          planSnapshot: storedPlan ? {
            id: storedPlan.id,
            name: storedPlan.name,
            source: storedPlan.source,
            containsDrafts: storedPlan.containsDrafts,
            items: storedPlan.items,
          } : null,
          featureSessionId: storedPlan?.featureSessionId || null,
          targetUrl: runApp.baseUrl,
          status: rpt.status,
          summary: rpt.summary,
          startedAt,
          completedAt,
          durationMs,
          healingSummary: { total: totalHealed, reviewRequired: totalHealed > 0 },
          results: allResults.map(item => {
            const failedStepResult = (item.result?.results || item.result?.steps || []).find(step => step.status === 'failed' || step.status === 'fail') || null;
            const classification = item.result?._classification || item.healMeta?.classification || null;
            const error = failedStepResult?.error || item.result?.error || item.healMeta?.error || null;
            const failedStep = failedStepResult?.step || item.healMeta?.failedStep || null;
            return {
              testCaseId: item.scenario?.testCaseId || null,
              draftCaseId: item.scenario?.draftCaseId || null,
              scenarioId: item.scenario?.id,
              scenarioName: item.scenario?.name || item.scenario?.id || 'Scenario',
              featureId: item.scenario?.module || null,
              featureName: item.scenario?.module || null,
              layer: item.layer || 'UI',
              status: item.result?.status,
              healCount: item.healCount || 0,
              error,
              failure: failedStep || error ? {
                stepIndex: failedStepResult?.index ?? item.healMeta?.failedIndex ?? null,
                step: failedStep,
                error,
                classification,
                confidence: classification?.confidence || null,
              } : null,
              healing: item.healMeta ? {
                failedStep: item.healMeta.failedStep || null,
                failedIndex: item.healMeta.failedIndex ?? null,
                fixedStep: item.healMeta.fixedStep || null,
                diff: item.healMeta.diff || null,
                classification: item.healMeta.classification || null,
                error: item.healMeta.error || null,
              } : null,
            };
          }),
        });
        for (const item of allResults) {
          if (!item.scenario?.testCaseId) continue;
          uiTestRepository.recordTestCaseResult(runApp.id, item.scenario.testCaseId, {
            status: item.result?.status,
            healCount: item.healCount || 0,
            healedSteps: item.healMeta?.healedSteps || null,
          });
        }
        uiTestRepository.updatePlan(runApp.id, plan.uiPlanId, { status: 'completed' });
        if (storedPlan?.featureSessionId) {
          const session = uiTestRepository.getSession(runApp.id, storedPlan.featureSessionId);
          uiTestRepository.updateSession(runApp.id, session.id, { runIds: [...new Set([...(session.runIds || []), runRecord.id])] });
          const refreshedSession = uiTestRepository.getSession(runApp.id, session.id);
          sendFeatureSessionState(ws, runApp.id, refreshedSession);
        }
        if (!storedPlan?.featureSessionId) send(ws, 'ui_library_state', uiTestRepository.getLibrary(runApp.id));
        send(ws, 'ui_plan_state', { plan: uiTestRepository.getPlan(runApp.id, plan.uiPlanId), executionPlan: plan });
      }
      maybePromptTemporaryScenarioSave(ws, st, rpt);
      send(ws, 'modules', loadModulesForApp(runApp));
      send(ws, 'agent_state', 'idle');
      return;
    }

    // ── Run with specific runner (UI / data / API / perf) ───────────────────────
    if (type === 'run_with_runner') {
      const { runnerId, scenario, appId } = data;
      const runApp = appId ? getApp(appId) : st.currentApp;
      send(ws, 'agent_state', 'running');
      send(ws, 'execution_start', { module: scenario.module, scenario: scenario.id, app: runApp.name, runner: runnerId });
      phase(ws, `── [${runnerId.toUpperCase()}] ${scenario.module} / ${scenario.name} ──`);
      try {
        const result = await runWithRunner(runnerId, scenario, {
          baseUrl:  runApp.baseUrl,
          headless: false,
          onStep:   (i, s, st2) => send(ws, 'step', { index: i, step: s, status: st2 }),
          onLog:    (t, l) => log(ws, t, l),
        });
        const rpt = {
          runnerId,
          status:    result.status,
          healCount: 0,
          scenarios: [{ scenario, result, healCount: 0, healMeta: null }],
          summary:   { total: 1, passed: result.status === 'pass' ? 1 : 0, failed: result.status === 'fail' ? 1 : 0, skipped: 0, healed: 0 },
        };
        send(ws, 'report', rpt);
        st.lastRun = rpt;
      } catch (e) {
        log(ws, e.message, 'error');
        send(ws, 'execution_error', e.message);
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    // Run single scenario
    if (type === 'run_scenario') {
      const { module: modId, scenarioId, scenarioName, scenarioDesc } = data;
      const runApp = st.currentApp;
      if (executionLeases.isBusy(runApp.id)) {
        send(ws, 'ui_testing_error', { message: 'Test Design certification is currently using this application.', area: 'execution' });
        return;
      }
      const scenario = { id:scenarioId, name:scenarioName||scenarioId.replace(/_/g,' '), description:scenarioDesc||'', module:modId };
      let browser = null;
      let plan;
      try {
        send(ws, 'agent_state', 'thinking');
        plan = await getPlan(scenario, runApp, ws);
      } catch (error) {
        send(ws, 'ui_testing_error', { message: `Test preparation failed: ${error.message}`, area: 'plan_preparation' });
        send(ws, 'agent_state', 'idle');
        return;
      }
      send(ws,'agent_state','running'); send(ws,'execution_start',{module:modId,scenario:scenarioId,app:runApp.name});
      phase(ws,`── ${modId} / ${scenarioName||scenarioId} ──`);
      try {
        browser = await launchChromium({ headless: false });
        const { result, healCount, healMeta } = await executeScenario(ws, plan, scenario, runApp.baseUrl, browser, runApp.id);
        const rpt = { status:result.status, healCount, scenarios:[{scenario,result,healCount,healMeta}], summary:{total:1,passed:(result.status==='success'&&!healCount)?1:0,failed:result.status==='failed'?1:0,skipped:0,healed:healCount} };
        send(ws,'report',rpt); st.lastRun = rpt; send(ws, 'modules', loadModulesForApp(runApp));
        recordOutcome(runApp.id, scenarioName||scenarioId, 'EXECUTE', [scenario]);
      } catch(e) { log(ws,e.message,'error'); send(ws,'execution_error',e.message); }
      finally { if(browser) await browser.close(); send(ws,'agent_state','idle'); }
      return;
    }

    // Run full module
    if (type === 'run_module') {
      const { module: modId, runnerId = 'ui', appId } = data;
      const runApp = appId ? getApp(appId) : st.currentApp;
      if (executionLeases.isBusy(runApp.id)) {
        send(ws, 'ui_testing_error', { message: 'Test Design certification is currently using this application.', area: 'execution' });
        return;
      }
      const docs = loadAllDocs(runApp.docsDir);
      const doc = docs.find(d=>d.name===modId);
      const scenarios = parseScenariosFromDoc(doc);
      if(!scenarios.length){send(ws,'chat_reply',{text:`No scenarios for "${modId}".`,intent:'warn'});send(ws,'agent_state','idle');return;}
      if (runnerId !== 'ui') {
        send(ws,'agent_state','running'); send(ws,'execution_start',{module:modId,scenario:'all',app:runApp.name,runner:runnerId});
        const rpt = await runSpecialistSuite(ws, runnerId, scenarios, runApp, 'module');
        if (rpt) st.lastRun = rpt;
        send(ws,'agent_state','idle');
        return;
      }
      const preparedPlans = new Map();
      try {
        send(ws, 'agent_state', 'thinking');
        for (const scenario of scenarios) {
          preparedPlans.set(`${scenario.module}:${scenario.id}`, await getPlan(scenario, runApp, ws));
        }
      } catch (error) {
        send(ws, 'ui_testing_error', { message: `Module preparation failed: ${error.message}`, area: 'plan_preparation' });
        send(ws, 'agent_state', 'idle');
        return;
      }
      send(ws,'agent_state','running'); send(ws,'execution_start',{module:modId,scenario:'all',app:runApp.name,runner:runnerId});
      const results=[]; let healed=0, browser=null;
      try {
        browser = await launchChromium({headless:false});
        for(const s of scenarios){
          phase(ws,`── ${s.name} ──`); send(ws,'scenario_start',s);
          try {
            const plan = preparedPlans.get(`${s.module}:${s.id}`);
            const {result,healCount,healMeta}=await executeScenario(ws,plan,s,runApp.baseUrl,browser,runApp.id);
            results.push({scenario:s,result,healCount,healMeta}); healed+=healCount;
          } catch (error) {
            log(ws, `Execution failed for ${s.name}: ${error.message}`, 'error');
            results.push({scenario:s,result:{status:'failed',results:[],error:error.message},healCount:0,healMeta:null});
          }
          await new Promise(r=>setTimeout(r,300));
        }
      } finally { if(browser) await browser.close(); }
      const passed=results.filter(r=>r.result.status==='success'&&!r.healCount).length, failed=results.filter(r=>r.result.status==='failed').length, skipped=results.filter(r=>r.result.status==='skipped').length;
      const rpt={status:failed===0?'success':'failed',healCount:healed,scenarios:results,summary:{total:results.length,passed,failed,skipped,healed}};
      send(ws,'report',rpt); st.lastRun=rpt; send(ws, 'modules', loadModulesForApp(runApp)); send(ws,'agent_state','idle'); return;
    }

    // Run regression
    if (type === 'run_regression') {
      const { runnerId = 'ui', appId } = data || {};
      const runApp = appId ? getApp(appId) : st.currentApp;
      if (executionLeases.isBusy(runApp.id)) {
        send(ws, 'ui_testing_error', { message: 'Test Design certification is currently using this application.', area: 'execution' });
        return;
      }
      const docs = loadAllDocs(runApp.docsDir);
      const all = [];
      docs.forEach(d=>all.push(...parseScenariosFromDoc(d)));
      if (runnerId !== 'ui') {
        send(ws,'agent_state','running'); send(ws,'execution_start',{module:'all',scenario:'regression',app:runApp.name,runner:runnerId});
        const rpt = await runSpecialistSuite(ws, runnerId, all, runApp, 'regression');
        if (rpt) st.lastRun = rpt;
        send(ws,'agent_state','idle');
        return;
      }
      const preparedPlans = new Map();
      try {
        send(ws, 'agent_state', 'thinking');
        for (const scenario of all) {
          preparedPlans.set(`${scenario.module}:${scenario.id}`, await getPlan(scenario, runApp, ws));
        }
      } catch (error) {
        send(ws, 'ui_testing_error', { message: `Regression preparation failed: ${error.message}`, area: 'plan_preparation' });
        send(ws, 'agent_state', 'idle');
        return;
      }
      send(ws,'agent_state','running'); send(ws,'execution_start',{module:'all',scenario:'regression',app:runApp.name,runner:runnerId});
      const results=[]; let healed=0, browser=null;
      try {
        browser=await launchChromium({headless:false});
        for(const s of all){
          phase(ws,`── ${s.module}/${s.name} ──`); send(ws,'scenario_start',s);
          try {
            const plan=preparedPlans.get(`${s.module}:${s.id}`);
            const {result,healCount,healMeta}=await executeScenario(ws,plan,s,runApp.baseUrl,browser,runApp.id);
            results.push({scenario:s,result,healCount,healMeta});healed+=healCount;
          } catch (error) {
            log(ws, `Execution failed for ${s.name}: ${error.message}`, 'error');
            results.push({scenario:s,result:{status:'failed',results:[],error:error.message},healCount:0,healMeta:null});
          }
          await new Promise(r=>setTimeout(r,300));
        }
      } finally{if(browser)await browser.close();}
      const passed=results.filter(r=>r.result.status==='success'&&!r.healCount).length,failed=results.filter(r=>r.result.status==='failed').length,skipped=results.filter(r=>r.result.status==='skipped').length;
      const rpt={type:'regression',status:failed===0?'success':'failed',healCount:healed,scenarios:results,summary:{total:results.length,passed,failed,skipped,healed}};
      send(ws,'report',rpt); st.lastRun=rpt; send(ws, 'modules', loadModulesForApp(runApp)); send(ws,'agent_state','idle'); return;
    }
  });

  ws.on('close', () => { workspaceStore.disconnect(ws); console.log('Client disconnected'); });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`QA Assistant:    http://localhost:${PORT}`);
  console.log(`TestApp:         http://localhost:${PORT}/testapp`);
  try { const r=repairMemory(); console.log(`[Memory] ${r.total} plans, ${r.changed} repaired.`); } catch {}
});

// ── DataApp standalone server on port 4001 ────────────────────────────────────
// Serves the DataApp HTML pages + proxies /api/dataapp/* to the same mock router.
// This way DataApp feels like a real separate application at localhost:4001.
const dataApp    = createDataApp({ root: ROOT });
const dataServer = createServer(dataApp);

const DATAAPP_PORT = process.env.DATAAPP_PORT || 4001;
dataServer.listen(DATAAPP_PORT, () => {
  console.log(`DataApp:         http://localhost:${DATAAPP_PORT}`);
});
