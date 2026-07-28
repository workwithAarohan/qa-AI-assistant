import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import fs from 'fs';
import crypto from 'crypto';
dotenv.config();

import { think, planFeature, generateAllScenarioSteps, fixSteps, recordOutcome, recordHeal, recordFailure } from '../agent.js';
import { runSteps } from '../executor.js';
import { validatePlan } from '../validator.js';
import { saveToMemory, findSimilarPlan, repairMemory } from '../memory.js';
import { loadAllDocs } from '../context.js';
import { captureBrowserContext } from '../browser-context.js';
import { classifyFailure, DECISION_META } from '../failure-classifier.js';
import { guardCheck, IDENTITY_ANCHOR } from '../guard.js';
import { generate as llm } from '../llm.js';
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
import { createWorkspaceStore, pushHistory } from '../workspaces/workspace-store.js';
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
import { createExplanationService } from '../explanations/explanation-service.js';
import { createExplanationHandler } from '../websocket-handlers/explanation-handler.js';
import { createQualityService } from '../quality/quality-service.js';
import { createHelpService } from '../knowledge/help-service.js';
import { routeAssistantMessage } from '../assistant/assistant-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const uiTestRepository = createUiTestRepository({ root: ROOT });
const featureSessionService = createFeatureSessionService({ repository: uiTestRepository });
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
}

// ── Per-connection state ──────────────────────────────────────────────────────
const workspaceStore = createWorkspaceStore();
const { getState, getWorkspace, getActiveContext } = workspaceStore;

function sendWorkspaceState(ws, st, app = getCurrentApp(st)) {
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

function moduleUrlFromDoc(docContent, fallbackUrl) {
  const urlM = String(docContent || '').match(/##\s*URL\s*\n(https?:\/\/[^\s]+)/i);
  return urlM?.[1] || fallbackUrl;
}

// ── Get or generate plan ──────────────────────────────────────────────────────
// ws is optional — when provided, logs generation progress to the execution panel
async function getPlan(scenario, app, ws = null, options = {}) {
  const allowMemorySave = options.allowMemorySave !== false && !scenario?.temporary;
  const logGen = (text, level = 'info') => {
    console.log(`[getPlan] ${text}`);
    if (ws) send(ws, 'log', { text, level });
  };

  if (Array.isArray(scenario?.preparedSteps) && scenario.preparedSteps.length) {
    const prepared = injectUrl({
      id: scenario.id,
      module: scenario.module,
      scenario: scenario.id,
      testCaseId: scenario.testCaseId,
      version: scenario.version,
      definitionHash: scenario.definitionHash,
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
  const scenarioBaseUrl = moduleUrlFromDoc(docCtx, app.baseUrl);

  if (ws) send(ws, 'log', { text: 'Capturing live browser DOM...', level: 'info' });
  const browserCtx = await captureBrowserContext(app.baseUrl).catch(() => '');

  if (ws) send(ws, 'log', { text: 'Asking LLM to generate test steps...', level: 'info' });

  let plan = null;
  let validationFeedback = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const batch = await generateAllScenarioSteps([scenario], docCtx, browserCtx, scenarioBaseUrl, validationFeedback);
    plan = injectUrl(batch[0], app.baseUrl);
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
    try {
      validatePlan(plan);
      validationFeedback = '';
      break;
    } catch (error) {
      validationFeedback = error.message;
      plan = null;
      if (attempt === 0) logGen(`Generated steps failed validation; retrying with strict action feedback.`, 'warn');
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
      phase(ws, '── Auto-healing ──');
      log(ws, 'Sending live DOM to LLM...', 'info');
      const healCtx  = buildHealCtx(finalPlan, result, failedSR, liveDom);
      const fixedRaw = await fixSteps(finalPlan, result.error, '', healCtx);
      const fixedPlan = splicePlan(finalPlan, fixedRaw, fi);
      validatePlan(fixedPlan);
      const fixedU = injectUrl(fixedPlan, baseUrl);
      const diff = computeDiff(finalPlan.steps, fixedU.steps);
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
            send(ws, 'design_intake_state', {
              ...superseded,
              artifacts: uiTestRepository.listArtifacts(currentApp.id, superseded.id),
            });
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
          send(ws, 'plan_progress', { layer: 'UI', scenario: { id: item.scenarioId, module: item.featureId }, status: item.steps?.length ? 'ready' : 'preparing', index, total: storedPlan.items.length });
          if (item.steps?.length) {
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
          });
          items.push({ ...item, steps: prepared.steps });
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
        send(ws, 'feature_session_state', { ...session, artifacts: uiTestRepository.listArtifacts(currentApp.id, session.id) });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_analysis' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'design_intake_chat') {
      try {
        send(ws, 'agent_state', 'thinking');
        const response = await featureSessionService.chatIntake(
          currentApp.id,
          data?.intakeId,
          String(data?.text || '').trim(),
          { messageId: data?.messageId },
        );
        const intake = {
          ...response.intake,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, response.intake.id),
        };
        send(ws, 'design_intake_state', intake);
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
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'resolve_design_intake_gap') {
      try {
        send(ws, 'agent_state', 'thinking');
        const intake = await featureSessionService.resolveIntakeGap(currentApp.id, data?.intakeId, data || {});
        send(ws, 'design_intake_state', {
          ...intake,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, intake.id),
        });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_gap' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'update_design_intake_cases') {
      try {
        const intake = featureSessionService.updateIntakeCases(currentApp.id, data?.intakeId, data || {});
        send(ws, 'design_intake_state', {
          ...intake,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, intake.id),
        });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_cases' });
      }
      return;
    }

    if (type === 'undo_design_intake_change') {
      try {
        const response = featureSessionService.undoIntakeChange(currentApp.id, data?.intakeId, data?.changeId);
        send(ws, 'design_intake_state', {
          ...response.intake,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, response.intake.id),
        });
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
        send(ws, 'agent_state', 'thinking');
        const session = featureSessionService.approveIntake(currentApp.id, data?.intakeId, data || {});
        const intake = uiTestRepository.getIntake(currentApp.id, data?.intakeId);
        send(ws, 'design_intake_state', {
          ...intake,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, intake.id),
          convertedSession: {
            ...session,
            artifacts: uiTestRepository.listArtifacts(currentApp.id, session.id),
          },
        });
        send(ws, 'feature_session_state', {
          ...session,
          artifacts: uiTestRepository.listArtifacts(currentApp.id, session.id),
          openStage: 'cases',
        });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake_approval' });
      } finally {
        send(ws, 'agent_state', 'idle');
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
          send(ws, 'design_intake_state', {
            ...intake,
            artifacts: uiTestRepository.listArtifacts(currentApp.id, intake.id),
          });
        }
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'design_intake' });
      }
      return;
    }

    if (type === 'approve_feature_session_cases') {
      try {
        const response = featureSessionService.approveProposedCases(currentApp.id, data?.sessionId, data || {});
        send(ws, 'feature_session_state', { ...response.session, artifacts: uiTestRepository.listArtifacts(currentApp.id, response.session.id) });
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
        send(ws, 'feature_session_state', { ...session, artifacts: uiTestRepository.listArtifacts(currentApp.id, session.id) });
      } catch (error) {
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_analysis' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'feature_session_chat') {
      try {
        send(ws, 'agent_state', 'thinking');
        let response = await featureSessionService.chat(
          currentApp.id,
          data?.sessionId,
          String(data?.text || '').trim(),
          { messageId: data?.messageId },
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
        send(ws, 'feature_session_state', { ...response.session, artifacts: uiTestRepository.listArtifacts(currentApp.id, response.session.id) });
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
        send(ws, 'ui_testing_error', { message: error.message, area: 'session_chat' });
      } finally {
        send(ws, 'agent_state', 'idle');
      }
      return;
    }

    if (type === 'undo_feature_session_change') {
      try {
        const response = featureSessionService.undoCaseChange(currentApp.id, data?.sessionId, data?.changeId);
        send(ws, 'feature_session_state', { ...response.session, artifacts: uiTestRepository.listArtifacts(currentApp.id, response.session.id) });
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
      const { plan, layerIndex } = data; // layerIndex = null means run all layers
      const runApp = st.currentApp;
      const layers = layerIndex != null ? [plan.layers[layerIndex]] : plan.layers;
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
              const p = await getPlan(scenarioWithRunner, runApp, ws, { allowMemorySave });
              if (scenarioWithRunner.temporary) {
                st.temporaryScenarioPlans[scenarioKeyId(layer.type, scenarioWithRunner)] = p;
              }
              browser = await launchChromium({ headless: false });
              const { result, healCount, healMeta } = await executeScenario(ws, p, scenarioWithRunner, runApp.baseUrl, browser, runApp.id, { allowMemorySave });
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
          send(ws, 'feature_session_state', { ...refreshedSession, artifacts: uiTestRepository.listArtifacts(runApp.id, session.id) });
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
      send(ws,'agent_state','running'); send(ws,'execution_start',{module:modId,scenario:scenarioId,app:runApp.name});
      phase(ws,`── ${modId} / ${scenarioName||scenarioId} ──`);
      const scenario = { id:scenarioId, name:scenarioName||scenarioId.replace(/_/g,' '), description:scenarioDesc||'', module:modId };
      let browser = null;
      try {
        const plan = await getPlan(scenario, runApp, ws);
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
      send(ws,'agent_state','running'); send(ws,'execution_start',{module:modId,scenario:'all',app:runApp.name,runner:runnerId});
      const docs = loadAllDocs(runApp.docsDir);
      const doc = docs.find(d=>d.name===modId);
      const scenarios = parseScenariosFromDoc(doc);
      if(!scenarios.length){send(ws,'chat_reply',{text:`No scenarios for "${modId}".`,intent:'warn'});send(ws,'agent_state','idle');return;}
      if (runnerId !== 'ui') {
        const rpt = await runSpecialistSuite(ws, runnerId, scenarios, runApp, 'module');
        if (rpt) st.lastRun = rpt;
        send(ws,'agent_state','idle');
        return;
      }
      const results=[]; let healed=0, browser=null;
      try {
        browser = await launchChromium({headless:false});
        for(const s of scenarios){
          phase(ws,`── ${s.name} ──`); send(ws,'scenario_start',s);
          try { const plan=await getPlan(s,runApp,ws); const {result,healCount,healMeta}=await executeScenario(ws,plan,s,runApp.baseUrl,browser,runApp.id); results.push({scenario:s,result,healCount,healMeta}); healed+=healCount; }
          catch(e){ log(ws,`Failed to get plan for ${s.name}: ${e.message}`,'error'); results.push({scenario:s,result:{status:'failed',results:[],error:e.message},healCount:0,healMeta:null}); }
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
      send(ws,'agent_state','running'); send(ws,'execution_start',{module:'all',scenario:'regression',app:runApp.name,runner:runnerId});
      const docs = loadAllDocs(runApp.docsDir);
      const all = [];
      docs.forEach(d=>all.push(...parseScenariosFromDoc(d)));
      if (runnerId !== 'ui') {
        const rpt = await runSpecialistSuite(ws, runnerId, all, runApp, 'regression');
        if (rpt) st.lastRun = rpt;
        send(ws,'agent_state','idle');
        return;
      }
      const results=[]; let healed=0, browser=null;
      try {
        browser=await launchChromium({headless:false});
        for(const s of all){
          phase(ws,`── ${s.module}/${s.name} ──`); send(ws,'scenario_start',s);
          try{const plan=await getPlan(s,runApp,ws);const {result,healCount,healMeta}=await executeScenario(ws,plan,s,runApp.baseUrl,browser,runApp.id);results.push({scenario:s,result,healCount,healMeta});healed+=healCount;}
          catch(e){log(ws,`Failed to get plan for ${s.name}: ${e.message}`,'error');results.push({scenario:s,result:{status:'failed',results:[],error:e.message},healCount:0,healMeta:null});}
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
