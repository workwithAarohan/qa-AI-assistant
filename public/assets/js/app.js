import { getSessionId } from './state.js';
import { createSocket } from './socket.js';
import { now, esc, toast, actionAttrs, bindActions } from './dom.js';
import { previewStepsForScenario, humanStep, humanTarget } from './features/execution.js';
import { normalizeApiConsoleStep, apiStatusText, formatJson } from './features/api-console.js';
import { shouldShowRunNote, shouldShowTechnicalDetail, naturalizeLog, humanLayer } from './features/logs.js';
import { reportSummaryText, isResultPassed, isResultFailed, isResultSkipped } from './features/reports.js';
import { renderMarkdown } from './features/chat.js';
import { classifyScenarioRunners } from './features/dashboard.js';
import { planHasRunnableScenarios, resultToPlanState, scenarioKey } from './features/planning.js';
import { applicationDisplay } from './features/applications.js';
import { testingScopeExplanation } from './features/testing-scope-explanation.js';
import { healingPresentation } from './features/healing.js';
import { initUiTesting } from './features/ui-testing.js';
import { initQualityWorkspace } from './features/quality-workspace.js';
import {
  GENERAL_ASSISTANT_KEY,
  assistantConversationLabel,
  orderedAssistantConversations,
} from './features/assistant-conversations.js';

// ── State ─────────────────────────────────────────────────────────────────────
const SESSION_ID = getSessionId();
const ws = createSocket();
let allScenarioData = [], currentTab = 'all', lastReportData = null, currentApp = null;
let apps = [], modules = [], customScenarios = [], planOpen = true;
let activeRunner = 'ui'; // currently selected test runner
let activeExecutionRunner = null;
let highlightedScenarios = [];
let planCompleted = false;
let apiConsole = { open:false, meta:null, steps:[], selected:0, summary:null, final:false, awaitingContinue:false };
let previewedScenarioKey = null;
let uiWorkspaces = {};
let suppressNextWorkspaceChatReply = false;
let activeWorkspace = 'overview';
let activeJourneyStage = 'select';
let executionTab = 'history';
let activeEntity = { type: null, id: null };
let activeUiRun = null;
let runElapsedTimer = null;
let activeRunRecoveryTimer = null;
let uiTesting = null;
let qualityWorkspace = null;
let activeSessionChatId = null;
let activeDesignIntake = null;
let assistantOpen = false;
let assistantBadge = null;
let activeExplanationContext = null;
let activeAssistantContextKey = null;
let activeAssistantContextLabel = null;
let assistantThreads = {};
let generalAssistantHistory = [];
let assistantConversationRegistry = {
  [GENERAL_ASSISTANT_KEY]: { type: 'general', label: 'General QA' },
};
let assistantConversationEntities = {};
let assistantViewedContexts = new Set();
let pendingChatFiles = [];
let renderedSessionMessageIds = new Set();
let sidebarCollapsed = localStorage.getItem('aegis.sidebar.collapsed') === 'true';
let assistantSidebarExpanded = false;
let assistantUserScrolledUp = false;
let assistantProgrammaticScroll = false;
const assistantStreams = new Map();
const streamedAssistantMessageIds = new Set();
const hydratedDesignIntakes = new Set();
const deferredIntakeMessages = new Map();
const deferredIntakeMessageIds = new Set();
const intakeQuestionPages = new Map();
const intakeQuestionAnalysisIds = new Map();

const DEFAULT_CHAT = `<div class="msg-wrap agent">
  <div class="bubble agent">Hi. Ask about AEGIS workflows, application behavior, or the evidence visible in your current quality workspace.</div>
  <span class="msg-ts">now</span>
</div>
<div class="assistant-starters" aria-label="Suggested questions">
  <button data-action="askAegis" data-args="%5B%22Tell%20me%20about%20this%20application.%22%5D"><span class="aura-mark" aria-hidden="true"></span><strong>Explore the application</strong></button>
  <button data-action="askAegis" data-args="%5B%22Summarize%20the%20latest%20QA%20result.%22%5D"><span class="aura-mark" aria-hidden="true"></span><strong>Review the latest result</strong></button>
  <button data-action="askAegis" data-args="%5B%22Help%20me%20plan%20a%20focused%20UI%20test.%22%5D"><span class="aura-mark" aria-hidden="true"></span><strong>Plan a test</strong></button>
</div>`;

const WORKSPACE_META = {
  overview: {
    title: 'Quality Overview',
    subtitle: 'Start work, review attention items, and understand the current application quality state.',
  },
  test_assets: {
    title: 'Test Library',
    subtitle: 'Find, prepare, and run reusable coverage across application features.',
  },
  test_design: {
    title: 'Test Design',
    subtitle: 'Design new coverage privately, then promote only the cases QA approves.',
  },
  executions: {
    title: 'Executions',
    subtitle: 'Follow active testing and inspect immutable historical evidence.',
  },
  quality_insights: {
    title: 'Quality Insights',
    subtitle: 'Use recorded evidence to find recurring failures, stale assets, and coverage gaps.',
  },
};

const LEGACY_VIEW_MAP = {
  ui_testing: { workspace: 'test_assets', stage: 'select' },
  feature_sessions: { workspace: 'test_design' },
  run_history: { workspace: 'executions', executionTab: 'history' },
  library: { workspace: 'test_assets', stage: 'select' },
  plan: { workspace: 'test_assets', stage: 'plan' },
  runs: { workspace: 'executions', executionTab: 'active' },
  sessions: { workspace: 'test_design' },
};

ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'session_init', data: { sessionId: SESSION_ID } }));
};

function setActiveRunner(r) {
  activeRunner = r;
  document.querySelectorAll('.runner-tab').forEach(t => t.classList.toggle('active', t.dataset.runner === r));
  const labels = { ui:'Run All (UI)', data:'Run All (Data)', api:'Run All (API)', perf:'Run All (Perf)' };
  const btn = document.getElementById('run-regression-btn');
  if (btn) btn.textContent = labels[r] || 'Run All';
  // Re-render dashboard to show only relevant scenarios for this runner
  if (modules.length) renderModules(modules);
}

// ── WebSocket ─────────────────────────────────────────────────────────────────
ws.onmessage = ({ data }) => {
  const { type, data: d } = JSON.parse(data);
  if (type === 'assistant_stream_start') return startAssistantStream(d);
  if (type === 'assistant_stream_delta') return appendAssistantStreamDelta(d);
  if (type === 'assistant_stream_reset') return resetAssistantStream(d);
  if (type === 'assistant_stream_end') return endAssistantStream(d);
  if (type === 'ui_testing_error' && String(d?.area || '').startsWith('design_intake')) {
    removeAssistantActivity();
    const intake = activeDesignIntake;
    if (intake && d?.gapId) {
      const gaps = intake.analysis?.gaps?.filter(gap => gap.blocking && !gap.selectedOptionId) || [];
      const invalidIndex = gaps.findIndex(gap => gap.id === d.gapId);
      if (invalidIndex >= 0) intakeQuestionPages.set(intake.id, invalidIndex);
    }
    renderDesignIntakeQuestion(intake);
  }
  if (uiTesting?.handleEvent(type, d)) return;
  if (type === 'apps')              renderApps(d);
  else if (type === 'modules')      renderModules(d);
  else if (type === 'agent_state')  setAgentState(d);
  else if (type === 'chat_reply')   renderChatReply(d);
  else if (type === 'execution_start') onExecStart(d);
  else if (type === 'scenario_start')  onScenarioStart(d);
  else if (type === 'execution_plan')  renderPlan(d.steps);
  else if (type === 'step')         updateStep(d.index, d.status, d.step);
  else if (type === 'log')          addLog(d.text, d.level);
  else if (type === 'plan_progress') updatePlanProgress(d);
  else if (type === 'ui_run_state') handleUiRunState(d);
  else if (type === 'heal_prompt')  showHealCard(d);
  else if (type === 'test_plan_proposal') showPlanProposal(d);
  else if (type === 'heal_diff')    pendingDiff = d;
  else if (type === 'heal_failed')  hideHealCard();
  else if (type === 'report')       showReport(d);
  else if (type === 'api_console_continue_required') promptApiConsoleContinue(d);
  else if (type === 'execution_error') { addLog('Error: ' + d, 'error'); setAgentState('idle'); }
  else if (type === 'new_custom_scenario') addCustomScenario(d);
  else if (type === 'temp_scenario_save_prompt') showTemporaryScenarioSavePrompt(d);
  else if (type === 'conversation_history') restoreConversation(d);
  else if (type === 'workspace_state') restoreWorkspaceState(d);
  else if (type === 'explanation_facts') handleExplanationFacts(d);
  else if (type === 'explanation_result') handleExplanationResult(d);
  else if (type === 'explanation_fallback') handleExplanationFallback(d);
};

function switchWorkspaceTab(tab) {
  const legacy = LEGACY_VIEW_MAP[tab];
  const next = legacy?.workspace || (WORKSPACE_META[tab] ? tab : 'overview');
  if (next === 'test_assets' && !legacy?.stage) activeJourneyStage = 'select';
  else if (legacy?.stage) activeJourneyStage = legacy.stage;
  if (legacy?.executionTab) executionTab = legacy.executionTab;
  activeWorkspace = next;
  renderWorkspaceNavigation();
  saveCurrentUiWorkspace();
}

function switchJourneyStage(stage) {
  const button = document.querySelector(`.journey-step[data-journey-stage="${stage}"]`);
  if (!button || button.disabled) return;
  activeWorkspace = 'test_assets';
  activeJourneyStage = stage;
  renderWorkspaceNavigation();
  saveCurrentUiWorkspace();
}

function switchExecutionTab(tab) {
  if (!['active', 'history'].includes(tab)) return;
  executionTab = tab;
  activeWorkspace = 'executions';
  renderWorkspaceNavigation();
  saveCurrentUiWorkspace();
}

function renderWorkspaceNavigation() {
  document.querySelectorAll('.workspace-tab').forEach(button => button.classList.toggle('active', button.dataset.workspaceTab === activeWorkspace));
  const activePanel = activeWorkspace === 'test_assets'
    ? activeJourneyStage
    : activeWorkspace === 'executions'
      ? (executionTab === 'active' ? 'run' : 'execution_history')
      : activeWorkspace;
  document.querySelectorAll('.workspace-panel').forEach(panel => {
    panel.classList.toggle('active', panel.dataset.panel === activePanel);
  });
  const journey = document.getElementById('journey-nav');
  if (journey) journey.hidden = activeWorkspace !== 'test_assets' || (!uiTesting?.hasSelection?.() && !uiTesting?.getActivePlanId?.());
  const executionTabs = document.getElementById('execution-tabs');
  if (executionTabs) executionTabs.hidden = activeWorkspace !== 'executions';
  document.querySelectorAll('[data-execution-tab]').forEach(button => button.classList.toggle('active', button.dataset.executionTab === executionTab));
  document.querySelectorAll('.journey-step').forEach(button => button.classList.toggle('active', button.dataset.journeyStage === activeJourneyStage));
  const meta = WORKSPACE_META[activeWorkspace];
  document.getElementById('workspace-scroll')?.classList.toggle('test-design-scroll', activeWorkspace === 'test_design');
  const title = document.getElementById('workspace-title');
  const subtitle = document.getElementById('workspace-subtitle');
  if (title) title.textContent = meta.title;
  if (subtitle) subtitle.textContent = meta.subtitle;
  const sessionButton = document.getElementById('new-session-header');
  if (sessionButton) sessionButton.hidden = activeWorkspace !== 'test_design';
  uiTesting?.setWorkspace(activeWorkspace);
  if (assistantOpen) requestAnimationFrame(prepareAssistantForCurrentContext);
  if (activeWorkspace === 'executions' && executionTab === 'history') uiTesting?.loadRunHistory();
  if (activeWorkspace === 'overview') qualityWorkspace?.loadOverview();
  if (activeWorkspace === 'quality_insights') qualityWorkspace?.loadInsights();
  updateJourneyNavigation();
}

function updateJourneyNavigation() {
  const hasPlan = !!currentPlan;
  const hasRun = !!activeUiRun || !!lastReportData;
  const planButton = document.querySelector('.journey-step[data-journey-stage="plan"]');
  const runButton = document.querySelector('.journey-step[data-journey-stage="run"]');
  if (planButton) planButton.disabled = !hasPlan;
  if (runButton) runButton.disabled = !hasRun;
  document.getElementById('journey-plan-note').textContent = hasPlan
    ? `${(currentPlan.layers || []).flatMap(layer => layer.scenarios || []).length} test${(currentPlan.layers || []).flatMap(layer => layer.scenarios || []).length === 1 ? '' : 's'} selected`
    : 'No active plan';
  const runStatus = activeUiRun?.status || lastReportData?.status;
  document.getElementById('journey-run-note').textContent = runStatus === 'running'
    ? `${activeUiRun.completed || 0}/${activeUiRun.total || 0} complete`
    : runStatus === 'success' ? 'Latest run passed' : runStatus === 'failed' ? 'Latest run failed' : 'Not started';
  document.querySelectorAll('.journey-step').forEach(button => {
    const order = { select: 0, plan: 1, run: 2 };
    button.classList.toggle('complete', !button.disabled && order[button.dataset.journeyStage] < order[activeJourneyStage]);
  });
}

function formatElapsed(milliseconds = 0) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderActiveRunBar() {
  const bar = document.getElementById('active-run-bar');
  if (!bar) return;
  const running = activeUiRun?.status === 'running';
  bar.hidden = !running;
  clearInterval(runElapsedTimer);
  runElapsedTimer = null;
  if (!running) return;
  document.getElementById('active-run-name').textContent = activeUiRun.planName || 'UI test run';
  document.getElementById('active-run-progress').textContent = `${activeUiRun.completed || 0} of ${activeUiRun.total || 0} tests complete`;
  const updateElapsed = () => {
    const elapsed = Date.now() - new Date(activeUiRun.startedAt || Date.now()).getTime();
    document.getElementById('active-run-elapsed').textContent = formatElapsed(elapsed);
  };
  updateElapsed();
  runElapsedTimer = setInterval(updateElapsed, 1000);
}

function handleUiRunState(runState, { restore = false } = {}) {
  const starting = runState?.status === 'running' && activeUiRun?.status !== 'running';
  const featureSessionRun = uiTesting?.isFeatureSessionPlanId?.(runState?.planId);
  activeUiRun = runState || null;
  if (runState?.status !== 'running') {
    clearInterval(activeRunRecoveryTimer);
    activeRunRecoveryTimer = null;
  }
  renderActiveRunBar();
  updateJourneyNavigation();
  uiTesting?.handleRunState?.(runState);
  if (starting && !restore && !featureSessionRun) {
    activeWorkspace = 'executions';
    executionTab = 'active';
    renderWorkspaceNavigation();
  } else if (starting && !restore && featureSessionRun) {
    activeWorkspace = 'test_design';
    renderWorkspaceNavigation();
  } else if (!restore && runState?.status !== 'running' && activeWorkspace === 'executions' && !featureSessionRun) {
    executionTab = 'active';
    renderWorkspaceNavigation();
  }
  if (!restore) saveCurrentUiWorkspace();
}

function reportFromRunRecord(run) {
  return {
    type: 'plan',
    status: run.status,
    runId: run.id,
    uiPlanId: run.planId || null,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    durationMs: run.durationMs,
    healCount: run.summary?.healed || 0,
    summary: run.summary || {},
    scenarios: (run.results || []).map(item => ({
      scenario: {
        id: item.scenarioId,
        name: item.scenarioName,
        module: item.featureId || item.layer || 'UI',
        testCaseId: item.testCaseId || null,
      },
      result: { status: item.status, error: item.error || null, results: [] },
      healCount: item.healCount || 0,
      healMeta: item.healing || null,
      layer: item.layer || 'UI',
    })),
  };
}

function recoverActiveRun(appId, runId) {
  clearInterval(activeRunRecoveryTimer);
  const poll = async () => {
    if (currentApp?.id !== appId || activeUiRun?.id !== runId || activeUiRun?.status !== 'running') return;
    try {
      const response = await fetch(`/api/apps/${encodeURIComponent(appId)}/ui-testing/runs/${encodeURIComponent(runId)}`);
      if (response.status === 404) return;
      if (!response.ok) throw new Error(`Run recovery failed (${response.status})`);
      const run = await response.json();
      const report = reportFromRunRecord(run);
      renderReportState(report, { silent: true });
      document.getElementById('exec-scenario-name').textContent = run.planName || 'UI test plan';
      handleUiRunState({
        ...activeUiRun,
        status: run.status,
        completed: run.summary?.total || run.results?.length || activeUiRun.total,
        completedAt: run.completedAt,
        durationMs: run.durationMs,
        summary: run.summary,
      });
    } catch {
      // The active bar keeps its last known state and retries while the run is executing.
    }
  };
  poll();
  activeRunRecoveryTimer = setInterval(poll, 1500);
}

function viewActiveRun() {
  if (uiTesting?.isFeatureSessionPlanId?.(activeUiRun?.planId)) {
    activeWorkspace = 'test_design';
    renderWorkspaceNavigation();
    uiTesting.showActiveFeatureSessionRun?.();
    saveCurrentUiWorkspace();
    return;
  }
  activeWorkspace = 'executions';
  executionTab = 'active';
  renderWorkspaceNavigation();
  saveCurrentUiWorkspace();
}

function setDashboardHighlights(scenarios = []) {
  highlightedScenarios = scenarios.map(s => `${s.module}:${s.id}`);
  if (modules.length) renderModules(modules);
}

// ── App management ────────────────────────────────────────────────────────────
function renderApps(list) {
  apps = list;
  if (!currentApp) currentApp = list[0];
  document.getElementById('app-list').innerHTML = list.map(a => `
    <div class="app-item ${currentApp?.id === a.id ? 'active' : ''}" ${actionAttrs('selectApp', [a.id])}>
      <div class="app-item-icon" style="background:#${a.color}">${a.icon}</div>
      <div><div class="app-item-name">${esc(a.name)}</div><div class="app-item-desc">${esc(a.description)}</div></div>
    </div>`).join('');
  const display = applicationDisplay(currentApp);
  document.getElementById('app-switcher-icon').textContent = display.icon;
  document.getElementById('app-switcher-icon').style.background = '#' + display.color;
  document.getElementById('app-switcher-name').textContent = display.name;
  updateChatPlaceholder('idle');
  uiTesting?.refresh(currentApp?.id).catch(error => toast(error.message));
}

function selectApp(id) {
  const a = apps.find(x => x.id === id);
  if (!a || a.id === currentApp?.id) { toggleAppOverlay(); return; }
  saveCurrentUiWorkspace();
  currentApp = a;
  document.getElementById('app-switcher-icon').textContent = a.icon;
  document.getElementById('app-switcher-icon').style.background = '#' + a.color;
  document.getElementById('app-switcher-name').textContent = a.name;
  document.querySelectorAll('.app-item').forEach(el => el.classList.toggle('active', el.querySelector('.app-item-name').textContent === a.name));
  resetWorkspaceUi();
  suppressNextWorkspaceChatReply = true;
  ws.send(JSON.stringify({ type: 'set_app', data: id }));
  toggleAppOverlay();
  updateChatPlaceholder('app');
}

function toggleAppOverlay() { document.getElementById('app-overlay').classList.toggle('open'); }
function handleOverlayClick(e) { if (e.target === document.getElementById('app-overlay')) toggleAppOverlay(); }
function toggleAssistant() {
  if (!assistantOpen) {
    if (assistantBadge?.context && !activeExplanationContext) {
      openExplanation(assistantBadge.context);
      return;
    }
    prepareAssistantForCurrentContext();
    setAssistantOpen(true);
    return;
  }
  setAssistantOpen(false);
}
function closeAssistant() { setAssistantOpen(false); }

function saveCurrentUiWorkspace() {
  if (!currentApp?.id) return;
  uiWorkspaces[currentApp.id] = {
    activeRunner,
    workspace: activeWorkspace,
    executionTab,
    activeEntity,
    uiJourney: {
      stage: activeJourneyStage,
      activePlanId: uiTesting?.getActivePlanId?.() || currentPlan?.uiPlanId || null,
      activeRunId: activeUiRun?.id || lastReportData?.runId || null,
      runStatus: activeUiRun?.status || lastReportData?.status || null,
      editingPlanId: uiTesting?.getEditingPlanId?.() || null,
      previewCaseId: uiTesting?.getPreviewCaseId?.() || null,
    },
    highlightedScenarios: [...highlightedScenarios],
    previewedScenarioKey,
    currentPlan,
    planLayerStates: { ...planLayerStates },
    planScenarioStates: { ...planScenarioStates },
    skippedPlanLayers: [...skippedPlanLayers],
    planCompleted,
    activeUiRun,
    pendingTemporarySavePrompt,
    allScenarioData,
    lastReportData,
    currentTab,
    chatHtml: document.getElementById('chat-msgs')?.innerHTML || '',
    assistant: {
      open: assistantOpen,
      statusBadge: assistantBadge,
      activeContextKey: activeAssistantContextKey,
      activeContext: activeExplanationContext,
      activeSessionId: activeSessionChatId,
      activeDesignIntake,
      activeContextLabel: activeAssistantContextLabel,
      threads: assistantThreads,
      conversations: assistantConversationRegistry,
      viewedContexts: [...assistantViewedContexts],
    },
    healHtml: document.getElementById('heal-card')?.innerHTML || '',
    healVisible: document.getElementById('heal-card')?.style.display === 'block',
    logHtml: document.getElementById('log-stream')?.innerHTML || '',
  };
  try { sessionStorage.setItem(`aegis.ui-workspace.${currentApp.id}`, JSON.stringify(uiWorkspaces[currentApp.id])); } catch {}
}

function resetWorkspaceUi() {
  highlightedScenarios = [];
  previewedScenarioKey = null;
  currentPlan = null;
  planLayerStates = {};
  planScenarioStates = {};
  skippedPlanLayers = new Set();
  planCompleted = false;
  pendingTemporarySavePrompt = null;
  allScenarioData = [];
  lastReportData = null;
  activeUiRun = null;
  assistantOpen = false;
  assistantSidebarExpanded = false;
  assistantBadge = null;
  activeExplanationContext = null;
  activeAssistantContextKey = null;
  activeAssistantContextLabel = null;
  assistantThreads = {};
  generalAssistantHistory = [];
  assistantConversationRegistry = {
    [GENERAL_ASSISTANT_KEY]: { type: 'general', label: 'General QA' },
  };
  assistantConversationEntities = {};
  assistantViewedContexts = new Set();
  activeSessionChatId = null;
  activeDesignIntake = null;
  pendingChatFiles = [];
  renderedSessionMessageIds = new Set();
  clearInterval(runElapsedTimer);
  runElapsedTimer = null;
  clearInterval(activeRunRecoveryTimer);
  activeRunRecoveryTimer = null;
  currentTab = 'all';
  resetApiConsole();
  hideHealCard();
  document.getElementById('quick-chips').style.display = 'none';
  document.getElementById('log-stream').innerHTML = '';
  document.getElementById('chat-msgs').innerHTML = DEFAULT_CHAT;
  renderPendingChatFiles();
  clearPlanningWorkspace();
  document.getElementById('pw-run-all').style.display = 'none';
  document.getElementById('stats-bar').style.display = 'none';
  document.getElementById('explain-result-btn').hidden = true;
  document.getElementById('ui-plan-explain').hidden = true;
  document.getElementById('exec-scenario-name').textContent = 'No test running';
  document.getElementById('exec-state-badge').className = '';
  document.getElementById('exec-state-badge').textContent = 'idle';
  document.getElementById('exec-runner-badge').style.display = 'none';
  document.getElementById('plan-section').style.display = 'none';
  document.getElementById('drawer').classList.remove('open');
  renderAssistantState();
  renderActiveRunBar();
  activeWorkspace = 'overview';
  activeJourneyStage = 'select';
  executionTab = 'history';
  activeEntity = { type: null, id: null };
  qualityWorkspace?.reset();
  renderWorkspaceNavigation();
}

function restoreWorkspaceState(state = {}) {
  if (!state.appId) return;
  const a = apps.find(x => x.id === state.appId);
  if (a) {
    currentApp = a;
    document.getElementById('app-switcher-icon').textContent = a.icon;
    document.getElementById('app-switcher-icon').style.background = '#' + a.color;
    document.getElementById('app-switcher-name').textContent = a.name;
    document.querySelectorAll('.app-item').forEach(el => el.classList.toggle('active', el.querySelector('.app-item-name').textContent === a.name));
  }

  let persistedLocal = {};
  try { persistedLocal = JSON.parse(sessionStorage.getItem(`aegis.ui-workspace.${state.appId}`) || '{}'); } catch {}
  const local = uiWorkspaces[state.appId] || persistedLocal;
  activeRunner = local.activeRunner || 'ui';
  setActiveRunner(activeRunner);
  highlightedScenarios = local.highlightedScenarios || [];
  previewedScenarioKey = local.previewedScenarioKey || null;
  planLayerStates = local.planLayerStates || {};
  planScenarioStates = local.planScenarioStates || {};
  skippedPlanLayers = new Set(local.skippedPlanLayers || []);
  planCompleted = !!local.planCompleted;
  activeUiRun = state.activeRun || local.activeUiRun || null;
  const shouldRecoverActiveRun = !state.activeRun && activeUiRun?.status === 'running';
  pendingTemporarySavePrompt = state.pendingScenarioSaves?.length
    ? { scenarios: state.pendingScenarioSaves.map(p => p.scenario || p) }
    : (local.pendingTemporarySavePrompt || null);
  const localAssistant = local.assistant || {};
  assistantOpen = !!localAssistant.open;
  assistantSidebarExpanded = false;
  assistantBadge = localAssistant.statusBadge?.type === 'plan' ? null : (localAssistant.statusBadge || null);
  assistantThreads = { ...(localAssistant.threads || {}), ...(state.assistantState?.threads || {}) };
  assistantConversationRegistry = {
    [GENERAL_ASSISTANT_KEY]: { type: 'general', label: 'General QA' },
    ...(localAssistant.conversations || {}),
  };
  for (const [key, thread] of Object.entries(assistantThreads)) {
    assistantConversationRegistry[key] ||= {
      type: thread.context?.type || 'explanation',
      label: assistantConversationLabel(key, thread.context || {}),
      context: thread.context || null,
      updatedAt: thread.updatedAt || null,
    };
  }
  assistantViewedContexts = new Set(localAssistant.viewedContexts || []);
  activeAssistantContextKey = state.assistantState?.activeContextKey || localAssistant.activeContextKey || GENERAL_ASSISTANT_KEY;
  activeExplanationContext = assistantThreads[activeAssistantContextKey]?.context || localAssistant.activeContext || null;
  activeSessionChatId = localAssistant.activeSessionId || null;
  activeDesignIntake = localAssistant.activeDesignIntake || null;
  activeAssistantContextLabel = localAssistant.activeContextLabel || null;
  document.getElementById('log-stream').innerHTML = local.logHtml || '';
  if (local.healHtml) {
    const healCard = document.getElementById('heal-card');
    healCard.innerHTML = local.healHtml;
    healCard.style.display = local.healVisible ? 'block' : 'none';
  }

  if (state.currentPlan) {
    currentPlan = state.currentPlan;
    renderPlanningWorkspace(currentPlan);
  } else {
    currentPlan = null;
    clearPlanningWorkspace();
  }

  const restoredReport = state.lastRun || local.lastReportData || null;
  if (restoredReport) {
    renderReportState(restoredReport, { silent: true });
  } else {
    allScenarioData = [];
    lastReportData = null;
    document.getElementById('stats-bar').style.display = 'none';
  }

  if (modules.length) renderModules(modules);
  const legacy = LEGACY_VIEW_MAP[local.workspace || local.activeWorkspace];
  activeWorkspace = local.workspace && WORKSPACE_META[local.workspace]
    ? local.workspace
    : legacy?.workspace || 'overview';
  executionTab = ['active', 'history'].includes(local.executionTab)
    ? local.executionTab
    : legacy?.executionTab || (activeUiRun?.status === 'running' ? 'active' : 'history');
  activeEntity = local.activeEntity || { type: null, id: null };
  activeJourneyStage = local.uiJourney?.stage || legacy?.stage || (state.currentPlan ? 'plan' : 'select');
  const hasRestorablePlan = !!(state.currentPlan || local.uiJourney?.activePlanId);
  if (activeJourneyStage === 'plan' && !hasRestorablePlan) activeJourneyStage = 'select';
  if (activeJourneyStage === 'run' && !state.lastRun && !activeUiRun && !local.uiJourney?.activeRunId) {
    activeJourneyStage = hasRestorablePlan ? 'plan' : 'select';
  }
  if (activeWorkspace === 'test_assets' && activeJourneyStage === 'run') {
    activeWorkspace = 'executions';
    executionTab = activeUiRun?.status === 'running' ? 'active' : 'history';
  }
  renderActiveRunBar();
  renderWorkspaceNavigation();
  if (activeAssistantContextKey && assistantThreads[activeAssistantContextKey]) {
    prepareAssistantCanvas(activeAssistantContextKey, { force: true });
    renderExplanationThread(activeAssistantContextKey);
  } else if (!activeDesignIntake?.id && !activeSessionChatId) {
    renderGeneralAssistantConversation({ force: true });
  }
  renderAssistantState();
  if (!activeDesignIntake?.id) scrollAssistantToLatest({ contextKey: activeAssistantContextKey });
  if (shouldRecoverActiveRun) recoverActiveRun(state.appId, activeUiRun.id);
  const restorableDesignIntakeId = sessionStorage.getItem(`aegis.design-intake.${state.appId}`)
    || activeDesignIntake?.id;
  const restorableDesignIntake = restorableDesignIntakeId
    ? fetch(`/api/apps/${encodeURIComponent(state.appId)}/ui-testing/intakes/${encodeURIComponent(restorableDesignIntakeId)}`)
      .then(response => response.ok ? response.json() : Promise.reject(new Error('Test Design intake not found.')))
    : null;
  uiTesting?.refresh(state.appId, local.uiJourney || {}).then(async () => {
    if (restorableDesignIntake) {
      try {
        const intake = await restorableDesignIntake;
        uiTesting?.showDesignIntake?.(intake);
        activeDesignIntake = intake;
        showDesignIntakeConversation(intake, { passive: true });
      } catch {
        activeDesignIntake = null;
        renderAttachedAssistantContext();
      }
    }
  }).catch(error => toast(error.message));
  updateChatPlaceholder(currentPlan ? 'planning' : 'idle');
}

// ── Module rendering ──────────────────────────────────────────────────────────
const MOD_COLORS = { login:'4F46E5', dashboard:'0891B2', projects:'059669', profile:'D97706', navigation:'7C3AED' };
const MOD_ICONS  = { login:'🔐', dashboard:'📊', projects:'📁', profile:'👤', navigation:'🧭' };

// Classify which runners apply to each scenario
// UI = browser interaction; data = backend-driven tables; api = contract tests; perf = perf


function renderModules(list) {
  modules = list;
  document.getElementById('dash-app-badge').textContent = currentApp?.name || '—';
  const grid = document.getElementById('modules-grid');
  grid.innerHTML = '';
  let total = 0, totalCached = 0, totalVisible = 0;
  list.forEach(mod => {
    // Filter scenarios by active runner
    const visibleScenarios = mod.scenarios.filter(s => {
      const applicable = classifyScenarioRunners(s.id, mod.id);
      return applicable.includes(activeRunner);
    });

    // Always show module card but dim if no scenarios for this runner
    total += mod.scenarios.length;
    totalVisible += visibleScenarios.length;
    totalCached += mod.cachedCount;
    const color = MOD_COLORS[mod.id] || '6366F1';
    const icon  = MOD_ICONS[mod.id]  || '🧪';
    const modHighlighted = visibleScenarios.some(s => highlightedScenarios.includes(`${mod.id}:${s.id}`));
    const card = document.createElement('div');
    card.className = `mod-card ${modHighlighted ? 'highlight' : ''}`;
    card.innerHTML = `
      <div class="mod-card-header">
        <div class="mod-icon" style="background:rgba(${hexToRgb(color)},0.15)">${icon}</div>
        <div class="mod-meta">
          <div class="mod-name">${esc(mod.name)}</div>
          <div class="mod-desc">${esc(mod.description || mod.url || '')}</div>
        </div>
        ${visibleScenarios.length ? `<button class="mod-run-all" ${actionAttrs('runModule', [mod.id])}>Run all</button>` : ''}
      </div>
      <div class="mod-scenarios">
        ${visibleScenarios.map(s => `
          <div class="scen-row ${highlightedScenarios.includes(`${mod.id}:${s.id}`) || previewedScenarioKey === `${mod.id}:${s.id}` ? 'highlight' : ''}" ${actionAttrs('previewScenario', [mod.id, s.id, s.name, s.description])}>
            <div class="scen-dot ${s.cached ? 'cached' : ''}"></div>
            <span class="scen-name">${esc(s.name)}</span>
            <span class="scen-desc">${esc(s.description)}</span>
            <button class="scen-run-btn" ${actionAttrs('runScenario', [mod.id, s.id, s.name, s.description], { stop:true })}>▶ Run</button>
          </div>`).join('')}
        ${visibleScenarios.length === 0 ? `<div style="font-size:11px;color:var(--t3);padding:6px 8px">No ${activeRunner.toUpperCase()} scenarios in this module.</div>` : ''}
      </div>`;
    grid.appendChild(card);
  });
  document.getElementById('reg-total').textContent = total;
  document.getElementById('reg-cached').textContent = totalCached;
  document.getElementById('run-regression-btn').style.display = totalVisible ? '' : 'none';
}

function hexToRgb(hex) {
  const r = parseInt(hex.slice(0,2),16), g = parseInt(hex.slice(2,4),16), b = parseInt(hex.slice(4,6),16);
  return `${r},${g},${b}`;
}

// ── Custom scenarios ──────────────────────────────────────────────────────────
function addCustomScenario(s) {
  customScenarios.push(s);
  const sec = document.getElementById('custom-section');
  const list = document.getElementById('custom-list');
  sec.style.display = 'block';
  const card = document.createElement('div');
  card.className = 'custom-card';
  card.innerHTML = `<div class="custom-badge">custom</div><div class="custom-info"><div class="custom-name">${esc(s.name)}</div><div class="custom-desc">${esc(s.description)}</div></div><button class="custom-run" ${actionAttrs('runScenario', [s.module, s.id, s.name, s.description])}>▶ Run</button>`;
  list.appendChild(card);
}

// ── Run triggers ──────────────────────────────────────────────────────────────
function previewScenario(module, scenarioId, scenarioName, scenarioDesc, runner = activeRunner) {
  const savedSteps = getSavedPreviewSteps({ module, id: scenarioId });
  if (!savedSteps.length) {
    previewedScenarioKey = null;
    if (modules.length) renderModules(modules);
    document.getElementById('plan-section').style.display = 'none';
    document.getElementById('exec-scenario-name').textContent = 'No saved preview';
    document.getElementById('exec-state-badge').className = '';
    document.getElementById('exec-state-badge').textContent = 'idle';
    toast('No saved preview steps for this scenario yet. Run it once to create memory.');
    return;
  }
  previewedScenarioKey = `${module}:${scenarioId}`;
  if (modules.length) renderModules(modules);
  const scenario = findModuleScenario(module, scenarioId) || { id: scenarioId, name: scenarioName || scenarioId.replace(/_/g,' '), module, description: scenarioDesc || '' };
  showExecutionPreview(scenario, runner, savedSteps);
}

function previewScenarioFromPlan(layerType, runner, module, scenarioId, scenarioName, scenarioDesc) {
  const scenario = findScenarioInCurrentPlan(layerType, module, scenarioId) || { id: scenarioId, name: scenarioName || scenarioId.replace(/_/g,' '), module, description: scenarioDesc || '' };
  const savedSteps = getSavedPreviewSteps(scenario);
  if (!savedSteps.length) {
    document.getElementById('plan-section').style.display = 'none';
    document.getElementById('exec-scenario-name').textContent = 'No saved preview';
    document.getElementById('exec-state-badge').className = '';
    document.getElementById('exec-state-badge').textContent = 'idle';
    toast('No saved preview steps for this scenario yet. Run it once to create memory.');
    return;
  }
  showExecutionPreview(scenario, runner || runnerForLayer(layerType), savedSteps);
}

function findModuleScenario(module, scenarioId) {
  return modules
    .find(m => String(m.id) === String(module))
    ?.scenarios
    ?.find(s => String(s.id) === String(scenarioId)) || null;
}

function getSavedPreviewSteps(scenario = {}) {
  if (scenario.cached && Array.isArray(scenario.memorySteps)) return scenario.memorySteps;
  const stored = findModuleScenario(scenario.module, scenario.id || scenario.name);
  return stored?.cached && Array.isArray(stored.memorySteps) ? stored.memorySteps : [];
}

function runnerForLayer(layerType) {
  return ({ API:'api', DATA_VALIDATION:'data', UI:'ui', PERFORMANCE:'perf' })[layerType] || activeRunner;
}

function runScenario(module, scenarioId, scenarioName, scenarioDesc, forceRunner) {
  resetExec();
  addLog(`Executing ${scenarioName || scenarioId} in ${module}.`, 'phase');
  const runner = forceRunner || activeRunner;
  if (runner === 'ui') {
    // Standard Playwright scenario execution
    ws.send(JSON.stringify({ type: 'run_scenario', data: { module, scenarioId, scenarioName, scenarioDesc, appId: currentApp?.id } }));
  } else {
    // Runner-specific execution (data / api / perf)
    ws.send(JSON.stringify({ type: 'run_with_runner', data: {
      runnerId: runner,
      appId: currentApp?.id,
      scenario: { id: scenarioId, name: scenarioName || scenarioId.replace(/_/g,' '), module, description: scenarioDesc || '' },
    }}));
  }
}
function runModule(modId) {
  resetExec();
  addLog(`Executing all ${activeRunner.toUpperCase()} checks in ${modId}.`, 'phase');
  ws.send(JSON.stringify({ type: 'run_module', data: { module: modId, runnerId: activeRunner, appId: currentApp?.id } }));
}
function runRegression() {
  resetExec();
  addLog(`Executing the full ${activeRunner.toUpperCase()} suite.`, 'phase');
  ws.send(JSON.stringify({ type: 'run_regression', data: { runnerId: activeRunner, appId: currentApp?.id } }));
}

// ── Contextual assistant ─────────────────────────────────────────────────────
function assistantCanvasKey() {
  return document.getElementById('chat-msgs')?.dataset.assistantThreadKey || GENERAL_ASSISTANT_KEY;
}

function registerAssistantConversation(key, entry = {}, entity = null) {
  if (!key) return;
  const current = assistantConversationRegistry[key] || {};
  assistantConversationRegistry[key] = {
    ...current,
    ...entry,
    label: assistantConversationLabel(key, { ...current, ...entry }),
    updatedAt: entry.updatedAt || current.updatedAt || new Date().toISOString(),
  };
  if (entity) assistantConversationEntities[key] = entity;
  renderAssistantConversationPicker();
}

function renderAssistantConversationPicker() {
  const select = document.getElementById('assistant-conversation-select');
  if (!select) return;
  const activeKey = assistantCanvasKey();
  const options = orderedAssistantConversations(assistantConversationRegistry, activeKey);
  select.innerHTML = options.map(item => `<option value="${esc(item.key)}">${esc(item.label)}</option>`).join('');
  select.value = options.some(item => item.key === activeKey) ? activeKey : GENERAL_ASSISTANT_KEY;
  select.disabled = assistantStreams.size > 0;
  const newChat = document.getElementById('assistant-new-chat');
  if (newChat) newChat.disabled = assistantStreams.size > 0;
}

function prepareAssistantCanvas(key, { force = false } = {}) {
  const messages = document.getElementById('chat-msgs');
  if (!messages) return false;
  if (!force && assistantCanvasKey() === key) return false;
  removeAssistantActivity();
  for (const stream of assistantStreams.values()) {
    if (stream.raf) window.cancelAnimationFrame(stream.raf);
  }
  assistantStreams.clear();
  messages.innerHTML = '';
  messages.dataset.assistantThreadKey = key;
  renderedSessionMessageIds = new Set();
  assistantUserScrolledUp = false;
  setAssistantJumpVisible(false);
  return true;
}

function renderGeneralAssistantConversation({ force = false } = {}) {
  prepareAssistantCanvas(GENERAL_ASSISTANT_KEY, { force });
  const messages = document.getElementById('chat-msgs');
  if (!generalAssistantHistory.length) {
    messages.innerHTML = DEFAULT_CHAT;
    messages.dataset.assistantThreadKey = GENERAL_ASSISTANT_KEY;
  } else if (!messages.children.length || force) {
    messages.innerHTML = '';
    messages.dataset.assistantThreadKey = GENERAL_ASSISTANT_KEY;
    generalAssistantHistory.slice(-12).forEach(turn => addChatMsg(
      turn.text,
      turn.role === 'user' ? 'user' : 'agent',
      turn.role === 'agent' ? 'memory' : null,
      { contextKey: GENERAL_ASSISTANT_KEY, recordHistory: false },
    ));
  }
  activeDesignIntake = null;
  activeSessionChatId = null;
  activeExplanationContext = null;
  activeAssistantContextKey = GENERAL_ASSISTANT_KEY;
  activeAssistantContextLabel = 'General QA';
  document.getElementById('chat-intent-badge').textContent = 'ready';
  renderAttachedAssistantContext();
  renderAssistantConversationPicker();
  scrollAssistantToLatest({ force: true });
}

async function selectAssistantConversation(key) {
  const requestedKey = String(key || GENERAL_ASSISTANT_KEY);
  if (requestedKey === assistantCanvasKey()) return;
  if (requestedKey === GENERAL_ASSISTANT_KEY) {
    renderGeneralAssistantConversation({ force: true });
    saveCurrentUiWorkspace();
    return;
  }
  const entry = assistantConversationRegistry[requestedKey];
  try {
    if (requestedKey.startsWith('intake:')) {
      const intakeId = requestedKey.slice('intake:'.length);
      const intake = assistantConversationEntities[requestedKey]
        || await uiTesting?.resumeDesignIntake?.(intakeId);
      showDesignIntakeConversation(intake, { announce: true });
    } else if (requestedKey.startsWith('session:')) {
      const sessionId = requestedKey.slice('session:'.length);
      const session = assistantConversationEntities[requestedKey]
        || await uiTesting?.openSessionById?.(sessionId);
      if (!session) throw new Error('Test Design conversation is unavailable.');
      showFeatureSessionConversation(session);
    } else {
      const thread = assistantThreads[requestedKey];
      const context = entry?.context || thread?.context;
      if (!thread || !context) throw new Error('This contextual conversation is no longer available.');
      activeDesignIntake = null;
      activeSessionChatId = null;
      activeExplanationContext = context;
      activeAssistantContextKey = requestedKey;
      activeAssistantContextLabel = entry?.label || assistantConversationLabel(requestedKey, context);
      prepareAssistantCanvas(requestedKey, { force: true });
      renderExplanationThread(requestedKey);
      renderAttachedAssistantContext();
    }
    setAssistantOpen(true);
    saveCurrentUiWorkspace();
  } catch (error) {
    toast(error.message || 'The selected assistant conversation could not be opened.');
    renderAssistantConversationPicker();
  }
}

function startNewGeneralConversation() {
  generalAssistantHistory = [];
  pendingChatFiles = [];
  renderPendingChatFiles();
  renderGeneralAssistantConversation({ force: true });
  setAssistantOpen(true);
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'reset_assistant_conversation', data: {} }));
  }
  saveCurrentUiWorkspace();
}

function assistantContextKey(context = {}) {
  if (context.type === 'test_design_intake') return `intake:${context.entityId || context.intakeId}`;
  if (context.type === 'test_design') return `session:${context.entityId || context.sessionId}`;
  if (context.type === 'plan') return `plan:${context.planId}${context.scenarioId ? `:scenario:${context.scenarioId}` : ''}`;
  const base = `run:${context.runId || 'latest'}`;
  return context.scenarioId ? `${base}:scenario:${context.scenarioId}` : base;
}

function attachedAssistantContext() {
  if (activeDesignIntake?.id) {
    return {
      type: 'test_design_intake',
      entityId: activeDesignIntake.id,
      label: 'New test design',
    };
  }
  if (activeSessionChatId) {
    return {
      type: 'test_design',
      entityId: activeSessionChatId,
      label: activeAssistantContextLabel || 'Test design',
    };
  }
  if (!activeExplanationContext) return { type: 'general' };
  return {
    ...activeExplanationContext,
    entityId: activeExplanationContext.planId || activeExplanationContext.runId || null,
    label: activeAssistantContextLabel || null,
  };
}

function renderAttachedAssistantContext() {
  const context = attachedAssistantContext();
  const contextual = context.type !== 'general';
  const bar = document.getElementById('assistant-context-bar');
  const label = document.getElementById('assistant-context-chip-label');
  const sessionActions = document.getElementById('session-chat-actions');
  const analyzeAction = sessionActions?.querySelector('[data-action="analyzeActiveFeatureSession"]');
  const input = document.getElementById('chat-input');
  const sendButton = document.getElementById('send-btn');
  const attachButton = document.getElementById('chat-attach-btn');
  const intakeQuestionActive = context.type === 'test_design_intake'
    && activeDesignIntake?.status === 'awaiting_answers';
  const intakeLayerChoiceActive = context.type === 'test_design_intake'
    && activeDesignIntake?.status === 'awaiting_layer_selection';
  if (!intakeQuestionActive) {
    document.querySelectorAll('[data-design-intake-questions]').forEach(question => question.remove());
  }
  const intakeTerminal = context.type === 'test_design_intake'
    && [
      'preparing_plan',
      'preflighting',
      'preparation_complete',
      'certifying',
      'awaiting_repair_review',
      'certification_blocked',
      'preflight_blocked',
      'validation_complete',
      'environment_blocked',
      'converting',
      'converted',
      'superseded',
    ].includes(activeDesignIntake?.status);
  const composerLocked = intakeQuestionActive || intakeLayerChoiceActive || intakeTerminal;
  const attachmentsAllowed = ['test_design', 'test_design_intake'].includes(context.type) && !composerLocked;
  if (bar) bar.hidden = !contextual;
  if (label) label.textContent = context.label || context.type.replace(/_/g, ' ');
  if (sessionActions) sessionActions.hidden = context.type !== 'test_design';
  if (analyzeAction) analyzeAction.hidden = context.type !== 'test_design';
  if (input) input.disabled = composerLocked;
  if (sendButton) sendButton.disabled = composerLocked;
  if (attachButton) {
    attachButton.disabled = !attachmentsAllowed;
    attachButton.title = intakeQuestionActive || intakeLayerChoiceActive
      ? 'Complete the current Test Design decision before attaching more files'
      : attachmentsAllowed
        ? 'Attach requirements or test data'
        : 'Start or discuss a Test Design to attach files';
  }
  document.getElementById('assistant-context-label').textContent = contextual ? 'Context attached' : 'General assistant';
  document.getElementById('assistant-title').textContent = 'AEGIS QA Assistant';
  if (input) {
    input.placeholder = intakeQuestionActive
      ? 'Choose an answer above to continue...'
      : intakeLayerChoiceActive
        ? 'Choose testing layers above to continue...'
      : intakeTerminal
        ? (['preparing_plan', 'preflighting'].includes(activeDesignIntake?.status)
          ? 'AEGIS is compiling browser steps...'
          : activeDesignIntake?.status === 'certifying'
            ? 'AEGIS is running the approved tests...'
          : activeDesignIntake?.status === 'awaiting_repair_review'
            ? 'Review the repaired automation above to continue...'
            : activeDesignIntake?.status === 'certification_blocked'
              ? 'Choose a certification recovery action above...'
            : ['preflight_blocked', 'preparation_complete'].includes(activeDesignIntake?.status)
              ? 'Review the preparation result above to continue...'
            : activeDesignIntake?.status === 'environment_blocked'
              ? 'Recheck the application environment above...'
            : 'This intake is no longer editable.')
        : contextual
          ? `Ask about ${context.label || context.type.replace(/_/g, ' ')} or ask any QA question...`
          : 'Ask about the application, test plans, or execution evidence...';
  }
  renderAssistantConversationPicker();
}

function clearAssistantContext({ supersede = false } = {}) {
  const intake = activeDesignIntake;
  if (supersede && intake?.id && !['converted', 'superseded'].includes(intake.status)
    && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'supersede_design_intake',
      data: { intakeId: intake.id, reason: 'context_detached' },
    }));
  }
  if (supersede && intake?.id) {
    delete assistantConversationRegistry[`intake:${intake.id}`];
    delete assistantConversationEntities[`intake:${intake.id}`];
    intakeQuestionPages.delete(intake.id);
    intakeQuestionAnalysisIds.delete(intake.id);
  }
  pendingChatFiles = [];
  renderPendingChatFiles();
  renderGeneralAssistantConversation({ force: true });
  saveCurrentUiWorkspace();
}

function setAssistantOpen(open) {
  assistantOpen = !!open;
  if (!assistantOpen) assistantSidebarExpanded = false;
  if (assistantOpen) assistantBadge = null;
  renderAssistantState();
  saveCurrentUiWorkspace();
  if (!assistantOpen) return;
  if (['awaiting_answers', 'awaiting_layer_selection'].includes(activeDesignIntake?.status)) {
    scrollAssistantToLatest({
      selector: `[data-design-intake-questions="${CSS.escape(activeDesignIntake.id)}"]`,
      force: true,
    });
    return;
  }
  document.getElementById('chat-input')?.focus();
}

function renderSidebarState() {
  const root = document.getElementById('root');
  const toggle = document.getElementById('sidebar-collapse');
  if (!root || !toggle) return;
  const assistantCompact = assistantOpen && !sidebarCollapsed && !assistantSidebarExpanded;
  const effectivelyCollapsed = sidebarCollapsed || assistantCompact;
  root.classList.toggle('sidebar-collapsed', sidebarCollapsed);
  root.classList.toggle('assistant-sidebar-compact', assistantCompact);
  toggle.setAttribute('aria-expanded', String(!effectivelyCollapsed));
  toggle.setAttribute('aria-label', effectivelyCollapsed ? 'Expand navigation' : 'Collapse navigation');
  toggle.title = effectivelyCollapsed ? 'Expand navigation' : 'Collapse navigation';
  toggle.classList.toggle('collapsed', effectivelyCollapsed);
}

function toggleSidebar() {
  if (assistantOpen) {
    if (sidebarCollapsed) {
      sidebarCollapsed = false;
      localStorage.setItem('aegis.sidebar.collapsed', 'false');
      assistantSidebarExpanded = true;
    } else {
      assistantSidebarExpanded = !assistantSidebarExpanded;
    }
    renderSidebarState();
    return;
  }
  sidebarCollapsed = !sidebarCollapsed;
  localStorage.setItem('aegis.sidebar.collapsed', String(sidebarCollapsed));
  renderSidebarState();
}

function setAssistantBadge(type, context = null) {
  if (type && context && assistantViewedContexts.has(assistantContextKey(context))) return;
  assistantBadge = type ? { type, context } : null;
  renderAssistantState();
  saveCurrentUiWorkspace();
}

function assistantNotificationLabel(type) {
  return type === 'failed' ? 'Failure details ready'
    : type === 'healed' ? 'Heal review ready'
      : type === 'plan' ? 'Plan ready to review'
        : 'Assistant reply ready';
}

function renderAssistantState() {
  const panel = document.getElementById('assistant-panel');
  const root = document.getElementById('root');
  const trigger = document.getElementById('ask-context-btn');
  if (!panel || !root || !trigger) return;
  panel.classList.toggle('open', assistantOpen);
  panel.setAttribute('aria-hidden', String(!assistantOpen));
  root.classList.toggle('assistant-open', assistantOpen);
  trigger.setAttribute('aria-expanded', String(assistantOpen));
  renderSidebarState();
  const ready = document.getElementById('assistant-header-ready');
  if (ready) {
    ready.hidden = assistantOpen || !assistantBadge;
    ready.className = assistantBadge?.type || '';
    ready.title = assistantBadge ? assistantNotificationLabel(assistantBadge.type) : '';
  }
  renderAttachedAssistantContext();
}

function prepareAssistantForCurrentContext() {
  renderAttachedAssistantContext();
}

function explanationMessageHtml(message) {
  const explanation = message.explanation || {};
  const evidence = explanation.evidence || [];
  const sections = explanation.sections || [];
  const actions = (explanation.actions || []).filter(item => item.id !== 'view_plan' || item.payload?.planId);
  return `<article class="explanation-card" data-explanation-id="${esc(message.id)}">
    <div class="explanation-head"><span class="explanation-kind">${esc(explanation.kind || 'explanation')}</span><h3>${esc(explanation.title || 'QA explanation')}</h3><div class="explanation-outcome">${esc(explanation.outcome || explanation.summary || '')}</div></div>
    ${sections.map(section => `<div class="explanation-section"><strong>${esc(section.title)}</strong><p>${esc(section.body)}</p></div>`).join('')}
    ${evidence.length ? `<div class="explanation-evidence">${evidence.map(item => `<div class="evidence-row ${esc(item.tone || '')}"><span>${esc(item.label)}</span><span>${esc(item.value)}</span></div>`).join('')}</div>` : ''}
    ${(explanation.technicalDetails || []).length ? `<details class="explanation-tech"><summary>Technical details</summary><div class="explanation-tech-list">${explanation.technicalDetails.map(item => `<div class="evidence-row"><span>${esc(item.label)}</span><span>${esc(item.value)}</span></div>`).join('')}</div></details>` : ''}
    ${message.refinement ? `<div class="explanation-refinement"><strong>Clear explanation</strong>${esc(message.refinement.summary)}<br><br><strong>What happened</strong>${esc(message.refinement.whatHappened)}<br><br><strong>Why</strong>${esc(message.refinement.reasoning)}<br><br><strong>Next step</strong>${esc(message.refinement.recommendation)}</div>` : ''}
    ${message.fallback ? '<div class="explanation-fallback">Evidence is available. Conversational refinement is currently unavailable.</div>' : ''}
    ${actions.length ? `<div class="explanation-actions">${actions.map(item => `<button class="${item.mode === 'confirm' ? 'confirm' : ''}" ${actionAttrs('runAssistantAction', [item])}>${esc(item.label)}</button>`).join('')}</div>` : ''}
    ${(explanation.followUps || []).length ? `<div class="explanation-section"><strong>Ask next</strong><div class="assistant-followups">${explanation.followUps.map(question => `<button ${actionAttrs('askExplanation', [question])}>${esc(question)}</button>`).join('')}</div></div>` : ''}
  </article>`;
}

function htmlElement(markup) {
  const template = document.createElement('template');
  template.innerHTML = markup.trim();
  return template.content.firstElementChild;
}

function focusAssistantContext(contextKey, block = 'nearest') {
  if (!contextKey) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const messages = document.getElementById('chat-msgs');
    const matches = messages?.querySelectorAll(`[data-assistant-context-key="${CSS.escape(contextKey)}"]`);
    const target = matches?.[matches.length - 1];
    if (!target) return;
    target.scrollIntoView({ block, behavior: 'auto' });
    target.classList.add('assistant-context-focus');
    window.setTimeout(() => target.classList.remove('assistant-context-focus'), 1400);
  }));
}

function scrollAssistantToLatest({ contextKey = null, selector = null, force = true } = {}) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const messages = document.getElementById('chat-msgs');
    if (!messages) return;
    const nearLatest = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
    if (!force && !nearLatest) return;
    const targets = selector
      ? messages.querySelectorAll(selector)
      : contextKey
        ? messages.querySelectorAll(`[data-assistant-context-key="${CSS.escape(contextKey)}"]`)
        : [];
    const target = targets[targets.length - 1];
    if (target) target.scrollIntoView({ block: 'end', behavior: 'auto' });
    else messages.scrollTop = messages.scrollHeight;
  }));
}

function ensureSessionContextSummary(session, { fresh = false } = {}) {
  const messages = document.getElementById('chat-msgs');
  const contextKey = `session:${session.id}`;
  if (!fresh && messages.querySelector(`.assistant-context-summary[data-assistant-context-key="${CSS.escape(contextKey)}"]`)) return;
  const summary = document.createElement('article');
  summary.className = 'assistant-context-summary';
  summary.dataset.assistantContextKey = contextKey;
  summary.innerHTML = `<span>Test design attached</span>
    <strong>${esc(/^untitled\b/i.test(session.title || '') ? 'New test design' : session.title)}</strong>
    <p>${esc(session.goal || 'Add the feature behavior, expected outcome, and supporting files here.')}</p>`;
  messages.appendChild(summary);
}

function renderExplanationThread(threadKey) {
  const thread = assistantThreads[threadKey];
  if (!thread) return;
  const messages = document.getElementById('chat-msgs');
  document.getElementById('chat-intent-badge').textContent = 'grounded';
  for (const message of thread.messages || []) {
    const existing = messages.querySelector(`[data-assistant-message-id="${CSS.escape(message.id)}"]`);
    if (existing) {
      existing.dataset.assistantContextKey = threadKey;
      continue;
    }
    if (message.role === 'user') {
      addChatMsg(message.text || '', 'user', null, { messageId: message.id, contextKey: threadKey });
      continue;
    }
    const element = htmlElement(message.kind === 'explanation'
      ? explanationMessageHtml(message)
      : `<div class="msg-wrap agent"><div class="bubble agent">${renderMarkdown(message.text || '')}</div></div>`);
    element.dataset.assistantMessageId = message.id;
    element.dataset.assistantContextKey = threadKey;
    messages.appendChild(element);
  }
  focusAssistantContext(threadKey);
}

function openExplanation(context, question = '') {
  if (!context) return;
  document.querySelectorAll('.assistant-context-reset-space').forEach(element => element.remove());
  if (document.getElementById('drawer').classList.contains('open')) closeDrawer();
  activeSessionChatId = null;
  activeExplanationContext = context;
  activeAssistantContextKey = assistantContextKey(context);
  activeAssistantContextLabel = context.label
    || (context.type === 'plan' ? 'Test plan' : context.scenarioId ? `Scenario ${context.scenarioId}` : 'Execution result');
  registerAssistantConversation(activeAssistantContextKey, {
    type: context.type,
    label: activeAssistantContextLabel,
    context,
  });
  prepareAssistantCanvas(activeAssistantContextKey);
  assistantViewedContexts.add(activeAssistantContextKey);
  if (assistantBadge && (!assistantBadge.context || assistantContextKey(assistantBadge.context) === activeAssistantContextKey)) assistantBadge = null;
  if (assistantThreads[activeAssistantContextKey]) renderExplanationThread(activeAssistantContextKey);
  renderAssistantState();
  setAssistantOpen(true);
  showAssistantActivity('Reviewing evidence');
  saveCurrentUiWorkspace();
  ws.send(JSON.stringify({ type: 'explain_context', data: { context, question } }));
}

function handleExplanationFacts(data) {
  removeAssistantActivity();
  activeExplanationContext = data.context;
  activeAssistantContextKey = data.threadKey;
  assistantThreads[data.threadKey] = data.thread;
  registerAssistantConversation(data.threadKey, {
    type: data.context?.type || 'explanation',
    label: activeAssistantContextLabel || assistantConversationLabel(data.threadKey, data.context || {}),
    context: data.context,
    updatedAt: data.thread?.updatedAt,
  });
  prepareAssistantCanvas(data.threadKey);
  renderExplanationThread(data.threadKey);
  if (!assistantOpen) setAssistantBadge('answer', data.context);
  saveCurrentUiWorkspace();
}

function handleExplanationResult(data) {
  const thread = assistantThreads[data.threadKey];
  const message = thread?.messages?.find(item => item.id === data.requestId);
  if (message) message.refinement = data.refinement;
  const card = document.querySelector(`[data-explanation-id="${CSS.escape(data.requestId)}"]`);
  if (card && message) {
    const replacement = htmlElement(explanationMessageHtml(message));
    replacement.dataset.assistantMessageId = message.id;
    replacement.dataset.assistantContextKey = data.threadKey;
    card.replaceWith(replacement);
  }
  if (!assistantOpen) setAssistantBadge('answer');
  saveCurrentUiWorkspace();
}

function handleExplanationFallback(data) {
  if (data.threadKey && data.requestId) {
    const message = assistantThreads[data.threadKey]?.messages?.find(item => item.id === data.requestId);
    if (message) message.fallback = true;
    const card = document.querySelector(`[data-explanation-id="${CSS.escape(data.requestId)}"]`);
    if (card && message) {
      const replacement = htmlElement(explanationMessageHtml(message));
      replacement.dataset.assistantMessageId = message.id;
      replacement.dataset.assistantContextKey = data.threadKey;
      card.replaceWith(replacement);
    }
    if (!assistantOpen) setAssistantBadge('answer');
  } else {
    addChatMsg(data.message || 'This context could not be explained.', 'agent', 'error');
  }
  saveCurrentUiWorkspace();
}

function askExplanation(question) {
  if (!activeExplanationContext || !question?.trim()) return;
  showAssistantActivity('Reviewing evidence');
  ws.send(JSON.stringify({ type: 'explain_context', data: { context: activeExplanationContext, question: question.trim() } }));
}

async function runAssistantAction(item) {
  if (!item?.id) return;
  if (item.mode === 'confirm' && !window.confirm(`${item.label}?`)) return;
  try {
    if (item.id === 'view_plan') await uiTesting?.openPlanById?.(item.payload?.planId);
    else if (item.id === 'navigate_workspace') switchWorkspaceTab(item.payload?.workspace);
    else if (item.id === 'modify_plan') await uiTesting?.modifyPlanById?.(item.payload?.planId);
    else if (item.id === 'run_again') await uiTesting?.runPlanById?.(item.payload?.planId);
    else if (item.id === 'approve_heal') await uiTesting?.approveHealById?.(item.payload?.testCaseId);
    else if (item.id === 'preview_heal') { setAssistantOpen(false); openDrawer('healed'); }
    else if (item.id === 'open_report') { setAssistantOpen(false); openDrawer(item.payload?.scenarioId ? 'failed' : 'all'); }
  } catch (error) {
    toast(error.message || 'The assistant action could not be completed.');
  }
}

function explainCurrentPlan() {
  const planId = uiTesting?.getActivePlanId?.() || currentPlan?.uiPlanId;
  if (!planId) return toast('Create a UI test plan before requesting an explanation.');
  openExplanation({ type: 'plan', planId });
}

function explainLatestResult() {
  if (!lastReportData) return toast('Run a UI test plan before requesting a result explanation.');
  openExplanation({ type: 'run', runId: lastReportData.runId || 'latest' });
}

function explainScenarioResult(scenarioId, kind = 'scenario_result', runId = null) {
  if (!scenarioId) return;
  openExplanation({ type: kind, runId: runId || lastReportData?.runId || 'latest', scenarioId });
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && assistantOpen) closeAssistant();
});
document.addEventListener('click', event => {
  const action = event.target.closest('[data-ui-action]')?.dataset.uiAction || '';
  if (activeDesignIntake?.id && /design-intake|intake-gap/i.test(action)) {
    hydratedDesignIntakes.add(activeDesignIntake.id);
  }
}, true);

// ── Chat ──────────────────────────────────────────────────────────────────────
const ta = document.getElementById('chat-input');
ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 80) + 'px'; });
ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });

async function sendChat() {
  if (activeDesignIntake?.status === 'awaiting_answers') {
    return toast('Answer the active requirement question before continuing the conversation.');
  }
  if (activeDesignIntake?.status === 'awaiting_layer_selection') {
    return toast('Choose testing layers and generate cases before continuing the conversation.');
  }
  if (['preparing_plan', 'certifying', 'awaiting_repair_review', 'certification_blocked', 'converting'].includes(activeDesignIntake?.status)) {
    return toast('Complete the active Test Design certification step before continuing.');
  }
  const enteredText = ta.value.trim();
  if (!enteredText && !pendingChatFiles.length) return;
  const val = enteredText || 'Analyze the attached files and tell me what information is still missing.';
  const messageId = crypto.randomUUID();
  const files = [...pendingChatFiles];
  ta.value = ''; ta.style.height = 'auto';
  const featureSessionId = activeSessionChatId;
  const designIntakeId = activeDesignIntake?.id || null;
  if (designIntakeId) hydratedDesignIntakes.add(designIntakeId);
  if (files.length && !featureSessionId && !designIntakeId) {
    addChatMsg('Attach files after starting or discussing a Test Design so they remain isolated from general application knowledge.', 'agent', 'error');
    return;
  }
  const designActivityLabel = designIntakeId
    ? (activeDesignIntake?.status === 'reviewing_cases' ? 'Refining test cases' : 'Understanding requirements')
    : 'Thinking';
  showAssistantActivity(pendingChatFiles.length ? 'Reading uploaded files' : designActivityLabel);
  updateChatPlaceholder('thinking');
  if (designIntakeId && activeDesignIntake?.status === 'collecting_context') {
    uiTesting?.beginIntakeAnalysis?.(designIntakeId);
  }
  if (featureSessionId || designIntakeId) {
    try {
      if (featureSessionId) await uiTesting?.flushActiveDraftCases?.();
      if (files.length && featureSessionId) await uiTesting?.uploadActiveSessionFiles?.(files);
      if (files.length && designIntakeId) await uiTesting?.uploadIntakeFiles?.(designIntakeId, files);
    } catch (error) {
      removeAssistantActivity();
      addChatMsg(`I could not save the current design context: ${error.message}`, 'agent', 'error');
      return;
    }
  }
  document.querySelectorAll('.assistant-intake-start').forEach(element => element.remove());
  document.querySelectorAll('.assistant-context-reset-space').forEach(element => element.remove());
  addChatMsg(val, 'user', null, { messageId, files });
  pendingChatFiles = [];
  renderPendingChatFiles();
  showAssistantActivity(files.length ? 'Reading uploaded files' : designActivityLabel);
  ws.send(JSON.stringify({
    type: 'assistant_message',
    data: {
      text: val,
      messageId,
      context: attachedAssistantContext(),
      workspaceContext: currentChatContext(),
      autoAnalyze: files.length > 0,
    },
  }));
}

async function startNewTestDesignFromChat() {
  try {
    activeWorkspace = 'test_design';
    renderWorkspaceNavigation();
    const intake = await uiTesting?.createDesignIntake?.();
    showDesignIntakeConversation(intake, { announce: true });
    setAssistantOpen(true);
  } catch (error) {
    toast(error.message || 'A private test design intake could not be started.');
  }
}

function currentChatContext() {
  const context = {
    workspace: activeWorkspace,
    entityType: activeEntity.type || undefined,
    entityId: activeEntity.id || undefined,
  };
  if (activeWorkspace === 'test_assets' && activeJourneyStage === 'plan' && uiTesting?.getActivePlanId?.()) {
    context.entityType = 'plan';
    context.entityId = uiTesting.getActivePlanId();
  } else if (activeWorkspace === 'test_design' && uiTesting?.getActiveSessionId?.()) {
    context.entityType = 'design';
    context.entityId = uiTesting.getActiveSessionId();
  } else if (activeWorkspace === 'executions' && executionTab === 'history' && uiTesting?.getActiveHistoryRunId?.()) {
    context.entityType = 'execution';
    context.entityId = uiTesting.getActiveHistoryRunId();
  }
  if (activeWorkspace === 'quality_insights') context.range = document.getElementById('insights-range')?.value || '30d';
  return context;
}

function askAegis(question) {
  const text = String(question || '').trim();
  if (!text) return;
  clearAssistantContext();
  setAssistantOpen(true);
  addChatMsg(text, 'user');
  showAssistantActivity('Thinking');
  ws.send(JSON.stringify({
    type: 'assistant_message',
    data: { text, context: { type: 'general' }, workspaceContext: currentChatContext() },
  }));
}

function askWorkspaceContext() {
  const prompts = {
    overview: 'What needs attention?',
    test_assets: 'Help me choose a smoke suite.',
    test_design: 'What requirements are unclear?',
    executions: 'What should I investigate in the current execution evidence?',
    quality_insights: 'Which failures are recurring?',
  };
  askAegis(prompts[activeWorkspace] || 'What should I do next?');
}

function askInsight(topic) {
  activeSessionChatId = null;
  activeExplanationContext = { type: 'insight', entityId: topic };
  activeAssistantContextKey = `insight:${topic}`;
  activeAssistantContextLabel = topic;
  renderAssistantState();
  setAssistantOpen(true);
  const text = `Explain the current ${topic} insight. Use only the recorded evidence and tell me the next QA action.`;
  addChatMsg(text, 'user');
  showAssistantActivity('Reviewing evidence');
  ws.send(JSON.stringify({
    type: 'assistant_message',
    data: { text, context: attachedAssistantContext(), workspaceContext: currentChatContext() },
  }));
}

function openStartTask(task) {
  if (task === 'coverage') switchWorkspaceTab('test_assets');
  else if (task === 'design') switchWorkspaceTab('test_design');
  else if (task === 'result') {
    executionTab = 'history';
    switchWorkspaceTab('executions');
  }
}

async function openQualityTarget(target = {}) {
  if (!target.workspace) return;
  activeEntity = { type: target.entityType || null, id: target.entityId || null };
  if (target.executionTab) executionTab = target.executionTab;
  switchWorkspaceTab(target.workspace);
  try {
    if (target.entityType === 'execution' && target.entityId) await uiTesting?.openHistoryRunById?.(target.entityId);
    else if (target.entityType === 'design' && target.entityId) await uiTesting?.openSessionById?.(target.entityId);
    else if (target.entityType === 'test_asset' && target.entityId) uiTesting?.focusAssetById?.(target.entityId);
  } catch (error) {
    toast(error.message);
  }
}

function assistantNearBottom() {
  const messages = document.getElementById('chat-msgs');
  return !messages || messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
}

function setAssistantJumpVisible(visible) {
  const button = document.getElementById('assistant-jump-bottom');
  if (button) button.hidden = !(visible && assistantStreams.size > 0);
}

function followAssistantToBottom() {
  if (assistantUserScrolledUp) {
    setAssistantJumpVisible(true);
    return;
  }
  const messages = document.getElementById('chat-msgs');
  if (!messages) return;
  assistantProgrammaticScroll = true;
  messages.scrollTop = messages.scrollHeight;
  requestAnimationFrame(() => { assistantProgrammaticScroll = false; });
}

function jumpAssistantToBottom() {
  assistantUserScrolledUp = false;
  setAssistantJumpVisible(false);
  followAssistantToBottom();
}

function pumpAssistantStream(streamId) {
  const stream = assistantStreams.get(streamId);
  if (!stream || stream.raf) return;
  stream.raf = window.requestAnimationFrame(() => {
    stream.raf = 0;
    if (assistantStreams.get(streamId) !== stream) return;
    stream.bubble.innerHTML = renderMarkdown(stream.text);
    if (!assistantUserScrolledUp) followAssistantToBottom();
    if (stream.ended) {
      const text = stream.text;
      if (stream.finalize) stream.finalize({ wrap: stream.wrap, bubble: stream.bubble, text });
      stream.bubble.classList.add('complete');
      if (stream.messageId) {
        stream.wrap.dataset.assistantMessageId = stream.messageId;
        streamedAssistantMessageIds.add(stream.messageId);
      }
      assistantStreams.delete(streamId);
      renderAssistantConversationPicker();
      setAssistantJumpVisible(false);
      stream.onComplete?.({ wrap: stream.wrap, bubble: stream.bubble, text });
      if (!assistantUserScrolledUp) followAssistantToBottom();
    }
  });
}

function startAssistantStream(data = {}, options = {}) {
  removeAssistantActivity();
  if (!data.streamId || assistantStreams.has(data.streamId)) return;
  const messages = document.getElementById('chat-msgs');
  const wrap = document.createElement('div');
  wrap.className = options.wrapClass || 'msg-wrap agent';
  wrap.dataset.assistantStreamId = data.streamId;
  if (data.messageId) wrap.dataset.assistantMessageId = data.messageId;
  wrap.dataset.assistantContextKey = data.contextKey || assistantCanvasKey();
  const bubble = document.createElement('div');
  bubble.className = options.bubbleClass || 'bubble agent assistant-stream';
  bubble.classList.add('assistant-stream');
  bubble.setAttribute('aria-live', 'polite');
  wrap.appendChild(bubble);
  messages.appendChild(wrap);
  assistantStreams.set(data.streamId, {
    wrap,
    bubble,
    text: '',
    messageId: data.messageId || null,
    finalize: options.finalize || null,
    onComplete: options.onComplete || null,
    ended: false,
    raf: 0,
  });
  renderAssistantConversationPicker();
  if (!assistantUserScrolledUp) followAssistantToBottom();
  else setAssistantJumpVisible(true);
  return wrap;
}

function appendAssistantStreamDelta(data = {}) {
  const stream = assistantStreams.get(data.streamId);
  if (!stream) return;
  stream.text += String(data.delta || '');
  pumpAssistantStream(data.streamId);
}

function resetAssistantStream(data = {}) {
  const stream = assistantStreams.get(data.streamId);
  if (!stream) return;
  stream.text = '';
  stream.bubble.textContent = '';
}

function endAssistantStream(data = {}) {
  const stream = assistantStreams.get(data.streamId);
  if (!stream) return;
  stream.messageId = data.messageId || stream.messageId;
  if (stream.messageId) {
    stream.wrap.dataset.assistantMessageId = stream.messageId;
    streamedAssistantMessageIds.add(stream.messageId);
  }
  if (typeof data.text === 'string') stream.text = data.text;
  stream.ended = true;
  pumpAssistantStream(data.streamId);
}

function addChatMsg(text, who, intent, options = {}) {
  removeAssistantActivity();
  const msgs = document.getElementById('chat-msgs');
  const nearLatest = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80;
  const w = document.createElement('div'); w.className = `msg-wrap ${who}`;
  if (options.messageId) w.dataset.assistantMessageId = options.messageId;
  const contextKey = options.contextKey || assistantCanvasKey();
  w.dataset.assistantContextKey = contextKey;
  if (intent && intent !== 'system' && intent !== 'error') {
    const b = document.createElement('div');
    b.className = `intent-badge intent-${intent.toLowerCase()}`;
    b.textContent = intent.toLowerCase().replace('_',' ');
    w.appendChild(b);
  }
  const b = document.createElement('div'); b.className = `bubble ${who}`;
  b.innerHTML = `${renderMarkdown(text)}
    ${options.files?.length ? `<div class="chat-attachment-list">${options.files.map(file => `<div class="chat-attachment"><span>${esc(file.name.split('.').pop() || 'file')}</span><strong>${esc(file.name)}</strong></div>`).join('')}</div>` : ''}`;
  const ts = document.createElement('span'); ts.className = 'msg-ts'; ts.textContent = now();
  w.appendChild(b); w.appendChild(ts);
  msgs.appendChild(w);
  if (contextKey === GENERAL_ASSISTANT_KEY && options.recordHistory !== false && intent !== 'memory') {
    generalAssistantHistory.push({ role: who === 'user' ? 'user' : 'agent', text: String(text || '').slice(0, 300) });
    generalAssistantHistory = generalAssistantHistory.slice(-10);
  }
  if (nearLatest || who === 'user' || options.forceLatest) msgs.scrollTop = msgs.scrollHeight;
  return w;
}

function restoreConversation(history = []) {
  generalAssistantHistory = [...history];
  if (assistantCanvasKey() === GENERAL_ASSISTANT_KEY) {
    renderGeneralAssistantConversation({ force: true });
  }
}

function renderChatReply({ text, intent, scenarios, sources = [], suggestedQuestions = [], actions = [], technicalDetails = null, messageId = null, caseChange = null, designIntakeId = null }) {
  removeAssistantActivity();
  const suppress = suppressNextWorkspaceChatReply && intent === 'system' && /^Switched to/i.test(text || '');
  suppressNextWorkspaceChatReply = false;
  if (suppress) {
    // The workspace chrome already confirms the switch; avoid duplicating it in chat.
  } else if (!messageId || !document.querySelector(`[data-assistant-message-id="${CSS.escape(messageId)}"]`)) {
    if (assistantCanvasKey() === GENERAL_ASSISTANT_KEY) {
      generalAssistantHistory.push({ role: 'agent', text: String(text || '').slice(0, 300) });
      generalAssistantHistory = generalAssistantHistory.slice(-10);
    }
    const streamId = `validated:${messageId || crypto.randomUUID?.() || Date.now()}`;
    startAssistantStream({
      streamId,
      messageId,
      intent,
      source: 'validated',
      contextKey: designIntakeId ? `intake:${designIntakeId}` : undefined,
    });
    appendAssistantStreamDelta({ streamId, delta: text || '' });
    endAssistantStream({ streamId, messageId, text: text || '', intent });
    renderChatGrounding({ sources, suggestedQuestions, actions, technicalDetails });
  }
  if (intent === 'TEMP_SAVE' && pendingTemporarySavePrompt?.scenarios?.length) {
    addTemporarySaveActions();
  }
  const badge = document.getElementById('chat-intent-badge');
  badge.textContent = intent || 'ready';
  if (intent === 'PLAN' || intent === 'DESIGN') switchWorkspaceTab('plan');
  if (intent === 'EXECUTE' && scenarios?.length) {
    setDashboardHighlights(scenarios);
    switchWorkspaceTab('library');
  }
  if (caseChange && designIntakeId && activeDesignIntake?.id === designIntakeId) {
    for (const caseId of caseChange.changedCaseIds || []) {
      const card = document.querySelector(`[data-design-intake-case="${CSS.escape(caseId)}"]`);
      card?.classList.add('case-changed');
      window.setTimeout(() => card?.classList.remove('case-changed'), 2500);
    }
  }
  if (!assistantOpen && !suppress) setAssistantBadge('answer');
  updateChatPlaceholder(intent === 'PLAN' ? 'planning' : 'idle');
}

function renderChatGrounding({ sources = [], suggestedQuestions = [], actions = [], technicalDetails = null }) {
  if (!sources.length && !suggestedQuestions.length && !actions.length && !technicalDetails) return;
  const messages = document.getElementById('chat-msgs');
  const wrap = document.createElement('div');
  wrap.className = 'chat-grounding';
  wrap.innerHTML = `
    ${sources.length ? `<div class="chat-sources"><span>Sources</span>${sources.map(source => `<span class="source-label ${esc(source.type || '')}">${esc(source.label)}${source.section ? ` · ${esc(source.section)}` : ''}</span>`).join('')}</div>` : ''}
    ${technicalDetails ? `<details><summary>QA evidence and technical details</summary><pre>${esc(technicalDetails)}</pre></details>` : ''}
    ${actions.length ? `<div class="explanation-actions">${actions.map(item => `<button ${actionAttrs('runAssistantAction', [item])}>${esc(item.label)}</button>`).join('')}</div>` : ''}
    ${suggestedQuestions.length ? `<div class="assistant-followups">${suggestedQuestions.map(question => `<button ${actionAttrs('askAegis', [question])}>${esc(question)}</button>`).join('')}</div>` : ''}`;
  messages.appendChild(wrap);
  if (!assistantUserScrolledUp) followAssistantToBottom();
  else setAssistantJumpVisible(true);
}

function showTemporaryScenarioSavePrompt(data) {
  pendingTemporarySavePrompt = data || null;
}

function addTemporarySaveActions() {
  const msgs = document.getElementById('chat-msgs');
  const w = document.createElement('div');
  w.className = 'msg-wrap agent';
  const box = document.createElement('div');
  box.className = 'bubble agent';
  box.innerHTML = `<div class="temp-save-actions">
    <button ${actionAttrs('answerTemporaryScenarioSave', ['save'])}>Save scenario</button>
    <button ${actionAttrs('answerTemporaryScenarioSave', ['discard'])}>Keep runtime only</button>
  </div>`;
  w.appendChild(box);
  msgs.appendChild(w);
  msgs.scrollTop = msgs.scrollHeight;
}

function answerTemporaryScenarioSave(decision) {
  ws.send(JSON.stringify({ type: 'save_temp_scenario', data: { decision } }));
  pendingTemporarySavePrompt = null;
}

function showAssistantActivity(label = 'Thinking', options = {}) {
  removeAssistantActivity();
  const msgs = document.getElementById('chat-msgs');
  if (!msgs) return null;
  const nearLatest = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80;
  const row = document.createElement('div');
  row.className = 'assistant-activity';
  row.id = 'assistant-activity-wrap';
  row.setAttribute('role', 'status');
  row.setAttribute('aria-live', 'polite');
  if (options.contextKey) row.dataset.assistantContextKey = options.contextKey;
  row.innerHTML = `<span class="assistant-activity-label">${esc(label)}</span>${options.progress ? `<small>${esc(options.progress)}</small>` : ''}`;
  msgs.appendChild(row);
  if (nearLatest || options.forceLatest) msgs.scrollTop = msgs.scrollHeight;
  return row;
}
function removeAssistantActivity() { document.getElementById('assistant-activity-wrap')?.remove(); }



// ── Execution panel ───────────────────────────────────────────────────────────
function onExecStart({ module, scenario, app, runner }) {
  clearExecutionOutput();
  if (!uiTesting?.isFeatureSessionPlanId?.(activeUiRun?.planId)) switchWorkspaceTab('runs');
  activeExecutionRunner = runner || null;
  document.getElementById('exec-scenario-name').textContent = `${module} / ${scenario}`;
  document.getElementById('plan-title').textContent = runner === 'api' ? 'API checks' : runner === 'data' ? 'Data checks' : runner === 'perf' ? 'Performance checks' : 'Browser steps';
  document.getElementById('exec-state-badge').className = 'running'; document.getElementById('exec-state-badge').textContent = 'running';
  const rb = document.getElementById('exec-runner-badge');
  if (runner && runner !== 'ui') {
    rb.textContent = runner.toUpperCase(); rb.style.display = 'inline-block';
    const clr = { data:'#059669', api:'#0284C7', perf:'#D97706' };
    rb.style.background = (clr[runner]||'#4F46E5') + '18';
    rb.style.color = clr[runner]||'#4F46E5';
    rb.style.borderColor = (clr[runner]||'#4F46E5') + '40';
  } else { rb.style.display = 'none'; }
  document.getElementById('plan-section').style.display = 'block';
  document.getElementById('plan-spin').style.display = 'inline-block';
  document.getElementById('plan-inner').innerHTML = `<div style="font-size:10px;color:var(--accent-h);padding:5px 0;font-family:var(--mono)">Loading plan...</div>`;
  updateChatPlaceholder('running');
  addLog(`Starting ${scenario === 'layer-plan' ? 'the planned run' : scenario} for ${module}.`, 'phase');
  if (runner === 'api') openApiConsole({ module, scenario, app });
}

function onScenarioStart(scenario = {}) {
  const isApiScenario = scenario.runner === 'api' || activeExecutionRunner === 'api';
  if (!isApiScenario) return;
  openApiConsole({
    module: scenario.module || 'API',
    scenario: scenario.id || scenario.name || 'scenario',
    app: currentApp?.name || 'Application',
  });
}

let planOpen2 = true;
function renderPlan(steps) {
  if (!steps?.length) return;
  document.getElementById('plan-spin').style.display = 'none';
  document.getElementById('plan-title').textContent = 'Browser steps';
  const inner = document.getElementById('plan-inner'); inner.innerHTML = '';
  steps.forEach((s, i) => {
    const row = document.createElement('div'); row.className = 'prow'; row.id = `pr-${i}`;
    const h = humanStep(s);
    row.innerHTML = `<div class="pdot" id="pd-${i}"></div><span class="pact">${esc(h.action)}</span><span class="ptgt">${esc(h.target)}</span><span class="pst" id="ps-${i}">—</span>`;
    inner.appendChild(row);
  });
  document.getElementById('plan-cnt').textContent = `${steps.length} steps`;
  document.getElementById('plan-chev').classList.add('open');
}

function showExecutionPreview(scenario, runner = activeRunner, savedSteps = []) {
  const previewRunButton = document.getElementById('preview-run-btn');
  if (previewRunButton) previewRunButton.hidden = true;
  document.getElementById('exec-scenario-name').textContent = `${scenario.module} / ${scenario.name}`;
  document.getElementById('exec-state-badge').className = ''; document.getElementById('exec-state-badge').textContent = 'preview';
  const rb = document.getElementById('exec-runner-badge');
  if (runner && runner !== 'ui') {
    rb.textContent = runner.toUpperCase(); rb.style.display = 'inline-block';
    const clr = { data:'#059669', api:'#0284C7', perf:'#D97706' };
    rb.style.background = (clr[runner]||'#4F46E5') + '18';
    rb.style.color = clr[runner]||'#4F46E5';
    rb.style.borderColor = (clr[runner]||'#4F46E5') + '40';
  } else { rb.style.display = 'none'; }
  const steps = previewStepsForScenario(savedSteps);
  if (!steps.length) return;
  document.getElementById('plan-section').style.display = 'block';
  document.getElementById('plan-spin').style.display = 'none';
  document.getElementById('plan-title').textContent = 'Saved memory steps';
  const inner = document.getElementById('plan-inner');
  inner.innerHTML = `<div class="plan-preview-note">${esc(scenario.description || 'Review the checklist, then use the Run button when you are ready.')}</div>`;
  steps.forEach((s, i) => {
    const row = document.createElement('div'); row.className = 'prow'; row.id = `preview-pr-${i}`;
    const h = humanStep(s);
    row.innerHTML = `<div class="pdot"></div><span class="pact">${esc(h.action)}</span><span class="ptgt">${esc(h.target)}</span><span class="pst">planned</span>`;
    inner.appendChild(row);
  });
  document.getElementById('plan-cnt').textContent = `${steps.length} planned`;
  document.getElementById('plan-chev').classList.add('open');
}







function ensureStepRow(idx, step = {}) {
  if (document.getElementById(`pr-${idx}`)) return;
  document.getElementById('plan-section').style.display = 'block';
  document.getElementById('plan-spin').style.display = 'none';
  const inner = document.getElementById('plan-inner');
  if (!inner.querySelector('.prow')) inner.innerHTML = '';
  const row = document.createElement('div');
  row.className = 'prow';
  row.id = `pr-${idx}`;
  const h = humanStep(step);
  row.innerHTML = `<div class="pdot" id="pd-${idx}"></div><span class="pact">${esc(h.action)}</span><span class="ptgt">${esc(h.target)}</span><span class="pst" id="ps-${idx}">—</span>`;
  inner.appendChild(row);
  document.getElementById('plan-cnt').textContent = `${inner.querySelectorAll('.prow').length} steps`;
  document.getElementById('plan-chev').classList.add('open');
}

function updateStep(idx, status, step) {
  ensureStepRow(idx, step);
  if (step?.action === 'api_test' || step?.action === 'api_check') updateApiConsoleStep(idx, status, step);
  const dot = document.getElementById(`pd-${idx}`), lbl = document.getElementById(`ps-${idx}`);
  if (!dot || !lbl) return;
  dot.className = `pdot ${status}`;
  const m = { running:'—', success:'pass', pass:'pass', failed:'fail', fail:'fail', healed:'heal' };
  const c = { success:'pass', pass:'pass', failed:'fail', fail:'fail', healed:'heal' };
  lbl.textContent = m[status] || '—'; lbl.className = `pst ${c[status]||''}`;
  document.getElementById(`pr-${idx}`)?.scrollIntoView({ block:'nearest' });
}

function togglePlan() { planOpen2=!planOpen2; document.getElementById('plan-body').style.maxHeight=planOpen2?'180px':'0'; document.getElementById('plan-chev').classList.toggle('open',planOpen2); }

// ── API run console ───────────────────────────────────────────────────────────
function openApiConsole(meta = {}) {
  apiConsole = { open:true, meta, steps:[], selected:0, summary:null, final:false, awaitingContinue:false };
  document.getElementById('api-console').classList.add('open');
  document.getElementById('api-console-title').textContent = `${meta.module || 'API'} / ${meta.scenario || 'run'}`;
  document.getElementById('api-console-sub').textContent = `${meta.app || currentApp?.name || 'Application'} · Live API execution`;
  setApiConsoleStatus('running');
  renderApiConsole();
}

function closeApiConsole() {
  const shouldContinue = apiConsole.awaitingContinue;
  apiConsole.open = false;
  apiConsole.awaitingContinue = false;
  document.getElementById('api-console').classList.remove('open');
  if (shouldContinue && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'api_console_closed', data: { appId: currentApp?.id || null } }));
  }
}

function resetApiConsole() {
  apiConsole = { open:false, meta:null, steps:[], selected:0, summary:null, final:false, awaitingContinue:false };
  document.getElementById('api-console').classList.remove('open');
  renderApiConsole();
}

function setApiConsoleStatus(status) {
  const el = document.getElementById('api-console-status');
  if (!el) return;
  const normalized = status === 'success' || status === 'pass' ? 'passed' : status === 'failed' || status === 'fail' ? 'failed' : status || 'idle';
  el.className = normalized;
  el.textContent = normalized;
}

function updateApiConsoleStep(index, status, step = {}) {
  if (!apiConsole.open) openApiConsole(apiConsole.meta || { module:'API', scenario:'run', app:currentApp?.name });
  const existing = apiConsole.steps[index] || {};
  apiConsole.steps[index] = normalizeApiConsoleStep(index, { ...existing, ...step, status });
  apiConsole.selected = index;
  apiConsole.final = false;
  setApiConsoleStatus('running');
  renderApiConsole();
}

function finishApiConsoleFromReport(data) {
  const isApi = data?.runnerId === 'api' || (data?.scenarios || []).some(r => r.result?.runnerId === 'api');
  if (!isApi) return;
  const scenarioRows = data.scenarios || [];
  let offset = 0;
  scenarioRows.forEach(r => {
    (r.result?.steps || []).forEach(s => {
      const index = offset++;
      apiConsole.steps[index] = normalizeApiConsoleStep(index, s);
    });
  });
  apiConsole.summary = {
    duration: scenarioRows.reduce((n, r) => n + (Number(r.result?.summary?.duration) || 0), 0),
  };
  apiConsole.final = true;
  apiConsole.awaitingContinue = false;
  setApiConsoleStatus(data.status);
  renderApiConsole();
}

function promptApiConsoleContinue(data = {}) {
  if (!apiConsole.open) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'api_console_closed', data: { appId: currentApp?.id || null, alreadyClosed: true } }));
    }
    return;
  }
  apiConsole.awaitingContinue = true;
  apiConsole.final = true;
  setApiConsoleStatus('waiting');
  renderApiConsole();
}

function openReportFromApiConsole() {
  closeApiConsole();
  openDrawer('all');
}



function renderApiConsole() {
  const timeline = document.getElementById('api-timeline');
  const detail = document.getElementById('api-detail');
  if (!timeline || !detail) return;
  const steps = apiConsole.steps.filter(Boolean);
  const passed = steps.filter(s => s.status === 'pass').length;
  const failed = steps.filter(s => s.status === 'fail').length;
  const assertions = steps.reduce((n, s) => n + (s.assertions?.total || 0), 0);
  const duration = apiConsole.summary?.duration ?? steps.reduce((n, s) => n + (Number(s.duration) || 0), 0);

  document.getElementById('api-total').textContent = steps.length;
  document.getElementById('api-passed').textContent = passed;
  document.getElementById('api-failed').textContent = failed;
  document.getElementById('api-assertions').textContent = assertions;
  document.getElementById('api-duration').textContent = duration ? `${duration}ms` : '—';
  const reportBtn = document.getElementById('api-report-btn');
  if (reportBtn) reportBtn.disabled = !apiConsole.final || apiConsole.awaitingContinue || !allScenarioData.length;
  document.getElementById('api-console-note').textContent = apiConsole.awaitingContinue
    ? 'Close this console to continue the remaining API scenarios.'
    : apiConsole.final
      ? (failed ? 'API run finished with failures. Select a failed check for assertion details.' : 'API run passed. The console remains open for inspection.')
      : 'API requests are running live. Select any check to inspect its details.';

  timeline.innerHTML = steps.length ? steps.map(s => `
    <button class="api-step ${s.status} ${s.index === apiConsole.selected ? 'active' : ''}" ${actionAttrs('selectApiStep', [s.index])}>
      <span class="api-step-dot"></span>
      <span>
        <div class="api-step-title">${esc(s.title)}</div>
        <div class="api-step-route"><span class="api-method">${esc(s.method)}</span> ${esc(s.endpoint || 'local check')}</div>
      </span>
      <span class="api-code">${esc(apiStatusText(s))}</span>
    </button>`).join('') : '<div class="api-detail-empty">Waiting for the first API request...</div>';

  const selected = steps.find(s => s.index === apiConsole.selected) || steps.at(-1);
  detail.innerHTML = selected ? renderApiDetail(selected) : '<div class="api-detail-empty">API request details will appear here as checks run.</div>';
}

function selectApiStep(index) {
  apiConsole.selected = index;
  renderApiConsole();
}



function renderApiDetail(step) {
  const failedChecks = (step.checks || []).filter(c => c.pass === false).length;
  return `
    <div class="api-detail-card">
      <div class="api-detail-h">
        <span class="api-method">${esc(step.method)}</span>
        <div class="api-detail-title">${esc(step.title)}</div>
        <span class="api-detail-pill">${esc(step.status)}</span>
      </div>
      <div class="api-detail-grid">
        <div class="api-kv"><div class="api-k">Endpoint</div><div class="api-v">${esc(step.endpoint || 'local check')}</div></div>
        <div class="api-kv"><div class="api-k">Expected</div><div class="api-v">${esc(step.expectedStatus)}</div></div>
        <div class="api-kv"><div class="api-k">Actual</div><div class="api-v">${esc(apiStatusText(step))}</div></div>
        <div class="api-kv"><div class="api-k">Latency</div><div class="api-v">${step.duration ? `${esc(step.duration)}ms` : '—'}</div></div>
      </div>
      <div class="api-assertions">
        ${(step.checks || []).length ? step.checks.map(c => `
          <div class="api-assert ${c.pass ? 'pass' : 'fail'}">
            <span>${c.pass ? 'PASS' : 'FAIL'}</span>
            <span>${esc(c.label)}</span>
            <span>${esc(c.actual ?? '')}</span>
          </div>`).join('') : `<div class="api-assert ${step.status === 'fail' ? 'fail' : 'pass'}"><span>${step.status === 'running' ? 'RUN' : step.status.toUpperCase()}</span><span>${esc(step.message || 'Waiting for assertions')}</span><span></span></div>`}
        ${failedChecks && step.message ? `<div class="scre" style="margin-top:4px">${esc(step.message)}</div>` : ''}
      </div>
      <div class="api-json-wrap">
        <div class="api-json">
          <div class="api-json-title">Request</div>
          <pre>${esc(formatJson(step.request))}</pre>
        </div>
        <div class="api-json">
          <div class="api-json-title">Response</div>
          <pre>${esc(formatJson(step.response))}</pre>
        </div>
      </div>
    </div>`;
}



// ── Heal card ─────────────────────────────────────────────────────────────────
let pendingDiff = null;
function showHealCard(d) {
  const card = document.getElementById('heal-card');
  card.style.display = 'none';
  card.innerHTML = '';
  const clf = d.classification || {};
  const canHeal = d.canHeal !== false;
  const C = healingPresentation(clf.type);
  const preview = d.healPreview;
  document.getElementById('heal-chat-card')?.closest('.msg-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'msg-wrap agent';
  wrap.innerHTML = `
    <div class="bubble agent heal-chat-bubble" id="heal-chat-card">
	    <div class="heal-section" style="background:${C.bg};border:1px solid ${C.border};border-radius:var(--rl)">
	      <div class="heal-header">
	        <div class="heal-dot" style="background:${C.text}"></div>
        <span class="heal-title" style="color:${C.text}">${C.label}</span>
      </div>
      <div class="heal-error" style="background:rgba(0,0,0,0.2);color:var(--t2);border:1px solid rgba(255,255,255,0.05)">${esc(d.error)}</div>
      ${d.failedStep ? `<div class="heal-step-ctx">Step ${(d.failedIndex||0)+1}: <strong style="color:var(--t2)">${esc(d.failedStep.action)}</strong> ${esc(d.failedStep.selector||d.failedStep.value||'')} &nbsp;·&nbsp; ${d.passedCount||0}/${d.totalSteps||0} steps passed</div>` : ''}
      <div class="heal-reason" style="background:rgba(0,0,0,0.15);color:${C.text};border:1px solid ${C.border}">${esc(clf.reason||'')}</div>
      ${canHeal && preview?.candidates?.length ? `
        <div class="heal-preview-title">⊕ What the system found at the failure page</div>
        <div class="heal-preview-list">${preview.candidates.map(c=>`<div>${esc(c)}</div>`).join('')}
          <div class="heal-preview-note">From: ${esc(preview.liveUrl||'')} · ${preview.domElementCount||0} elements</div>
        </div>` : ''}
      ${!canHeal ? `<div class="heal-bug-note">${clf.type === 'UNKNOWN' ? 'The system could not confidently classify this failure. Please review it manually before changing the test plan.' : 'Auto-heal cannot fix application behaviour issues. This needs developer investigation.'}</div>` : ''}
	      <div class="heal-buttons">
	        ${canHeal ? `<button class="hbtn heal" ${actionAttrs('sendHealAnswer', ['heal'])}>⊕ Auto-heal selector</button>` : ''}
	        <button class="hbtn ${canHeal?'stop':'bug'}" ${actionAttrs('sendHealAnswer', ['stop'])}>${canHeal ? 'Stop' : clf.type === 'UNKNOWN' ? 'Mark for manual review' : 'Stop & Report Bug'}</button>
	      </div>
	    </div>
    </div>
    <span class="msg-ts">${now()}</span>`;
  const msgs = document.getElementById('chat-msgs');
  msgs.appendChild(wrap);
  msgs.scrollTop = msgs.scrollHeight;
  setAssistantBadge('failed', null);
}
function hideHealCard() {
  document.getElementById('heal-card').style.display='none';
  document.getElementById('heal-card').innerHTML='';
  document.getElementById('heal-chat-card')?.closest('.msg-wrap')?.remove();
}
function sendHealAnswer(val) {
  const card = document.getElementById('heal-chat-card') || document.getElementById('heal-card');
  card.querySelectorAll('button').forEach(btn => { btn.disabled = true; btn.style.opacity = '0.55'; btn.style.cursor = 'default'; });
  const section = card.querySelector('.heal-section');
  if (section && !card.querySelector('.heal-choice-note')) {
    const note = document.createElement('div');
    note.className = 'heal-choice-note';
    note.style.cssText = 'padding:8px 10px;color:var(--t2);font-size:11px;border-top:1px solid var(--border)';
    note.textContent = val === 'heal' ? 'Auto-heal selected. The system is retrying with live page context.' : 'Manual review selected. The run will stop without changing the plan.';
    section.appendChild(note);
  }
  ws.send(JSON.stringify({ type: 'heal_answer', data: val }));
  setAssistantBadge(null);
}

// ── Log ───────────────────────────────────────────────────────────────────────
function addLog(text, level='info') {
  if (!text?.trim()) return;
  if (!shouldShowRunNote(text, level)) return;
  const s = document.getElementById('log-stream');
  const el = document.createElement('div');
  const narrative = naturalizeLog(text, level);
  const showDetail = shouldShowTechnicalDetail(text, level);
  el.className = `nlog ${level}`;
  el.innerHTML = `
    <div class="nlog-h">
      <span class="nlog-dot"></span>
      <div style="flex:1">
        <div class="nlog-main"><div class="nlog-text">${esc(narrative)}</div><span class="nlog-time">${now()}</span></div>
        ${showDetail ? `<details>
          <summary>Technical detail</summary>
          <div class="nlog-raw">${esc(text)}</div>
        </details>` : ''}
      </div>
    </div>`;
  s.appendChild(el);
  while (s.children.length > 80) s.removeChild(s.firstElementChild);
  s.scrollTop = s.scrollHeight;
}









// ── Report ────────────────────────────────────────────────────────────────────
function showReport(data) {
  renderReportState(data);
}

function renderReportState(data, { silent = false } = {}) {
  lastReportData = data; const s = data.summary || {};
  allScenarioData = data.scenarios || [];
  if (!silent) finishApiConsoleFromReport(data);
  if (!silent) {
    if (activeWorkspace === 'executions') {
      executionTab = 'active';
      renderWorkspaceNavigation();
    }
  }
  document.getElementById('m-total').textContent  = s.total  ?? 0;
  document.getElementById('m-pass').textContent   = s.passed ?? 0;
  document.getElementById('m-fail').textContent   = s.failed ?? 0;
  document.getElementById('m-skip').textContent   = s.skipped ?? 0;
  document.getElementById('m-heal').textContent   = s.healed ?? 0;
  document.getElementById('stats-bar').style.display = 'block';
  const badge = document.getElementById('exec-state-badge');
  const passedRun = data.status === 'success' || data.status === 'pass';
  badge.textContent = passedRun ? 'passed' : 'failed';
  badge.className = passedRun ? (s.healed ? 'healed' : 'passed') : 'failed';
  document.getElementById('explain-result-btn').hidden = false;
  buildDrawer(data);
  document.getElementById('quick-chips').style.display = 'none';
  updatePlanningFromReport(data);
  if (!silent) {
    addLog(reportSummaryText(data), data.status === 'success' || data.status === 'pass' ? 'success' : 'error');
    if (s.failed > 0) setAssistantBadge('failed', { type: 'run', runId: data.runId || 'latest' });
    else if (s.healed > 0) setAssistantBadge('healed', { type: 'run', runId: data.runId || 'latest' });
  }
  updateChatPlaceholder(s.failed > 0 ? 'failed' : 'postrun');
  updateJourneyNavigation();
}







function buildDrawer(data) {
  const s = data.summary || {};
  const passedClean = s.passed ?? 0, healed = s.healed ?? 0;
  const pct = s.total > 0 ? Math.round(((passedClean+healed)/s.total)*100) : 0;
  document.getElementById('dsdot').style.background = s.failed===0 ? 'var(--green)' : 'var(--red)';
  document.getElementById('dtitle').textContent = data.type==='regression' ? 'Regression Report' : 'Test Report';
  document.getElementById('dpct').textContent = s.total>1 ? `${pct}% passed` : '';
  const counts = { all:allScenarioData.length, passed:allScenarioData.filter(r=>isResultPassed(r.result?.status)&&!r.healCount).length, failed:allScenarioData.filter(r=>isResultFailed(r.result?.status)).length, skipped:allScenarioData.filter(r=>isResultSkipped(r.result?.status)).length, healed:allScenarioData.filter(r=>r.healCount>0).length };
  document.querySelectorAll('.dtab').forEach(b => { const t=b.dataset.tab; const n=counts[t]??0; b.textContent=t.charAt(0).toUpperCase()+t.slice(1)+(n>0?` (${n})`:''); });
  renderDrawerTab('all');
}

function renderDrawerTab(tab) {
  currentTab = tab;
  document.querySelectorAll('.dtab').forEach(b => b.classList.toggle('active', b.dataset.tab===tab));
  const content = document.getElementById('dcontent'); content.innerHTML = '';
  let items = allScenarioData;
  if (tab==='passed')  items = allScenarioData.filter(r=>isResultPassed(r.result?.status)&&!r.healCount);
  if (tab==='failed')  items = allScenarioData.filter(r=>isResultFailed(r.result?.status));
  if (tab==='skipped') items = allScenarioData.filter(r=>isResultSkipped(r.result?.status));
  if (tab==='healed')  items = allScenarioData.filter(r=>r.healCount>0);
  if (!items.length) { content.innerHTML=`<p style="color:var(--t3);font-size:12px;text-align:center;padding:32px 0">No ${tab==='all'?'':tab+' '}scenarios</p>`; return; }
  // Group by module if multi-module
  const multi = new Set(items.map(r=>r.scenario?.module)).size>1;
  if (multi) {
    const bm={};items.forEach(r=>{const m=r.scenario?.module||'general';(bm[m]=bm[m]||[]).push(r);});
    Object.entries(bm).forEach(([mod,arr])=>{const h=document.createElement('div');h.className='mod-hdr-row';h.textContent=mod;content.appendChild(h);arr.forEach(r=>content.appendChild(buildBlock(r)));});
  } else { items.forEach(r=>content.appendChild(buildBlock(r))); }
}

function buildBlock({ scenario, result, healCount=0, healMeta=null }) {
  const status=result?.status, skipped=isResultSkipped(status), steps=result?.results||result?.steps||[];
  const statusOk = isResultPassed(status);
  const dotC=statusOk?'var(--green)':skipped?'var(--t3)':'var(--red)';
  const badC=statusOk?'pass':skipped?'skip':'fail', badT=statusOk?'PASS':skipped?'SKIP':'FAIL';
  const block=document.createElement('div'); block.className='scb';
  const hdr=document.createElement('div'); hdr.className='sch';
  const dot=document.createElement('div'); dot.className='scdot'; dot.style.background=dotC;
  const name=document.createElement('span'); name.className='scname'; name.textContent=scenario?.name||'Scenario';
  const badge=document.createElement('span'); badge.className=`scbadge ${badC}`; badge.textContent=badT;
  hdr.appendChild(dot); hdr.appendChild(name);
  if(healCount>0){const hb=document.createElement('span');hb.className='scheal';hb.textContent=`${healCount} healed`;hdr.appendChild(hb);}
  const explain=document.createElement('button');
  explain.className='text-command';
  explain.textContent=healCount>0?'Explain heal':statusOk?'Explain result':'Explain failure';
  explain.addEventListener('click',event=>{event.stopPropagation();explainScenarioResult(scenario?.id,healCount>0?'heal':'scenario_result');});
  hdr.appendChild(explain);
  hdr.appendChild(badge);
  if (steps.length>0) {
    const chev=document.createElement('span');chev.style.cssText='color:var(--t3);font-size:14px;transition:transform 0.2s;margin-left:4px';chev.textContent='›';chev.id=`ch-${scenario?.id}`;hdr.appendChild(chev);
    block.appendChild(hdr);
    const table=document.createElement('div'); table.className='sctable';
    steps.forEach((r,i)=>{
      const ok = r.status==='success' || r.status==='pass';
      const row=document.createElement('div');row.className='scrow';
      const action = r.step?.action || r.action || '';
      const target = r.step?.selector || r.step?.value || r.target || r.detail?.name || '';
      row.innerHTML=`<span class="scrn">${i+1}</span><div class="scrd" style="background:${ok?'var(--green)':'var(--red)'}"></div><span class="scra">${esc(action)}</span><span class="scrt">${esc(target)}</span><span class="scrs" style="color:${ok?'var(--green)':'var(--red)'}">${ok?'pass':'fail'}</span>`;
      table.appendChild(row);
      if(!ok&&r.error){const er=document.createElement('div');er.className='scre';er.textContent=r.error;table.appendChild(er);}
      if(r.detail?.message){const detail=document.createElement('div');detail.className='scre';detail.style.color=ok?'var(--t3)':'var(--red)';detail.textContent=r.detail.message;table.appendChild(detail);}
    });
    block.appendChild(table);
    // Heal diff
    if (healCount>0) {
      const diff=healMeta?.diff||pendingDiff;
      if(diff?.changes?.length){
        const hd=document.createElement('div');hd.className='hdiff';
        hd.innerHTML=`<div class="hdiff-title">Auto-heal diff &middot; ${diff.changes.length} change${diff.changes.length!==1?'s':''}</div>`;
        diff.changes.forEach(ch=>{const r=document.createElement('div');r.className=`dr ${ch.type}`;const m=document.createElement('span');m.className=`dm ${ch.type}`;m.textContent=ch.type==='added'?'+':ch.type==='removed'?'−':'~';const c=document.createElement('div');c.style.cssText='flex:1;font-size:10px';if(ch.type==='changed')c.innerHTML=`<div class="dbefore">${esc(ch.original.action)} ${esc(ch.original.selector||ch.original.value||'')}</div><div class="dafter">${esc(ch.healed.action)} ${esc(ch.healed.selector||ch.healed.value||'')}</div>`;else if(ch.type==='added')c.innerHTML=`<div class="dafter">+ ${esc(ch.step.action)} ${esc(ch.step.selector||ch.step.value||'')}</div>`;else c.innerHTML=`<div class="dbefore">- ${esc(ch.step.action)} ${esc(ch.step.selector||ch.step.value||'')}</div>`;r.appendChild(m);r.appendChild(c);hd.appendChild(r);});
        block.appendChild(hd);
      }
    }
    let expanded=true;
    hdr.addEventListener('click',()=>{expanded=!expanded;table.style.display=expanded?'':'none';const hd=block.querySelector('.hdiff');if(hd)hd.style.display=expanded?'':'none';const cv=block.querySelector('[id^="ch-"]');if(cv)cv.style.transform=expanded?'':'rotate(-90deg)';});
  } else { block.appendChild(hdr); }
  return block;
}

function switchTab(tab) { renderDrawerTab(tab); }
function openDrawer(tab='all') { if(!allScenarioData.length)return; renderDrawerTab(tab); document.getElementById('dbackdrop').style.display='block'; document.getElementById('drawer').classList.add('open'); }
function closeDrawer() { document.getElementById('drawer').classList.remove('open'); document.getElementById('dbackdrop').style.display='none'; }

function exportReport() {
  if(!lastReportData)return;
  const ts=new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
  const blob=new Blob([JSON.stringify(lastReportData,null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`qa-sentinel-${ts}.json`;a.click();URL.revokeObjectURL(url);toast('Exported');
}
function copyReport() {
  if(!lastReportData)return;
  const s=lastReportData.summary||{};
  const lines=[`QA Assistant — ${new Date().toLocaleString()}`,`${s.passed}/${s.total} passed (${s.healed} healed, ${s.failed} failed)`,'',...(lastReportData.scenarios||[]).map(r=>`${isResultPassed(r.result?.status)?'✓':isResultSkipped(r.result?.status)?'○':'✗'} ${r.scenario?.name} [${r.scenario?.module}]${r.healCount?` (healed×${r.healCount})`:''}`).join('\n')];
  navigator.clipboard.writeText(lines.join('\n'));toast('Copied');
}

// ── State & utils ─────────────────────────────────────────────────────────────
// ── Plan Proposal ─────────────────────────────────────────────────────────────
let currentPlan = null;
let planLayerStates = {};
let planScenarioStates = {};
let skippedPlanLayers = new Set();
let pendingTemporarySavePrompt = null;

const LAYER_META = {
  API:             { icon:'⚡', color:'0284C7', label:'API Contract' },
  DATA_VALIDATION: { icon:'🔍', color:'059669', label:'Data Validation' },
  UI:              { icon:'🖥',  color:'4F46E5', label:'UI Tests' },
  PERFORMANCE:     { icon:'📊', color:'D97706', label:'Performance' },
};

function showPlanProposal(plan) {
  currentPlan = plan;
  planCompleted = false;
  planLayerStates = {};
  planScenarioStates = {};
  skippedPlanLayers = new Set();
  document.getElementById('pw-run-all').disabled = !planHasRunnableScenarios(plan);
  document.getElementById('pw-run-all').style.display = planHasRunnableScenarios(plan) ? '' : 'none';
  document.getElementById('pw-run-all').textContent = 'Run plan';
  renderPlanningWorkspace(plan);
  switchWorkspaceTab('plan');
  updateChatPlaceholder('planning');
}

function renderPlanningWorkspace(plan) {
  const wsEl = document.getElementById('planning-workspace');
  const title = document.getElementById('pw-title');
  const sub = document.getElementById('pw-sub');
  const flow = document.getElementById('pw-flow');
  const mods = document.getElementById('pw-modules');
  const layers = plan.layers || [];
  const scenarioCount = layers.reduce((n, l) => n + (l.scenarios?.length || 0), 0);
  const moduleCount = new Set(layers.flatMap(l => (l.scenarios || []).map(s => s.module || 'general'))).size || 1;

  title.textContent = plan.feature || 'Test plan';
  sub.textContent = `${moduleCount} module${moduleCount === 1 ? '' : 's'} · ${layers.length} test layer${layers.length === 1 ? '' : 's'} · ${scenarioCount} scenario${scenarioCount === 1 ? '' : 's'}. ${plan.risk_reason || 'Review the order, then run the plan when ready.'}`;
  const runAll = document.getElementById('pw-run-all');
  runAll.style.display = scenarioCount ? '' : 'none';
  runAll.disabled = !scenarioCount;
  runAll.textContent = planCompleted ? 'Run again' : 'Run plan';

  const order = plan.recommended_order?.length ? plan.recommended_order : layers.map(l => l.type);
  flow.innerHTML = order.map((type, i) => {
    const meta = LAYER_META[type] || LAYER_META.UI;
    const state = planLayerStates[type] || 'pending';
    return `<span class="pw-flow-node ${state}" data-flow-layer="${type}">${meta.icon} ${meta.label}</span>${i < order.length - 1 ? '<span class="pw-flow-arrow">→</span>' : ''}`;
  }).join('');

  const grouped = {};
  layers.forEach((layer, layerIndex) => {
    const scenarios = layer.scenarios?.length ? layer.scenarios : [{ id:`${layer.type}-${layerIndex}`, name: layer.type, module:'general', description:'Layer-level check' }];
    scenarios.forEach(s => {
      const mod = s.module || 'general';
      grouped[mod] = grouped[mod] || [];
      grouped[mod].push({ layer, layerIndex, scenario: s });
    });
  });

  mods.innerHTML = '';
  Object.entries(grouped).forEach(([mod, rows]) => {
    const modEl = document.createElement('div');
    modEl.className = 'pw-mod';
    modEl.innerHTML = `
      <div class="pw-mod-h">
        <span class="pw-mod-dot"></span>
        <span class="pw-mod-name">${esc(mod)}</span>
        <span class="pw-mod-count">${rows.length} planned check${rows.length === 1 ? '' : 's'}</span>
      </div>`;
    const byLayer = {};
    rows.forEach(r => {
      const key = `${r.layer.type}:${r.layerIndex}`;
      byLayer[key] = byLayer[key] || { layer:r.layer, layerIndex:r.layerIndex, scenarios:[] };
      byLayer[key].scenarios.push(r.scenario);
    });
    Object.values(byLayer).forEach(({ layer, layerIndex, scenarios }) => {
      const meta = LAYER_META[layer.type] || LAYER_META.UI;
      const layerState = planLayerStates[layer.type] || 'pending';
      const hideLayerActions = planCompleted || !scenarios.length;
      const layerEl = document.createElement('div');
      layerEl.className = 'pw-layer';
      layerEl.dataset.layer = layer.type;
      layerEl.innerHTML = `
        <div class="pw-layer-h">
          <div class="pw-layer-icon" style="background:rgba(${hexToRgb(meta.color)},0.15);color:#${meta.color}">${meta.icon}</div>
          <div class="pw-layer-main">
            <div class="pw-layer-title">${meta.label} <span class="runner-badge ${layer.runner||'ui'}">${(layer.runner||'ui').toUpperCase()}</span></div>
            <div class="pw-layer-reason">${esc(layer.reason || 'Planned coverage for this module.')}${layer.depends_on ? ` · Depends on ${esc(layer.depends_on)}` : ''}</div>
          </div>
          <span class="pw-status ${layerState}" data-layer-status="${layer.type}">${layerState}</span>
          <div class="pw-layer-actions" style="${hideLayerActions ? 'display:none' : ''}">
            <button class="pw-layer-btn" ${actionAttrs('addScenarioToPlan', [layer.type, layer.runner || 'ui', mod])}>Add scenario</button>
            <button class="pw-layer-btn" ${actionAttrs('runPlan', [layerIndex])}>Run layer</button>
            ${planCompleted ? '' : `<button class="pw-layer-btn" ${actionAttrs('markLayerSkipped', [layer.type])}>Skip</button>`}
          </div>
        </div>
        <div class="pw-scenarios">
	          ${scenarios.map(s => {
	            const key = scenarioKey(layer.type, s);
	            const state = planScenarioStates[key] || 'pending';
	            const canPreview = getSavedPreviewSteps(s).length > 0;
	            return `<div class="pw-scen ${state === 'running' ? 'active' : ''}" data-scenario-key="${esc(key)}">
	              <span class="pw-scen-main">${esc(s.name || s.id)}${s.temporary ? '<span class="pw-scen-temp">temporary</span>' : ''}${s.description ? ` · ${esc(s.description)}` : ''}</span>
	              <span class="pw-scen-actions">
	                ${canPreview ? `<button class="pw-scen-btn" ${actionAttrs('previewScenarioFromPlan', [layer.type, layer.runner || 'ui', s.module || 'general', s.id || s.name || 'scenario', s.name || s.id || 'Scenario', s.description || layer.reason || ''])}>Preview</button>` : ''}
	                ${planCompleted ? '' : `<button class="pw-scen-btn danger" ${actionAttrs('removeScenarioFromPlan', [layer.type, s.module || 'general', s.id || s.name || 'scenario'])}>Remove</button>`}
	              </span>
              <span class="pw-status ${state}">${state}</span>
            </div>`;
          }).join('')}
        </div>`;
      modEl.appendChild(layerEl);
    });
    mods.appendChild(modEl);
  });

  if (!mods.innerHTML) mods.innerHTML = '<div class="pw-empty">No runnable scenarios were mapped yet.</div>';
  wsEl.classList.remove('is-hidden');
}

function updatePlanProgress(evt) {
  if (!evt) return;
  if (evt.layer) planLayerStates[evt.layer] = evt.status || 'running';
  if (evt.scenario) planScenarioStates[scenarioKey(evt.layer, evt.scenario)] = evt.status || 'running';
  if (currentPlan) renderPlanningWorkspace(currentPlan);
}

function updatePlanningFromReport(data) {
  if (!currentPlan || data?.type !== 'plan') return;
  planCompleted = true;
  (data.scenarios || []).forEach(r => {
    const status = resultToPlanState(r.result?.status, r.healCount);
    if (r.layer) planLayerStates[r.layer] = planLayerStates[r.layer] === 'failed' ? 'failed' : status;
    if (r.scenario) planScenarioStates[scenarioKey(r.layer, r.scenario)] = status;
  });
  document.getElementById('pw-run-all').textContent = 'Run again';
  renderPlanningWorkspace(currentPlan);
}







function findScenarioInCurrentPlan(layerType, module, scenarioId) {
  for (const layer of currentPlan?.layers || []) {
    if (layer.type !== layerType) continue;
    const found = (layer.scenarios || []).find(s =>
      String(s.module || 'general') === String(module || 'general') &&
      String(s.id || s.name || 'scenario') === String(scenarioId || '')
    );
    if (found) return found;
  }
  return null;
}

function removeScenarioFromPlan(layerType, module, scenarioId) {
  if (!currentPlan) return;
  if (planCompleted) {
    toast('Completed plans are read-only. Use Run again or Preview.');
    return;
  }
  ws.send(JSON.stringify({
    type: 'edit_plan',
    data: { action: 'remove_scenario', layerType, module, scenarioId },
  }));
}

function addScenarioToPlan(layerType, runner, module) {
  if (!currentPlan) return;
  if (planCompleted) {
    toast('Completed plans are read-only. Use Run again or Preview.');
    return;
  }
  const label = window.prompt('Scenario to add');
  if (!label?.trim()) return;
  ws.send(JSON.stringify({
    type: 'edit_plan',
    data: { action: 'add_scenario', layerType, runner, module, label: label.trim() },
  }));
}

function markLayerSkipped(layerType) {
  if (planCompleted) {
    toast('Completed plans are read-only. Use Run again or Preview.');
    return;
  }
  skippedPlanLayers.add(layerType);
  planLayerStates[layerType] = 'skipped';
  if (currentPlan) renderPlanningWorkspace(currentPlan);
}

function clearPlanningWorkspace() {
  document.getElementById('planning-workspace').classList.add('is-hidden');
}

function closePlanProposal() {
  document.getElementById('plan-proposal').classList.remove('open');
}

function handlePlanOverlayClick(e) {
  if (e.target === document.getElementById('plan-proposal')) closePlanProposal();
}

function runPlan(layerIndex) {
  if (!currentPlan) return;
  if (layerIndex != null && skippedPlanLayers.has(currentPlan.layers?.[layerIndex]?.type)) {
    toast('That layer is skipped');
    return;
  }
  const runnablePlan = layerIndex == null && skippedPlanLayers.size
    ? {
        ...currentPlan,
        layers: (currentPlan.layers || []).filter(l => !skippedPlanLayers.has(l.type)),
        recommended_order: (currentPlan.recommended_order || []).filter(t => !skippedPlanLayers.has(t)),
      }
    : currentPlan;
  if (!(runnablePlan.layers || []).length) {
    toast('No layers left to run');
    return;
  }
  closePlanProposal();
  resetExec();
  planCompleted = false;
  document.getElementById('pw-run-all').textContent = 'Run plan';
  renderPlanningWorkspace(currentPlan);
  addLog(`Executing ${layerIndex == null ? 'the full visual plan' : 'one layer from the visual plan'}.`, 'phase');
  ws.send(JSON.stringify({ type: 'run_plan', data: { plan: runnablePlan, layerIndex } }));
}

let testDesignProcessState = 'idle';
function setAgentState(state) {
  if (state === 'idle' && testDesignProcessState !== 'idle') state = testDesignProcessState;
  const dot=document.getElementById('status-dot'), lbl=document.getElementById('status-label');
  const map={idle:{c:'var(--green)',l:'idle',cls:''},thinking:{c:'var(--amber)',l:'thinking',cls:'busy'},waiting:{c:'var(--amber)',l:'waiting',cls:'busy'},running:{c:'var(--sky)',l:'running',cls:'running'},failed:{c:'var(--red)',l:'needs attention',cls:'failed'}};
  const s=map[state]||map.idle;
  dot.style.background=s.c; dot.className='status-dot '+s.cls; lbl.textContent=s.l;
  if (state === 'running') updateChatPlaceholder('running');
  else if (state === 'thinking' || state === 'waiting') updateChatPlaceholder('thinking');
  else if (currentPlan && activeWorkspace === 'test_assets' && activeJourneyStage === 'plan') updateChatPlaceholder('planning');
  else updateChatPlaceholder(lastReportData?.summary?.failed > 0 ? 'failed' : 'idle');
}
function resetExec() {
  switchWorkspaceTab('runs');
  clearExecutionOutput();
  document.getElementById('exec-scenario-name').textContent='Running...';
  document.getElementById('exec-state-badge').className='running'; document.getElementById('exec-state-badge').textContent='running';
}

function clearExecutionOutput() {
  const previewRunButton = document.getElementById('preview-run-btn');
  if (previewRunButton) previewRunButton.hidden = true;
  resetApiConsole();
  activeExecutionRunner = null;
  previewedScenarioKey = null;
  allScenarioData = [];
  lastReportData = null;
  currentTab = 'all';
  planLayerStates = {};
  planScenarioStates = {};
  document.getElementById('plan-section').style.display='none';
  document.getElementById('plan-title').textContent='What will run';
  document.getElementById('plan-spin').style.display='none';
  document.getElementById('quick-chips').style.display='none';
  document.getElementById('plan-inner').innerHTML='';
  document.getElementById('plan-cnt').textContent='0 steps';
  document.getElementById('stats-bar').style.display='none';
  document.getElementById('explain-result-btn').hidden = true;
  document.getElementById('log-stream').innerHTML='';
  for (const id of ['m-total', 'm-pass', 'm-fail', 'm-skip', 'm-heal']) document.getElementById(id).textContent = '0';
  hideHealCard(); pendingDiff=null;
  if(document.getElementById('drawer').classList.contains('open'))closeDrawer();
  setAssistantBadge(null);
}
function updateChatPlaceholder(mode='idle') {
  const input = document.getElementById('chat-input');
  if (activeDesignIntake) {
    renderAttachedAssistantContext();
    if (activeDesignIntake.status === 'reviewing_cases' && !input.disabled) {
      input.placeholder = 'Refine a case, add coverage, or approve the final proposal above...';
    }
    return;
  }
  const appName = currentApp?.name || 'this app';
  if (mode === 'idle' && !activeSessionChatId && !activeDesignIntake && !activeExplanationContext) {
    input.placeholder = 'Ask about the application, test plans, or execution evidence...';
    return;
  }
  const examples = {
    idle: `Ask what to test, plan coverage, or design a scenario for ${appName}...`,
    app: `Ask about testing ${appName} flows, data, UI, or performance...`,
    thinking: 'I’m reading that. You can add context if there is a specific module in mind...',
    planning: 'Refine the plan, remove a layer, or ask what each part covers...',
    running: 'Ask about progress or what this test is checking...',
    failed: 'Ask why it failed, retry, or design a stronger check...',
    postrun: 'Ask for a summary, failure details, or the next test to run...',
  };
  input.placeholder = examples[mode] || examples.idle;
}

function showUiLibraryPlan(plan, executionPlan) {
  currentPlan = executionPlan;
  planCompleted = plan.status === 'completed';
  renderPlanningWorkspace(executionPlan);
  const legacyRun = document.getElementById('pw-run-all');
  legacyRun.style.display = 'none';
  document.getElementById('pw-title').textContent = plan.name;
  document.getElementById('pw-sub').textContent = `${plan.items.length} selected UI test case${plan.items.length === 1 ? '' : 's'} · ${plan.preparationStatus.replace(/_/g, ' ')}`;
  document.getElementById('ui-plan-explain').hidden = !plan.id;
  updateJourneyNavigation();
}

function runUiExecutionPlan(executionPlan) {
  if (!executionPlan.featureSessionId) currentPlan = executionPlan;
  resetExec();
  planCompleted = false;
  addLog(`Executing ${executionPlan.layers?.[0]?.scenarios?.length || 0} reviewed UI test cases.`, 'phase');
  ws.send(JSON.stringify({ type: 'run_plan', data: { plan: executionPlan, layerIndex: null } }));
}

function showLibraryPreview(testCase, steps, { runnable = true } = {}) {
  document.getElementById('preview-drawer-title').textContent = testCase.title || testCase.scenarioId || 'Test preview';
  document.getElementById('preview-drawer-meta').innerHTML = `<span>${esc(testCase.featureId || 'UI')}</span><strong>${esc(testCase.objective || 'Review the saved browser steps before execution.')}</strong><small>${steps.length} saved step${steps.length === 1 ? '' : 's'} · Ready</small>`;
  document.getElementById('preview-drawer-steps').innerHTML = steps.map((step, index) => {
    const display = humanStep(step);
    return `<div class="preview-step"><span>${index + 1}</span><strong>${esc(display.action)}</strong><p>${esc(display.target)}</p></div>`;
  }).join('');
  document.getElementById('preview-drawer-run').hidden = !runnable;
  document.getElementById('test-preview-drawer').classList.add('open');
  document.getElementById('test-preview-backdrop').classList.add('open');
  document.getElementById('test-preview-drawer').setAttribute('aria-hidden', 'false');
}

function appendFeatureSessionMessage(message, session) {
  if (!message?.id) return;
  const existing = document.getElementById('chat-msgs')
    ?.querySelector(`[data-assistant-message-id="${CSS.escape(message.id)}"]`);
  if (existing) {
    existing.dataset.assistantContextKey = `session:${session.id}`;
    if (message.kind === 'process_summary') renderProcessSummaryMessage(existing, message.structured?.summary || session.processSummary);
    renderedSessionMessageIds.add(message.id);
    return;
  }
  renderedSessionMessageIds.add(message.id);
  if (message.role === 'agent' && message.kind === 'analysis' && message.structured) {
    appendSessionAnalysisMessage(message, session);
  } else if (message.role === 'agent' && message.kind === 'process_summary') {
    const wrap = document.createElement('article');
    wrap.className = 'session-process-summary-message';
    wrap.dataset.assistantMessageId = message.id;
    renderProcessSummaryMessage(wrap, message.structured?.summary || session.processSummary);
    document.getElementById('chat-msgs').appendChild(wrap);
  } else if (message.role === 'agent' && message.kind === 'case_change' && message.structured) {
    appendSessionCaseChangeMessage(message, session);
  } else if (message.role === 'agent' && message.kind === 'context_update' && message.structured) {
    appendSessionContextUpdateMessage(message);
  } else {
    addChatMsg(message.text, message.role === 'user' ? 'user' : 'agent', message.role === 'agent' ? 'session' : null, {
      messageId: message.id,
      contextKey: `session:${session.id}`,
    });
  }
  const appended = document.getElementById('chat-msgs').lastElementChild;
  if (appended && !appended.dataset.assistantMessageId) appended.dataset.assistantMessageId = message.id;
  if (appended) appended.dataset.assistantContextKey = `session:${session.id}`;
}

function renderProcessSummaryMessage(wrap, summary) {
  if (!summary) return;
  const elapsedSeconds = Math.floor(Math.max(0, Number(summary.activeElapsedMs) || 0) / 1000);
  const elapsed = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`;
  const paragraphs = String(summary.overview || '').split(/\n\n+/).filter(Boolean)
    .map(paragraph => `<p>${esc(paragraph)}</p>`).join('');
  const issues = (summary.issues || []).map(issue => `<li><strong>${esc(issue.caseTitle)} · ${esc(humanStatus(issue.classification))}</strong>
    <p>${esc(issue.description)}</p>${issue.failedStep ? `<p>Failed step: ${esc(issue.failedStep)}</p>` : ''}
    ${issue.functionalDefect ? issue.reproductionSteps?.length
      ? `<details><summary>Steps to reproduce</summary><ol>${issue.reproductionSteps.map(step => `<li>${esc(step)}</li>`).join('')}</ol></details>`
      : '<p>Reproduction steps were not recorded for this issue.</p>' : ''}</li>`).join('');
  const updates = (summary.updates || []).map(update => `<li><time>${esc(update.at ? formatDate(update.at) : 'Time not recorded')}</time><p>${esc(update.text)}</p></li>`).join('');
  wrap.innerHTML = `<header><span>Test Design summary</span><strong>${summary.outcome === 'completed' ? 'Process complete' : 'Process report'}</strong></header>
    <div class="session-process-summary-overview">${paragraphs}</div>
    ${issues ? `<section class="session-process-summary-issues"><h4>Issues and findings</h4><ul>${issues}</ul></section>` : ''}
    <details class="session-process-history"><summary>All process updates <span>${(summary.updates || []).length} updates · active time ${elapsed}</span></summary>
      ${updates ? `<ol>${updates}</ol>` : '<p>No process updates were recorded.</p>'}</details>`;
}

function intakeSourceDetails(source) {
  const values = [
    source.acceptanceCriteria,
    source.requirementStatements,
    source.sampleRows?.map(row => Object.values(row).filter(Boolean).join(' · ')),
    source.columns,
    source.fields,
  ].find(candidate => Array.isArray(candidate) && candidate.length) || [];
  return values.slice(0, 5).join(' · ') || source.excerpt || 'Structured source extracted.';
}

function designIntakeSummaryHtml(message, intake = null) {
  const structured = message.structured || {};
  const sources = structured.sourceSummaries || [];
  const knowledgeSources = structured.knowledgeSources || [];
  const unresolvedQuestions = structured.gaps || [];
  const paragraphs = String(message.text || '')
    .split(/\n{2,}/)
    .map(value => value.trim())
    .filter(Boolean)
    .map(paragraph => unresolvedQuestions.length && /^Before I generate the cases, I need\b/i.test(paragraph)
      ? `Before I generate the cases, I need ${unresolvedQuestions.length === 1 ? 'one requirement decision' : `${unresolvedQuestions.length} requirement decisions`} from you.`
      : paragraph);
  const prose = paragraphs.map((paragraph, index) => {
    const lines = paragraph.split('\n').map(value => value.trim()).filter(Boolean);
    return `<p class="${index === 0 ? 'intake-summary-understanding' : index === 1 ? 'intake-summary-findings' : 'intake-summary-gaps'}">${lines.map(esc).join('<br>')}</p>`;
  }).join('');
  return `${prose}
    ${sources.length || knowledgeSources.length || structured.knowledgeWarning ? `<details><summary>Source details · ${sources.length + knowledgeSources.length} source${sources.length + knowledgeSources.length === 1 ? '' : 's'}</summary>
      <div class="intake-source-list">${sources.map(source => `<article class="intake-source"><div><strong>${esc(source.name || 'Session description')}</strong><span>${esc(String(source.kind || 'text').toUpperCase())}</span></div><p>${esc(intakeSourceDetails(source))}</p></article>`).join('')}
        ${knowledgeSources.map(source => `<article class="intake-source"><div><strong>${esc(source.name)}</strong><span>APPLICATION KNOWLEDGE · ${esc(source.heading)}</span></div><p>${esc(source.excerpt)}</p></article>`).join('')}
        ${structured.knowledgeWarning ? `<p class="analysis-warning">${esc(structured.knowledgeWarning)}</p>` : ''}
      </div>
    </details>` : ''}`;
}

function appendDesignIntakeAnalysisMessage(message, intake, { animate = false } = {}) {
  const structured = message.structured || {};
  const wrap = document.createElement('article');
  wrap.className = 'intake-analysis-message';
  wrap.dataset.assistantMessageId = message.id;
  wrap.dataset.assistantContextKey = `intake:${intake.id}`;
  wrap.dataset.designIntakeAnalysis = structured.analysisId || '';
  if (!animate) {
    wrap.innerHTML = designIntakeSummaryHtml(message, intake);
    wrap.dataset.streamComplete = 'true';
    document.getElementById('chat-msgs').appendChild(wrap);
    return wrap;
  }
  const streamId = `intake-summary:${intake.id}:${message.id}`;
  const streamedWrap = startAssistantStream({
    streamId,
    messageId: message.id,
    contextKey: `intake:${intake.id}`,
  }, {
    wrapClass: 'intake-analysis-message',
    bubbleClass: 'intake-analysis-stream',
    finalize: ({ wrap: target }) => {
      target.innerHTML = designIntakeSummaryHtml(message, activeDesignIntake || intake);
      target.dataset.assistantMessageId = message.id;
      target.dataset.assistantContextKey = `intake:${intake.id}`;
      target.dataset.designIntakeAnalysis = structured.analysisId || '';
      target.dataset.streamComplete = 'true';
    },
    onComplete: () => {
      flushDeferredIntakeMessages(intake);
      renderDesignIntakeQuestion(activeDesignIntake);
      renderDesignIntakeWorkflow(activeDesignIntake);
    },
  });
  streamedWrap.dataset.designIntakeAnalysis = structured.analysisId || '';
  streamedWrap.dataset.streamComplete = 'false';
  appendAssistantStreamDelta({ streamId, delta: message.text || '' });
  endAssistantStream({ streamId, text: message.text || '', messageId: message.id });
  return streamedWrap;
}

function appendDesignIntakeProposalSummary(message, intake, { animate = false } = {}) {
  if (!animate) {
    return addChatMsg(message.text || 'The grounded test proposal is ready for review.', 'agent', null, {
      messageId: message.id,
      contextKey: `intake:${intake.id}`,
    });
  }
  const pendingSummary = document.querySelector(`[data-design-intake-analysis][data-assistant-context-key="intake:${CSS.escape(intake.id)}"][data-stream-complete="false"]`);
  if (pendingSummary) {
    if (!deferredIntakeMessageIds.has(message.id)) {
      deferredIntakeMessageIds.add(message.id);
      const queued = deferredIntakeMessages.get(intake.id) || [];
      queued.push(message);
      deferredIntakeMessages.set(intake.id, queued);
    }
    return null;
  }
  return streamDesignIntakeText(message, intake, () => renderDesignIntakeWorkflow(activeDesignIntake));
}

function flushDeferredIntakeMessages(intake) {
  const queued = deferredIntakeMessages.get(intake.id) || [];
  deferredIntakeMessages.delete(intake.id);
  for (const message of queued) {
    deferredIntakeMessageIds.delete(message.id);
    if (document.querySelector(`[data-assistant-message-id="${CSS.escape(message.id)}"]`)) continue;
    appendDesignIntakeProposalSummary(message, intake, { animate: true });
  }
}

function streamDesignIntakeText(message, intake, onComplete = null) {
  const streamId = `intake-message:${intake.id}:${message.id}`;
  const wrap = startAssistantStream({
    streamId,
    messageId: message.id,
    contextKey: `intake:${intake.id}`,
  }, {
    onComplete: onComplete || (() => renderDesignIntakeWorkflow(activeDesignIntake)),
  });
  appendAssistantStreamDelta({ streamId, delta: message.text || '' });
  endAssistantStream({ streamId, text: message.text || '', messageId: message.id });
  return wrap;
}

function appendDesignIntakeFailureMessage(message, intake) {
  const structured = message.structured || {};
  const wrap = document.createElement('article');
  wrap.className = 'intake-analysis-failure';
  wrap.dataset.assistantMessageId = message.id;
  wrap.dataset.assistantContextKey = `intake:${intake.id}`;
  wrap.innerHTML = `<span>Analysis paused</span>
    <p>${esc(message.text || 'AEGIS could not safely complete this analysis.')}</p>
    ${structured.technicalError ? `<details><summary>Technical details</summary><pre>${esc(structured.technicalError)}</pre></details>` : ''}
    ${structured.retryable ? '<button class="btn primary compact" data-ui-action="retry-design-intake-analysis">Retry analysis</button>' : ''}`;
  document.getElementById('chat-msgs').appendChild(wrap);
}

function intakeCommentaryPhase(message) {
  const kind = message.structured?.kind;
  if (message.structured?.failure || message.structured?.issue) return null;
  if (message.kind !== 'certification') return null;
  return message.structured?.semanticMoment && /prepar|preflight|certif|converting|final/i.test(message.structured.semanticMoment)
    || kind === 'preflight' || /prepar|sandbox|selector|certif|verification|browser steps|reset application/i.test(message.text || '')
    ? 'Preparation'
    : 'Analysis';
}

function appendDesignIntakeCommentary(message, intake, phase) {
  const wrap = addChatMsg(message.text, 'agent', null, {
    messageId: message.id,
    contextKey: `intake:${intake.id}`,
  });
  wrap.classList.add('intake-commentary-message');
  wrap.dataset.intakeCommentaryPhase = phase;
  wrap.dataset.messageAt = message.at || '';
}

function collapseDesignIntakeCommentary(intake) {
  const terminal = new Set(['converted', 'superseded']);
  if (!terminal.has(intake.status)) return;
  const messages = document.getElementById('chat-msgs');
  messages.querySelectorAll(
    `.intake-commentary-history[data-intake-commentary-id="${CSS.escape(intake.id)}"]`,
  ).forEach(section => section.remove());
  const commentary = [...messages.querySelectorAll(
    `.intake-commentary-message[data-assistant-context-key="intake:${CSS.escape(intake.id)}"]`,
  )];
  if (!commentary.length) return;
  const section = document.createElement('details');
  section.className = 'intake-commentary-history';
  section.dataset.intakeCommentaryId = intake.id;
  section.dataset.assistantContextKey = `intake:${intake.id}`;
  const elapsedSeconds = Math.floor(Math.max(0, Number(intake.processClock?.elapsedMs) || 0) / 1000);
  const elapsedLabel = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`;
  section.innerHTML = `<summary>All process updates <span>${commentary.length} updates · elapsed ${elapsedLabel}</span></summary><div>${commentary.map(row => `<p><time>${esc(row.dataset.messageAt ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(row.dataset.messageAt)) : '')}</time> ${esc(row.querySelector('.bubble')?.textContent || '')}</p>`).join('')}</div>`;
  commentary[0].replaceWith(section);
  commentary.slice(1).forEach(row => row.remove());
}

function pageDesignIntakeQuestion(intakeId, direction) {
  if (!activeDesignIntake || activeDesignIntake.id !== intakeId) return;
  const gaps = (activeDesignIntake.analysis?.gaps || []).filter(gap => gap.blocking);
  if (!gaps.length) return;
  const current = intakeQuestionPages.get(intakeId) ?? 0;
  intakeQuestionPages.set(intakeId, Math.max(0, Math.min(gaps.length - 1, current + Number(direction || 0))));
  renderDesignIntakeQuestion(activeDesignIntake);
}

function designIntakeDraftPayload(intake = activeDesignIntake) {
  return Object.entries(intake?.draftGapAnswers || {}).map(([gapId, answer]) => ({
    gapId,
    optionId: answer.optionId || undefined,
    customResolution: answer.customResolution || undefined,
  }));
}

function persistDesignIntakeGapDrafts() {
  if (!activeDesignIntake?.id) return;
  ws.send(JSON.stringify({
    type: 'update_design_intake_gap_drafts',
    data: {
      intakeId: activeDesignIntake.id,
      analysisId: activeDesignIntake.analysis?.id,
      answers: designIntakeDraftPayload(),
    },
  }));
}

function selectDesignIntakeGapDraft(intakeId, gapId, optionId) {
  if (!activeDesignIntake || activeDesignIntake.id !== intakeId) return;
  if (gapId === 'performance_scope_target' && optionId === 'performance_include') {
    const input = document.getElementById(`intake-custom-answer-${gapId}`);
    if (input) {
      input.placeholder = 'Enter a target, e.g. P95 under 500 ms';
      input.focus();
    }
    return;
  }
  activeDesignIntake = {
    ...activeDesignIntake,
    draftGapAnswers: {
      ...(activeDesignIntake.draftGapAnswers || {}),
      [gapId]: { optionId },
    },
  };
  const gaps = (activeDesignIntake.analysis?.gaps || []).filter(gap => gap.blocking);
  const current = gaps.findIndex(gap => gap.id === gapId);
  const next = gaps.findIndex((gap, index) => index > current && !activeDesignIntake.draftGapAnswers?.[gap.id]);
  if (next >= 0) intakeQuestionPages.set(intakeId, next);
  renderDesignIntakeQuestion(activeDesignIntake);
  persistDesignIntakeGapDrafts();
}

function selectDesignIntakeCustomDraft(intakeId, gapId) {
  if (!activeDesignIntake || activeDesignIntake.id !== intakeId) return;
  const value = document.getElementById(`intake-custom-answer-${gapId}`)?.value?.trim() || '';
  if (value.length < 4) return toast('Provide a specific custom answer.');
  activeDesignIntake = {
    ...activeDesignIntake,
    draftGapAnswers: {
      ...(activeDesignIntake.draftGapAnswers || {}),
      [gapId]: { customResolution: value },
    },
  };
  const gaps = (activeDesignIntake.analysis?.gaps || []).filter(gap => gap.blocking);
  const current = gaps.findIndex(gap => gap.id === gapId);
  const next = gaps.findIndex((gap, index) => index > current && !activeDesignIntake.draftGapAnswers?.[gap.id]);
  if (next >= 0) intakeQuestionPages.set(intakeId, next);
  renderDesignIntakeQuestion(activeDesignIntake);
  persistDesignIntakeGapDrafts();
}

function submitDesignIntakeGapAnswers(intakeId) {
  if (!activeDesignIntake || activeDesignIntake.id !== intakeId) return;
  const gaps = (activeDesignIntake.analysis?.gaps || []).filter(gap => gap.blocking);
  const firstUnanswered = gaps.findIndex(gap => !activeDesignIntake.draftGapAnswers?.[gap.id]);
  if (firstUnanswered >= 0) {
    intakeQuestionPages.set(intakeId, firstUnanswered);
    renderDesignIntakeQuestion(activeDesignIntake);
    return toast('Answer every requirement question before submitting.');
  }
  const host = document.querySelector(`[data-design-intake-questions="${CSS.escape(intakeId)}"]`);
  host?.querySelectorAll('button,input').forEach(control => { control.disabled = true; });
  showAssistantActivity('Checking requirement answers', {
    contextKey: `intake:${intakeId}`,
    forceLatest: true,
  });
  ws.send(JSON.stringify({
    type: 'submit_design_intake_gap_answers',
    data: {
      intakeId,
      analysisId: activeDesignIntake.analysis?.id,
      answers: designIntakeDraftPayload(),
    },
  }));
}

function retryDesignIntakePreflightCase(caseId) {
  const intake = activeDesignIntake;
  if (!intake?.id || !intake.preflight?.id) return;
  const testCase = intake.proposedCases?.find(candidate => candidate.id === caseId);
  showAssistantActivity(`Retrying ${testCase?.title || 'test case'}`, {
    contextKey: `intake:${intake.id}`,
    forceLatest: true,
  });
  document.querySelectorAll(`[data-preflight-case-issue="${CSS.escape(caseId)}"] button`).forEach(button => {
    button.disabled = true;
  });
  ws.send(JSON.stringify({
    type: 'retry_design_intake_preflight_case',
    data: {
      intakeId: intake.id,
      analysisId: intake.analysis?.id,
      proposalRevision: intake.proposalRevision,
      preflightId: intake.preflight.id,
      caseId,
    },
  }));
}

function designIntakeQuestionHtml(intake, status, analysis) {
  const gaps = (analysis.gaps || []).filter(gap => gap.blocking);
  if (!gaps.length || status !== 'awaiting_answers') return '';
  if (intakeQuestionAnalysisIds.get(intake.id) !== analysis.id) {
    intakeQuestionAnalysisIds.set(intake.id, analysis.id);
    intakeQuestionPages.delete(intake.id);
  }
  if (!intakeQuestionPages.has(intake.id)) {
    const firstUnanswered = gaps.findIndex(gap => !intake.draftGapAnswers?.[gap.id]);
    intakeQuestionPages.set(intake.id, firstUnanswered >= 0 ? firstUnanswered : 0);
  }
  const page = Math.max(0, Math.min(gaps.length - 1, intakeQuestionPages.get(intake.id) ?? 0));
  const gap = gaps[page];
  const draft = intake.draftGapAnswers?.[gap.id] || null;
  const selectedOption = draft?.optionId
    ? gap.options?.find(option => option.id === draft.optionId)
    : null;
  const answeredCount = gaps.filter(candidate => intake.draftGapAnswers?.[candidate.id]).length;
  const complete = answeredCount === gaps.length;

  return `<article class="intake-question-sequence" data-design-intake-questions="${esc(intake.id)}" data-assistant-context-key="intake:${esc(intake.id)}" aria-label="Clarification questions">
    <header>
      <div><span>Clarification required</span><strong>Answer these before I generate test cases</strong></div>
      <nav aria-label="Requirement questions">
        <button ${actionAttrs('pageDesignIntakeQuestion', [intake.id, -1])} ${page === 0 ? 'disabled' : ''} aria-label="Previous question" title="Previous question">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <button ${actionAttrs('pageDesignIntakeQuestion', [intake.id, 1])} ${page === gaps.length - 1 ? 'disabled' : ''} aria-label="Next question" title="Next question">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </button>
      </nav>
    </header>
    <div class="intake-question-count">Question ${page + 1} of ${gaps.length} · ${answeredCount} answered</div>
    <section class="intake-question" data-intake-gap-question>
      <h3>${esc(gap.question || gap.statement)}</h3>
      <p>${esc(gap.impact)}</p>
      ${gap.details ? `<details class="intake-question-details"><summary>Details</summary><p>${esc(gap.details)}</p></details>` : ''}
      ${draft ? `<div class="intake-selected-answer"><span>Draft answer</span><strong>${esc(selectedOption?.label || 'QA supplied resolution')}</strong><p>${esc(selectedOption?.resolution || draft.customResolution || '')}</p></div>` : ''}
      <div class="intake-question-options" role="radiogroup" aria-label="Answer choices">${gap.options.slice(0, 3).map((option, optionIndex) => `<button ${actionAttrs('selectDesignIntakeGapDraft', [intake.id, gap.id, option.id])} role="radio" aria-checked="${draft?.optionId === option.id}" aria-pressed="${draft?.optionId === option.id}"><span>${optionIndex + 1}</span><div><strong>${esc(option.label)}</strong><small>${esc(option.resolution)}</small></div><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>`).join('')}
        <div class="intake-custom-answer"><input id="intake-custom-answer-${esc(gap.id)}" data-intake-custom-resolution maxlength="500" value="${esc(draft?.customResolution || '')}" placeholder="Other: enter the exact behavior"><button ${actionAttrs('selectDesignIntakeCustomDraft', [intake.id, gap.id])}>Use answer</button></div>
      </div>
    </section>
    <div class="intake-question-submit">
      <div class="intake-question-progress" aria-label="${answeredCount} of ${gaps.length} questions answered">${gaps.map((candidate, index) => `<i class="${index === page ? 'current ' : ''}${intake.draftGapAnswers?.[candidate.id] ? 'answered' : ''}"></i>`).join('')}</div>
      <button ${actionAttrs('submitDesignIntakeGapAnswers', [intake.id])} ${complete ? '' : 'disabled'}>Submit all answers</button>
    </div>
  </article>`;
}

function renderDesignIntakeQuestion(intake) {
  const host = document.getElementById('chat-msgs');
  if (!host) return;
  host.querySelectorAll('[data-design-intake-questions]').forEach(question => question.remove());
  const html = designIntakeQuestionHtml(intake, intake?.status, intake?.analysis || {});
  if (!html) return;
  const analysisId = intake?.analysis?.id;
  const summary = analysisId
    ? host.querySelector(`[data-design-intake-analysis="${CSS.escape(analysisId)}"]`)
    : null;
  if (!summary) return;
  summary.insertAdjacentHTML('afterend', html);
  if (assistantOpen && !assistantUserScrolledUp) {
    scrollAssistantToLatest({
      selector: `[data-design-intake-questions="${CSS.escape(intake.id)}"]`,
      force: true,
    });
  }
}

function designReviewMarkup(review) {
  if (!review || !review.scopeHash) return '';
  if (review.status !== 'completed') {
    const message = review.status === 'stale'
      ? 'The proposal changed after this advisory review. The cases remain editable and the previous findings are no longer current.'
      : 'The local advisory review is unavailable. The grounded proposal remains available for QA review.';
    return `<section class="design-review unavailable" aria-label="AI Test Design Review"><header><div><span>Design Review</span><h4>Advisory review unavailable</h4></div><small>${esc(review.status)}</small></header><p>${esc(message)}</p></section>`;
  }
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const sections = [
    ['Strong coverage', findings.filter(item => item.type === 'strength')],
    ['Needs attention', findings.filter(item => ['gap', 'weak_coverage', 'risk', 'review_priority'].includes(item.type))],
    ['Possible overlap', findings.filter(item => item.type === 'redundancy')],
    ['Ambiguity or conflict', findings.filter(item => ['ambiguity', 'conflict'].includes(item.type))],
  ].filter(([, items]) => items.length);
  const findingMarkup = finding => `<article class="design-review-finding ${esc(finding.priority)}">
    <div><strong>${esc(finding.title)}</strong><span>${esc(finding.priority)} · ${esc(finding.confidence)} confidence</span></div>
    <p>${esc(finding.explanation)}</p>
    ${finding.rationale || finding.caseIds?.length || finding.intelligenceIds?.length ? `<details><summary>Why this was surfaced</summary>${finding.rationale ? `<p>${esc(finding.rationale)}</p>` : ''}<div class="design-review-refs">${(finding.caseIds || []).map(id => `<span>Case · ${esc(id)}</span>`).join('')}${(finding.intelligenceIds || []).map(id => `<span>Requirement · ${esc(id)}</span>`).join('')}</div></details>` : ''}
  </article>`;
  return `<section class="design-review" aria-label="AI Test Design Review">
    <header><div><span>AI Test Design Review</span><h4>Behavioral coverage review</h4></div><small>Advisory</small></header>
    ${review.summary ? `<p>${esc(review.summary)}</p>` : ''}
    ${sections.length ? `<div class="design-review-sections">${sections.map(([title, items]) => `<section><h5>${esc(title)} <span>${items.length}</span></h5>${items.map(findingMarkup).join('')}</section>`).join('')}</div>` : '<p>No material coverage concerns were returned by the local review.</p>'}
  </section>`;
}

function renderDesignIntakeWorkflow(intake) {
  const messages = document.getElementById('chat-msgs');
  const transientActivity = document.getElementById('assistant-activity-wrap');
  if (transientActivity?.dataset.designIntakeWorkflow !== intake.id) transientActivity?.remove();
  const workflowSelector = `[data-design-intake-workflow="${CSS.escape(intake.id)}"]`;
  const existingWorkflow = messages.querySelector(workflowSelector);
  messages.querySelectorAll(workflowSelector).forEach(element => {
    if (element !== existingWorkflow) element.remove();
  });
  renderDesignIntakeQuestion(intake);
  const activeSummaryStream = messages.querySelector(`[data-design-intake-analysis][data-assistant-context-key="intake:${CSS.escape(intake.id)}"][data-stream-complete="false"]`);
  const summaryStreamIsRunning = activeSummaryStream
    && [...assistantStreams.values()].some(stream => stream.wrap === activeSummaryStream);
  if (summaryStreamIsRunning && ['awaiting_answers', 'awaiting_layer_selection', 'waiting_for_confirmation'].includes(intake?.status)) {
    return messages.lastElementChild;
  }
  const status = intake.status || 'collecting_context';
  const analysis = intake.analysis || {};
  const displayStatus = analysis.status === 'stale' ? 'stale' : status;
  if (status === 'collecting_context' && !analysis.id && !intake.transientActivity) return null;
  const cases = intake.proposedCases || analysis.proposedCases || [];
  const selected = new Set(intake.selectedCaseIds || cases.filter(testCase => testCase.selected !== false).map(testCase => testCase.id));
  const certification = intake.certification || null;
  const preflight = intake.preflight || null;
  const reconnaissance = intake.reconnaissance || {};
  const testStrategy = intake.testStrategy || analysis.testStrategy || {};
  const statusCopy = {
    analyzing: ['Reading context', 'AEGIS is extracting requirements and checking for gaps.'],
    awaiting_answers: ['Requirement decisions needed', 'Review every question, then submit all answers together.'],
    awaiting_layer_selection: ['Choose testing layers', 'Review the recommendations, then choose which runnable layer to generate.'],
    generating_cases: ['Preparing proposals', 'AEGIS is generating risk-ranked cases from confirmed facts.'],
    waiting_for_confirmation: ['Test proposal ready', 'Review the cases and approve the ones you want. Nothing runs until you approve.'],
    environment_blocked: ['Application page needs attention', 'The documented behavior does not match what is currently available in the application.'],
    preflighting: ['Preparing and checking tests', preflight?.activity?.message || 'I’m matching each browser action to the page and checking that every case has a clear expected result.'],
    preparation_complete: ['Tests ready to run', 'The browser steps are ready. I’m starting the application checks automatically now.'],
    preflight_blocked: ['Some cases need attention', preflight?.activity?.message || 'Review the case shown below. Cases that passed are still saved.'],
    validation_complete: ['Application check complete', 'Review any selector changes or possible product issues before creating the Test Design.'],
    reviewing_cases: ['Review checked cases', preflight?.status === 'passed'
      ? 'Every selected case passed a clean-start application check. The final approval runs them again before saving the design.'
      : 'I’m preparing the browser actions and expected results for the approved cases.'],
    preparing_plan: ['Preparing tests', certification?.activity?.message || 'I’m checking that each approved case has usable browser actions and expected results.'],
    certifying: ['Running approved tests', certification?.activity?.message || 'I’m running the approved cases in the application and checking their expected results.'],
    awaiting_repair_review: ['Automation repair needs review', certification?.activity?.message || 'Review the exact step change before certification continues.'],
    certification_blocked: ['Certification needs QA review', certification?.activity?.message || 'A test could not be safely repaired or verified.'],
    converting: ['Saving Test Design', 'The approved tests passed. I’m saving the Test Design and starting its application run.'],
    converted: ['Test Design ready', 'The approved tests have run in the application. Open Run to review their results; promotion is optional.'],
    superseded: ['Intake closed', 'A newer intake or unrelated conversation replaced this draft.'],
    failed: ['Analysis paused', analysis.error || 'AEGIS could not safely complete grounded analysis. Your sources remain available.'],
    stale: ['Analysis needs refresh', analysis.error || 'Analyze the retained sources again before continuing.'],
  }[displayStatus] || [
    intake.transientActivity?.phase === 'refining_cases' ? 'Refining proposed cases' : 'Analyzing context',
    intake.transientActivity?.message || 'Describe the feature behavior and attach supporting sources.',
  ];
  const hasStoredFailure = status === 'failed'
    && (intake.conversation || []).some(message => message.kind === 'analysis_failure'
      && message.structured?.analysisId === analysis.id);
  if (hasStoredFailure) return messages.lastElementChild;
  if (![
    'reviewing_cases',
    'waiting_for_confirmation',
    'collecting_context',
    'analyzing',
    'awaiting_layer_selection',
    'generating_cases',
    'environment_blocked',
    'preflighting',
    'preparation_complete',
    'preflight_blocked',
    'validation_complete',
    'preparing_plan',
    'certifying',
    'awaiting_repair_review',
    'certification_blocked',
    'converting',
    'failed',
    'converted',
  ].includes(status)
    && analysis.status !== 'stale') {
    return messages.lastElementChild;
  }
  const card = document.createElement('article');
  card.className = ['awaiting_layer_selection', 'reviewing_cases', 'waiting_for_confirmation', 'validation_complete', 'preparation_complete'].includes(status)
    ? 'design-intake-workflow'
    : ['awaiting_repair_review', 'certification_blocked', 'preflight_blocked', 'environment_blocked'].includes(status)
      ? 'design-intake-decision'
      : status === 'failed' ? 'intake-analysis-failure' : 'assistant-activity design-intake-progress';
  card.dataset.designIntakeWorkflow = intake.id;
  card.dataset.assistantContextKey = `intake:${intake.id}`;
  if (card.classList.contains('assistant-activity')) {
    card.id = 'assistant-activity-wrap';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
  }
  const repair = certification?.pendingRepair;
  const failure = certification?.blockedFailure;
  const preflightIssue = preflight?.blockedIssue;
  const preflightIssues = (preflight?.caseIssues || []).filter(issue => issue.status !== 'resolved');
  const stepLabel = step => step
    ? `${step.action || 'step'} ${step.selector || step.value || ''}`.trim()
    : 'Unavailable';
  const proposalCaseGroups = (disabled = false) => ['critical', 'high', 'medium', 'low'].map(risk => {
    const group = cases.filter(testCase => testCase.priority === risk);
    if (!group.length) return '';
    return `<div class="intake-risk-group" data-risk="${risk}">
      <header><strong>${esc(risk)}</strong><span>${group.length} case${group.length === 1 ? '' : 's'}</span></header>
      ${group.map(testCase => `<article class="intake-case-card intake-proposal-case" data-design-intake-proposal-case="${esc(testCase.id)}">
        <input type="checkbox" data-intake-proposal-selected ${selected.has(testCase.id) ? 'checked' : ''} ${disabled || !new Set(testStrategy.selectedLayers || ['UI']).has(testCase.layer || 'UI') ? 'disabled' : ''} aria-label="Include ${esc(testCase.title)}">
        <div class="intake-case-fields">
          <input data-intake-proposal-field="title" value="${esc(testCase.title)}" ${disabled ? 'disabled' : ''} aria-label="Case title">
          <select data-intake-proposal-field="priority" ${disabled ? 'disabled' : ''} aria-label="Priority">${['critical', 'high', 'medium', 'low'].map(value => `<option value="${value}" ${testCase.priority === value ? 'selected' : ''}>${value[0].toUpperCase() + value.slice(1)}</option>`).join('')}</select>
          <textarea data-intake-proposal-field="objective" ${disabled ? 'disabled' : ''} aria-label="Description" placeholder="Describe the behavior this case covers.">${esc(testCase.objective)}</textarea>
          <textarea data-intake-proposal-field="expectedResults" ${disabled ? 'disabled' : ''} aria-label="Expected results" placeholder="Add one expected result per line.">${esc((testCase.expectedResults || []).join('\n'))}</textarea>
        </div>
      </article>`).join('')}
    </div>`;
  }).join('');
  const strategyLayers = (testStrategy.recommendations || [])
    .filter(item => item?.type && Array.isArray(item.evidenceIds) && item.evidenceIds.length && item.reason)
    .map(item => [item.type, item.label || item.type, item]);
  const selectedLayers = new Set(testStrategy.selectedLayers || ['UI']);
  const strategyLocked = ['converted', 'superseded', 'preparing_plan', 'certifying', 'awaiting_repair_review', 'converting'].includes(status);
  const proposalStrategyMarkup = `<section class="intake-test-strategy" data-design-intake-strategy="${esc(intake.id)}" aria-label="Testing layers">
    <header><strong>Recommended testing layers</strong><span>Only layers supported by your requirements or observed application behavior are shown. UI cases are the only layer runnable in this Test Design today.</span></header>
    ${strategyLayers.length ? `<div class="intake-test-strategy-options">${strategyLayers.map(([type, label, item]) => {
      const available = type === 'UI';
      const explanation = testingScopeExplanation(item, intake);
      const details = `<p>${esc(explanation.reason)}</p>${explanation.basis ? `<p>${esc(explanation.basis)}</p>` : ''}`;
      return `<label class="intake-test-strategy-option ${available ? 'available' : 'deferred'}">
        <input type="checkbox" role="switch" data-intake-test-layer="${type}" ${selectedLayers.has(type) ? 'checked' : ''} ${strategyLocked ? 'disabled' : ''} aria-label="${esc(label)}">
        <span><strong>${esc(label)} · Recommended${!available ? ' · Not yet runnable' : ''}</strong>
          <details><summary>Why this fits</summary>${details}</details>
          ${!available ? '<small class="strategy-prerequisites">Selecting this layer records your preference only; it adds no cases and will not be executed.</small>' : ''}
        </span>
      </label>`;
    }).join('')}</div>` : '<p class="intake-test-strategy-empty">There is not enough evidence to recommend a testing layer yet.</p>'}<small data-intake-strategy-status aria-live="polite">${testStrategy.updatedAt ? 'Saved with this design.' : ''}</small>
  </section>`;
  const activePreflightIssue = preflightIssues[0] || null;
  const preflightIssueCards = (activePreflightIssue ? [activePreflightIssue] : []).map(issue => {
    const manualDecision = ['functional_defect', 'unknown'].includes(issue.type);
    const environmentDecision = issue.type === 'environment_error';
    const preparationDecision = issue.type === 'preparation_error';
    const selectorDecision = ['selector_issue', 'automation_unresolved'].includes(issue.type);
    const issueMessage = preparationDecision || selectorDecision
      ? 'I could not match one of this case’s steps to a usable control or expected result, so I stopped before treating it as an application failure. Edit this case or exclude it; other prepared cases are kept.'
      : issue.error || 'This test case needs QA review.';
    return `<article class="intake-preflight-issue" data-preflight-case-issue="${esc(issue.caseId)}">
      <header><span>${esc(issue.type.replace(/_/g, ' '))}</span><strong>${esc(issue.caseTitle || issue.caseId)}</strong></header>
      <p>${esc(issueMessage)}</p>
      <details><summary>Review evidence</summary><p>Failed step: ${esc(stepLabel(issue.failedStep))}</p><pre>${esc(JSON.stringify(issue.evidence || {}, null, 2))}</pre></details>
      <footer>
        ${environmentDecision ? `<button class="btn primary compact" ${actionAttrs('retryDesignIntakePreflightCase', [issue.caseId])}>Retry after environment fix</button>` : ''}
        ${preparationDecision || selectorDecision ? `<button class="btn primary compact" data-ui-action="edit-blocked-design-intake">Edit test case</button><button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(issue.caseId)}" data-decision="exclude">Exclude from plan</button>` : ''}
        ${!manualDecision && !environmentDecision && !preparationDecision && !selectorDecision ? '<span class="preflight-review-required">No safe automatic change was available. Review the case details before deciding what to do.</span>' : ''}
        ${manualDecision ? `<details class="intake-manual-decision"><summary>Review manually</summary><div>
          <button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(issue.caseId)}" data-decision="keep">Keep and retry later</button>
          <button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(issue.caseId)}" data-decision="exclude">Exclude from plan</button>
          <button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(issue.caseId)}" data-decision="known_defect">Mark as known defect</button>
        </div></details>` : ''}
      </footer>
    </article>`;
  }).join('');
  card.innerHTML = status === 'converted'
    ? '<button class="btn ghost compact design-intake-created" disabled>Test Design ready</button>'
    : status === 'awaiting_repair_review' && repair
      ? `<header><span>Repair review</span><strong>${esc(repair.caseTitle || 'Automation repair')}</strong><p>The repaired test passed, but QA must approve the changed browser step.</p></header>
        <section class="certification-repair-diff">
          <div><span>Original step</span><code>${esc(stepLabel(repair.failedStep))}</code></div>
          <div><span>Repaired step</span><code>${esc(stepLabel(repair.repairedStep))}</code></div>
          <div><span>Classification</span><strong>${esc(repair.classification?.type || 'automation')} · ${esc(repair.classification?.confidence || 'unknown')} confidence</strong></div>
          <details><summary>Evidence and technical details</summary><p>${esc(repair.error || 'The original automation step did not match the live application.')}</p><pre>${esc(JSON.stringify(repair.diff || {}, null, 2))}</pre></details>
        </section>
        <footer><button class="btn ghost compact" data-ui-action="review-design-intake-repair" data-decision="reject">Reject repair</button><button class="btn primary compact" data-ui-action="review-design-intake-repair" data-decision="approve">Approve repair &amp; verify all</button></footer>`
    : status === 'environment_blocked'
      ? `<header><span>Requirement alignment</span><strong>Application evidence does not match</strong><p>AEGIS stopped before generating test cases.</p></header>
        <section class="environment-mismatch-list">${(reconnaissance.mismatches || []).map(mismatch => `<article>
          <div><span>Requirements say</span><p>${esc(mismatch.requirement || 'The documented behavior must be available.')}</p></div>
          <div><span>Application shows</span><p>${esc(mismatch.application || 'The required application evidence was not found.')}</p></div>
          <div><span>QA action</span><p>${esc(mismatch.action || 'Review the application and supplied requirement.')}</p></div>
        </article>`).join('')}</section>
        <footer><button class="btn primary compact" data-ui-action="recheck-design-intake-environment">Recheck application</button></footer>`
    : status === 'preflight_blocked'
      ? `<header><span>Case review</span><strong>Case 1 of ${preflightIssues.length || 1} needing attention</strong><p>Choose what to do with this case. Cases that passed and their prepared steps are kept.</p></header>
        <section class="intake-preflight-issues">${preflightIssueCards || `<article class="intake-preflight-issue"><p>${esc(preflightIssue?.error || statusCopy[1])}</p></article>`}</section>
        <footer>${preflightIssue?.type === 'environment_error' && !preflightIssue?.caseId ? '<button class="btn primary compact" data-ui-action="recheck-design-intake-environment">Recheck application</button>' : ''}</footer>`
    : status === 'certification_blocked'
      ? `<header><span>Certification blocked</span><strong>${esc(failure?.caseTitle || 'QA review required')}</strong><p>${esc(failure?.error || statusCopy[1])}</p></header>
        <section>
          <div class="certification-failure-meta"><span>${esc(failure?.type || 'unknown')}</span><strong>${esc(failure?.classification?.reason || 'AEGIS could not safely continue certification.')}</strong></div>
          <details><summary>Review evidence</summary><p>Failed step: ${esc(stepLabel(failure?.failedStep))}</p><pre>${esc(JSON.stringify(failure?.evidence || {}, null, 2))}</pre></details>
        </section>
        <footer><button class="btn ghost compact" data-ui-action="edit-blocked-design-intake">Edit test cases</button><button class="btn primary compact" data-ui-action="${certification?.status === 'interrupted' ? 'resume-design-intake-certification' : 'retry-design-intake-case'}">${certification?.status === 'interrupted' ? 'Resume certification' : 'Retry after application fix'}</button></footer>`
    : status === 'failed'
      ? `<span>Analysis paused</span><p>${esc(statusCopy[1])}</p>${analysis.technicalError ? `<details><summary>Technical details</summary><pre>${esc(analysis.technicalError)}</pre></details>` : ''}<button class="btn primary compact" data-ui-action="retry-design-intake-analysis">Retry analysis</button>`
    : status === 'awaiting_layer_selection'
      ? `<header><span>Testing scope</span><strong>Choose what to generate</strong><p>Only selected UI testing can generate cases and run today. Other selected layers are saved as recommendations, but will not create or execute cases.</p></header>
        ${proposalStrategyMarkup}
        <footer><button class="btn primary compact" data-ui-action="generate-design-intake-cases" ${selectedLayers.has('UI') && strategyLayers.some(([type]) => type === 'UI') ? '' : 'disabled'}>Generate UI cases</button></footer>`
    : ['waiting_for_confirmation', 'reviewing_cases'].includes(status)
      ? `<header><span>Test proposal</span><strong>${cases.length} cases proposed</strong><p>${status === 'reviewing_cases' ? 'Update these fields directly or describe the change in chat. Nothing will run until you approve the selection.' : 'Edit the proposed coverage directly, exclude cases with their checkboxes, or use Modify for conversational changes.'}</p></header>
        <section class="intake-proposal-counts">${['critical', 'high', 'medium', 'low'].map(risk => `<div><span>${risk[0].toUpperCase() + risk.slice(1)}</span><strong>${cases.filter(testCase => testCase.priority === risk).length}</strong></div>`).join('')}</section>
        ${proposalStrategyMarkup}
        ${designReviewMarkup(analysis.testDesignReview)}
        <section class="intake-case-review" data-intake-case-review>
          <div class="intake-case-review-scroll" data-intake-case-review-scroll>
            ${proposalCaseGroups()}
          </div>
        </section>
        <footer>
          <button class="btn primary compact" data-ui-action="confirm-design-intake-cases" data-decision="approve" ${selected.size ? '' : 'disabled'}>Approve selected (${selected.size})</button>
          <button class="btn ghost compact" data-ui-action="confirm-design-intake-cases" data-decision="modify">Modify</button>
        </footer>`
    : status === 'validation_complete'
      ? (() => {
          const passed = (preflight?.caseResults || []).filter(result => result.status === 'passed').length;
          const corrections = preflight?.selectorCorrections || [];
          const defects = preflight?.excludedDefects || [];
          return `<header><span>Application check complete</span><strong>Here’s what passed and what needs review</strong><p>Passed cases are ready. Any listed correction changes test automation only; possible application issues remain visible for your decision.</p></header>
            <section class="intake-validation-counts">
              <div><span>Passed</span><strong>${passed} cases</strong></div>
              <div><span>Auto-corrected</span><strong>${corrections.length} selector issue${corrections.length === 1 ? '' : 's'}</strong></div>
              <div><span>Excluded</span><strong>${defects.length} possible defect${defects.length === 1 ? '' : 's'}</strong></div>
            </section>
            ${corrections.length ? `<section><h4>Selector corrections</h4><ul class="intake-validation-list">${corrections.map(item => `<li>${esc(stepLabel(item.originalStep))} corrected to ${esc(stepLabel(item.repairedStep))}</li>`).join('')}</ul></section>` : ''}
            ${defects.length ? `<section><h4>Possible defects excluded</h4><ul class="intake-validation-list">${defects.map(item => `<li><strong>${esc(item.caseTitle || item.caseId)}</strong><span>${esc(item.error || 'The expected application outcome was not observed.')}</span><div class="intake-defect-actions">
              <button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(item.caseId)}" data-decision="keep" ${item.decision === 'keep' ? 'disabled' : ''}>${item.decision === 'keep' ? 'Kept in plan' : 'Keep case anyway'}</button>
              <button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(item.caseId)}" data-decision="exclude" ${!item.decision || item.decision === 'exclude' ? 'disabled' : ''}>${item.decision === 'exclude' ? 'Excluded' : 'Exclude from plan'}</button>
              <button class="btn ghost compact" data-ui-action="resolve-design-intake-defect" data-case-id="${esc(item.caseId)}" data-decision="known_defect" ${item.decision === 'known_defect' ? 'disabled' : ''}>${item.decision === 'known_defect' ? 'Known defect' : 'Mark as known defect'}</button>
            </div></li>`).join('')}</ul><p>Kept cases remain in the real execution plan. Excluded and known-defect cases stay in the intake audit.</p></section>` : ''}
            <footer>
              <button class="btn primary compact" data-ui-action="approve-design-intake" ${selected.size ? '' : 'disabled'}>Approve &amp; create (${selected.size})</button>
              ${corrections.length ? '<button class="btn ghost compact" data-ui-action="review-intake-validation-detail" data-detail="corrections">Review corrections</button>' : ''}
              ${defects.length ? '<button class="btn ghost compact" data-ui-action="review-intake-validation-detail" data-detail="defects">Review defect</button>' : ''}
            </footer>`;
        })()
    : status === 'preparation_complete'
      ? (() => {
          const handoffFailed = [...(intake.conversation || [])].reverse().some(message =>
            message.structured?.kind === 'automatic_certification_handoff_error'
          );
          return `<header><span>${handoffFailed ? 'Application checks need a retry' : 'Ready for your approval'}</span><strong>${preflight?.preparedPlans?.length || 0} cases are ready</strong><p>${handoffFailed
            ? 'The browser steps are prepared, but the application checks did not start. Retry the approved cases here; you do not need to review them again.'
            : 'The browser steps are ready. AEGIS is creating the Test Design and starting the approved application run.'}</p></header>
            ${handoffFailed ? '<footer><span>The automatic handoff needs attention. Review the Test Design in Run before retrying.</span></footer>' : '<footer><button class="btn primary compact" disabled>Starting automatic run…</button></footer>'}`;
        })()
    : (() => {
      const activity = preflight?.activity || certification?.activity || intake.transientActivity || {};
      const preparationProgress = preflight?.preparationProgress;
      const isPreparing = ['queued', 'preparing'].includes(preflight?.status)
        || status === 'preflighting' && ['preparing_steps', 'preparing_preflight'].includes(preflight?.activity?.phase);
      const progressCurrent = isPreparing
        ? preparationProgress?.completedPreparations ?? preparationProgress?.completedCases ?? preflight?.completedCases ?? 0
        : preflight?.completedCases ?? certification?.completedCases ?? 0;
      const progressTotal = isPreparing
        ? preparationProgress?.totalCases ?? preflight?.totalCases ?? selected.size
        : preflight?.totalCases ?? certification?.totalCases ?? 0;
      const progress = progressTotal > 0
        ? `${Math.min(progressCurrent, progressTotal)} of ${progressTotal}`
        : '';
      return `<span class="assistant-activity-label">${esc(activity.label || statusCopy[0])}</span>${progress ? `<small>${esc(progress)}</small>` : ''}`;
    })();
  if (existingWorkflow?.isConnected) {
    const caseList = existingWorkflow.querySelector('[data-intake-case-review-scroll]');
    const caseListScrollTop = caseList?.scrollTop || 0;
    existingWorkflow.className = card.className;
    if (card.id) existingWorkflow.id = card.id;
    else existingWorkflow.removeAttribute('id');
    if (card.hasAttribute('role')) existingWorkflow.setAttribute('role', card.getAttribute('role'));
    else existingWorkflow.removeAttribute('role');
    if (card.hasAttribute('aria-live')) existingWorkflow.setAttribute('aria-live', card.getAttribute('aria-live'));
    else existingWorkflow.removeAttribute('aria-live');
    existingWorkflow.innerHTML = card.innerHTML;
    const nextCaseList = existingWorkflow.querySelector('[data-intake-case-review-scroll]');
    if (nextCaseList) nextCaseList.scrollTop = caseListScrollTop;
    return existingWorkflow;
  }
  messages.appendChild(card);
  return card;
}

function upgradeStreamedIntakeSummary(existing, message, intake) {
  const streamId = existing.dataset.assistantStreamId;
  const stream = streamId ? assistantStreams.get(streamId) : null;
  if (stream?.raf) window.cancelAnimationFrame(stream.raf);
  if (streamId) assistantStreams.delete(streamId);

  existing.className = 'intake-analysis-message';
  existing.removeAttribute('data-assistant-stream-id');
  existing.dataset.assistantMessageId = message.id;
  existing.dataset.assistantContextKey = `intake:${intake.id}`;
  existing.dataset.designIntakeAnalysis = message.structured?.analysisId || intake.analysis?.id || '';
  existing.dataset.streamComplete = 'true';
  existing.innerHTML = designIntakeSummaryHtml(message, intake);
  streamedAssistantMessageIds.add(message.id);
  return existing;
}

function appendDesignIntakeMessage(message, intake, { animate = false } = {}) {
  if (!message?.id) return;
  const contextKey = `intake:${intake.id}`;
  const existing = document.querySelector(`[data-assistant-message-id="${CSS.escape(message.id)}"]`);
  if (existing) {
    existing.dataset.assistantContextKey = contextKey;
    if (message.role === 'agent'
      && ['analysis', 'source_summary'].includes(message.kind)
      && (!existing.classList.contains('intake-analysis-message')
        || existing.dataset.designIntakeAnalysis !== String(message.structured?.analysisId || ''))) {
      upgradeStreamedIntakeSummary(existing, message, intake);
    }
    return;
  }
  if (message.role === 'agent' && message.kind === 'gap_rationale') return;
  if (message.role === 'agent' && ['analysis', 'source_summary'].includes(message.kind)) {
    appendDesignIntakeAnalysisMessage(message, intake, { animate });
    return;
  }
  if (message.role === 'agent' && message.kind === 'proposal_summary') {
    appendDesignIntakeProposalSummary(message, intake, { animate });
    return;
  }
  if (message.role === 'agent' && message.kind === 'analysis_failure') {
    appendDesignIntakeFailureMessage(message, intake);
    return;
  }
  const commentaryPhase = intakeCommentaryPhase(message);
  if (commentaryPhase) {
    appendDesignIntakeCommentary(message, intake, commentaryPhase);
    return;
  }
  if (message.kind === 'gap_answer' && message.structured?.gapId) {
    const gap = intake.analysis?.gaps?.find(candidate => candidate.id === message.structured.gapId);
    if (!gap) return;
    const selected = gap.options?.find(option => option.id === message.structured.optionId);
    const row = document.createElement('details');
    row.className = 'intake-question-history';
    row.dataset.assistantMessageId = message.id;
    row.dataset.assistantContextKey = contextKey;
    row.innerHTML = `<summary><span>Asked question</span>${esc(gap.question || gap.statement)}</summary>
      <div><p>${esc(gap.impact || '')}</p><strong>${esc(selected?.label || message.structured.label || 'QA supplied resolution')}</strong><p>${esc(selected?.resolution || message.text || '')}</p>${gap.details ? `<details class="intake-question-details"><summary>Details</summary><p>${esc(gap.details)}</p></details>` : ''}</div>`;
    document.getElementById('chat-msgs').appendChild(row);
    return;
  }
  if (message.role === 'agent' && message.kind === 'case_change' && message.structured) {
    const history = intake.caseChangeHistory || [];
    const stored = history.find(item => item.id === message.structured.changeId);
    const canUndo = message.structured.canUndo && stored && !stored.undoneAt;
    const wrap = document.createElement('div');
    wrap.className = 'session-case-change-message';
    wrap.dataset.assistantMessageId = message.id;
    wrap.dataset.assistantContextKey = contextKey;
    wrap.innerHTML = `<div><span>Cases updated</span><strong>${esc(message.text || '')}</strong></div>
      ${canUndo ? `<button data-ui-action="undo-design-intake-change" data-change-id="${esc(message.structured.changeId)}">Undo</button>` : ''}`;
    document.getElementById('chat-msgs').appendChild(wrap);
    return;
  }
  if (message.role === 'agent' && animate) {
    streamDesignIntakeText(message, intake);
    return;
  }
  const rendered = addChatMsg(message.text, message.role === 'user' ? 'user' : 'agent', null, {
    messageId: message.id,
    contextKey,
  });
}

function showDesignIntakeConversation(intake, { announce = false, passive = false } = {}) {
  if (!intake?.id) return;
  const messages = document.getElementById('chat-msgs');
  const contextKey = `intake:${intake.id}`;
  const wasNearLatest = !messages
    || messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  if (intake.status === 'superseded') {
    delete assistantConversationRegistry[contextKey];
    delete assistantConversationEntities[contextKey];
    if (activeDesignIntake?.id === intake.id) clearAssistantContext({ supersede: false });
    else renderAssistantConversationPicker();
    return;
  }
  registerAssistantConversation(contextKey, {
    type: 'test_design_intake',
    label: intake.title || 'New test design',
    updatedAt: intake.updatedAt,
  }, intake);
  if (passive && assistantCanvasKey() !== contextKey && activeDesignIntake?.id !== intake.id) return;
  prepareAssistantCanvas(contextKey);
  document.querySelectorAll('.design-intake-workflow').forEach(workflow => {
    if (workflow.dataset.designIntakeWorkflow === intake.id) return;
    workflow.querySelectorAll('button,input,select,textarea').forEach(control => { control.disabled = true; });
    const approval = workflow.querySelector('[data-ui-action="approve-design-intake"]');
    if (approval) approval.textContent = 'Intake no longer active';
  });
  document.querySelectorAll('.assistant-context-reset-space').forEach(element => element.remove());
  activeSessionChatId = null;
  activeExplanationContext = null;
  activeDesignIntake = intake;
  activeAssistantContextKey = contextKey;
  activeAssistantContextLabel = 'New test design';
  messages.querySelectorAll(
    `.intake-summary-coverage[data-assistant-context-key="intake:${CSS.escape(intake.id)}"],
     [data-design-intake-gap-rationale][data-assistant-context-key="intake:${CSS.escape(intake.id)}"]`,
  ).forEach(element => element.remove());
  messages.querySelectorAll(
    `.intake-analysis-message[data-assistant-context-key="intake:${CSS.escape(intake.id)}"] .intake-summary-list`,
  ).forEach(element => element.remove());
  const hydrated = hydratedDesignIntakes.has(intake.id);
  (intake.conversation || []).slice(-30).forEach(message => appendDesignIntakeMessage(message, intake, { animate: hydrated }));
  renderDesignIntakeQuestion(intake);
  if (announce && !(intake.conversation || []).length
    && !messages.querySelector(`[data-assistant-intake-empty="${CSS.escape(intake.id)}"]`)) {
    const intro = document.createElement('div');
    intro.className = 'assistant-thread-empty assistant-intake-start';
    intro.dataset.assistantIntakeEmpty = intake.id;
    intro.dataset.assistantContextKey = contextKey;
    intro.innerHTML = '<strong>Start a new Test Design</strong><p>Describe the feature or product change, then attach requirements or test data in the same message.</p>';
    messages.appendChild(intro);
  }
  document.querySelectorAll('.assistant-context-reset-space').forEach(element => element.remove());
  renderDesignIntakeWorkflow(intake);
  renderAttachedAssistantContext();
  collapseDesignIntakeCommentary(intake);
  scrollAssistantToLatest({
    contextKey: `intake:${intake.id}`,
    selector: null,
    force: !passive || wasNearLatest,
  });
  document.getElementById('chat-intent-badge').textContent = 'test design intake';
  saveCurrentUiWorkspace();
}

async function discardDesignIntake() {
  if (!activeDesignIntake?.id || !window.confirm('Discard this provisional Test Design conversation and its private files?')) return;
  const intakeId = activeDesignIntake.id;
  try {
    await uiTesting?.discardDesignIntake?.(intakeId);
    delete assistantConversationRegistry[`intake:${intakeId}`];
    delete assistantConversationEntities[`intake:${intakeId}`];
    activeDesignIntake = null;
    clearAssistantContext({ supersede: false });
    addChatMsg('The provisional Test Design was discarded. No Test Design entry was created.', 'agent');
  } catch (error) {
    toast(error.message || 'The provisional Test Design could not be discarded.');
  }
}

function showFeatureSessionConversation(session, { announce = false, passive = false, freshContext = false } = {}) {
  if (!session) {
    if (activeSessionChatId) clearAssistantContext();
    return;
  }
  const contextKey = `session:${session.id}`;
  registerAssistantConversation(contextKey, {
    type: 'test_design',
    label: /^untitled\b/i.test(session.title || '') ? 'New test design' : session.title,
    updatedAt: session.updatedAt,
  }, session);
  if (passive && activeSessionChatId !== session.id) return;
  prepareAssistantCanvas(contextKey);
  document.querySelectorAll('.design-intake-workflow').forEach(workflow => {
    workflow.querySelectorAll('button,input,select,textarea').forEach(control => { control.disabled = true; });
  });
  activeDesignIntake = null;
  activeExplanationContext = null;
  activeAssistantContextKey = contextKey;
  activeAssistantContextLabel = /^untitled\b/i.test(session.title) ? 'New test design' : session.title;
  activeSessionChatId = session.id;
  const sessionActions = document.getElementById('session-chat-actions');
  const analyzeButton = sessionActions.querySelector('[data-action="analyzeActiveFeatureSession"]');
  if (analyzeButton) {
    const ready = session.title?.trim().length >= 4 && !/^untitled\b/i.test(session.title) && session.goal?.trim().length >= 12;
    analyzeButton.disabled = !ready;
    analyzeButton.title = ready ? 'Analyze the saved design context' : 'Save a meaningful title and testing goal before analysis';
  }
  renderAttachedAssistantContext();
  const summarizedMessages = new Set((session.processSummary?.updates || []).map(update => update.id));
  (session.conversation || []).slice(-100).filter(message =>
    message.kind !== 'process_summary'
      && (message.role !== 'agent' || (!session.processSummary
        ? !summarizedMessages.has(message.id)
        : ['case_change', 'context_update'].includes(message.kind)))
  ).forEach(message => appendFeatureSessionMessage(message, session));
  const introId = `session-intro:${session.id}`;
  if (announce && !(session.conversation || []).length
    && !document.querySelector(`[data-assistant-message-id="${CSS.escape(introId)}"]`)) {
    addChatMsg('What feature or product change are you testing? Add a brief description and attach requirements or test data in the same message.', 'agent', 'session', {
      messageId: introId,
      contextKey: `session:${session.id}`,
    });
  }
  ensureSessionContextSummary(session, { fresh: freshContext });
  focusAssistantContext(`session:${session.id}`, freshContext ? 'start' : 'nearest');
  if (session.processSummary) {
    const messages = document.getElementById('chat-msgs');
    const summaryId = `process-summary:${session.sourceIntakeId || session.id}`;
    let wrap = [...messages.querySelectorAll('.session-process-summary-message')]
      .find(item => item.dataset.assistantMessageId === summaryId);
    if (!wrap) {
      wrap = document.createElement('article');
      wrap.className = 'session-process-summary-message';
      wrap.dataset.assistantMessageId = summaryId;
      wrap.dataset.assistantContextKey = contextKey;
      messages.appendChild(wrap);
    }
    const history = new Map((session.processSummary.updates || []).map(update => [update.id, update]));
    (session.conversation || []).filter(message => message.role === 'agent' && message.kind !== 'process_summary')
      .forEach(message => history.set(message.id, { id: message.id, at: message.at || null, text: message.text || '' }));
    renderProcessSummaryMessage(wrap, {
      ...session.processSummary,
      updates: [...history.values()].filter(update => update.text?.trim()),
    });
  }
  document.getElementById('chat-intent-badge').textContent = 'test design';
  saveCurrentUiWorkspace();
}

function appendSessionContextUpdateMessage(message) {
  const fields = Object.keys(message.structured?.contextPatch || {}).map(key => key.replace(/([A-Z])/g, ' $1').toLowerCase());
  const wrap = document.createElement('div');
  wrap.className = 'session-context-update-message';
  if (message.id) wrap.dataset.assistantMessageId = message.id;
  wrap.innerHTML = `<span>Context updated${fields.length ? ` · ${fields.map(esc).join(', ')}` : ''}</span><strong>${esc(message.text || '')}</strong>`;
  document.getElementById('chat-msgs').appendChild(wrap);
}

function appendSessionCaseChangeMessage(message, session) {
  const change = message.structured || {};
  const history = session.caseChangeHistory || [];
  const stored = history.find(item => item.id === change.changeId);
  const canUndo = change.canUndo && stored && !stored.undoneAt;
  const wrap = document.createElement('div');
  wrap.className = 'session-case-change-message';
  if (message.id) wrap.dataset.assistantMessageId = message.id;
  wrap.innerHTML = `<div><span>${change.operation === 'undo' ? 'Change restored' : 'Cases updated'}</span><strong>${esc(message.text || '')}</strong></div>
    ${canUndo ? `<button data-ui-action="undo-session-case-change" data-change-id="${esc(change.changeId)}">Undo</button>` : ''}`;
  document.getElementById('chat-msgs').appendChild(wrap);
}

function appendSessionAnalysisMessage(message, session = null) {
  const structured = message.structured || {};
  const sources = structured.sourceSummaries || [];
  const gaps = structured.gaps || [];
  const cases = structured.cases || [];
  const counts = structured.riskCounts || {};
  const approved = session?.analysis?.id === structured.analysisId && session.analysis?.proposalStatus === 'approved';
  const wrap = document.createElement('article');
  wrap.className = 'session-analysis-message';
  if (message.id) wrap.dataset.assistantMessageId = message.id;
  wrap.innerHTML = `
    <header><span>Context analysis</span><strong>${esc(message.text || 'Analysis completed.')}</strong></header>
    <section><b>1. What I read</b>${sources.map(source => `<div class="session-analysis-source"><strong>${esc(source.name)}</strong><span>${esc(String(source.kind || 'text').toUpperCase())}</span><p>${esc((source.acceptanceCriteria || source.requirementStatements || source.columns || source.fields || []).slice(0, 5).join(' · ') || source.excerpt || 'Structured source extracted.')}</p></div>`).join('')}</section>
    <section><b>2. Requirement gaps</b>${gaps.length ? gaps.map(gap => `<div class="session-analysis-chat-gap"><span>${esc(String(gap.classification || 'other').replace(/_/g, ' '))}</span><strong>${esc(gap.statement)}</strong><p>${esc(gap.impact)}</p><div>${gap.options.map(option => `<button data-ui-action="resolve-analysis-gap" data-gap-id="${esc(gap.id)}" data-option-id="${esc(option.id)}" class="${gap.selectedOptionId === option.id ? 'selected' : ''}">${esc(option.label)}</button>`).join('')}</div></div>`).join('') : '<p>No requirement gaps were found.</p>'}</section>
    ${cases.length ? `<section><b>3. Proposed cases</b><div class="session-chat-risk-counts">${['critical','high','medium','low'].map(risk => `<span><strong>${counts[risk] || 0}</strong>${esc(risk)}</span>`).join('')}</div>${['critical','high','medium','low'].map(risk => {
      const group = cases.filter(testCase => testCase.priority === risk);
      return group.length ? `<div class="session-chat-case-group"><strong>${esc(risk)}</strong>${group.map(testCase => `<span>${esc(testCase.title)}</span>`).join('')}</div>` : '';
    }).join('')}<button class="btn primary compact" data-ui-action="${approved ? 'review-generated-cases' : 'approve-proposed-cases'}">${approved ? 'Edit approved cases' : 'Approve & create cases'}</button></section>` : ''}
  `;
  document.getElementById('chat-msgs').appendChild(wrap);
}

function discussFeatureSession(session) {
  const needsIntake = !session.title || /^untitled\b/i.test(session.title) || String(session.goal || '').trim().length < 12;
  showFeatureSessionConversation(session, {
    announce: needsIntake && !(session.conversation || []).length,
    freshContext: true,
  });
  setAssistantOpen(true);
}

function triggerSessionAttachment() {
  if (activeDesignIntake?.status === 'awaiting_answers') return toast('Answer the active requirement question before attaching more files.');
  if (activeDesignIntake?.status === 'awaiting_layer_selection') return toast('Choose testing layers before attaching more files.');
  if (['preparing_plan', 'certifying', 'awaiting_repair_review', 'certification_blocked', 'converting'].includes(activeDesignIntake?.status)) {
    return toast('Complete the active Test Design certification step before attaching more files.');
  }
  if (!activeSessionChatId && !activeDesignIntake?.id) return toast('Start or discuss a Test Design before attaching documents.');
  document.getElementById('session-chat-files')?.click();
}

function stageChatFiles(files) {
  const incoming = [...(files || [])];
  if (!incoming.length) return;
  const existing = new Set(pendingChatFiles.map(file => `${file.name}:${file.size}:${file.lastModified}`));
  for (const file of incoming) {
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (!existing.has(key) && pendingChatFiles.length < 10) {
      pendingChatFiles.push(file);
      existing.add(key);
    }
  }
  renderPendingChatFiles();
  document.getElementById('chat-input')?.focus();
}

function removePendingChatFile(index) {
  pendingChatFiles.splice(Number(index), 1);
  renderPendingChatFiles();
}

function renderPendingChatFiles() {
  const host = document.getElementById('chat-pending-files');
  if (!host) return;
  host.hidden = !pendingChatFiles.length;
  host.innerHTML = pendingChatFiles.map((file, index) => `<div class="pending-chat-file">
    <span>${esc(file.name.split('.').pop() || 'file')}</span>
    <div><strong>${esc(file.name)}</strong><small>${Math.max(1, Math.ceil(file.size / 1024))} KB · ready to send</small></div>
    <button data-action="removePendingChatFile" data-args="${encodeURIComponent(JSON.stringify([index]))}" aria-label="Remove attachment" title="Remove attachment">×</button>
  </div>`).join('');
}

function analyzeActiveFeatureSession() {
  try { uiTesting?.analyzeActiveSession?.(); }
  catch (error) { toast(error.message); }
}

uiTesting = initUiTesting({
  getApp: () => currentApp,
  sendCommand: (type, data) => ws.send(JSON.stringify({ type, data })),
  onPlan: showUiLibraryPlan,
  onRun: runUiExecutionPlan,
  onPreview: showLibraryPreview,
  onNavigate: switchWorkspaceTab,
  onSessionConversation: showFeatureSessionConversation,
  onDesignIntake: (intake, options = {}) => {
    if (options.workflowOnly) {
      if (activeDesignIntake?.id === intake?.id) activeDesignIntake = intake;
      if (activeDesignIntake?.id === intake?.id) renderDesignIntakeWorkflow(intake);
      return;
    }
    if (options.activityOnly) {
      if (activeDesignIntake?.id === intake?.id) {
        activeDesignIntake = intake;
        const activity = intake.transientActivity || intake.preflight?.activity || intake.certification?.activity;
        if (activity?.label) {
          const workflow = document.querySelector(`[data-design-intake-workflow="${CSS.escape(intake.id)}"]`);
          const label = workflow?.classList.contains('assistant-activity')
            ? workflow.querySelector('.assistant-activity-label') : null;
          if (label) label.textContent = activity.label;
          else showAssistantActivity(activity.label, { contextKey: `intake:${intake.id}` });
        }
      }
      return;
    }
    showDesignIntakeConversation(intake, {
      announce: !!options.creation,
      passive: !!options.passive,
    });
    if (options.creation) setAssistantOpen(true);
  },
  onProcessState: processState => {
    testDesignProcessState = processState;
    setAgentState(processState);
  },
  onExplain: openExplanation,
  onDiscuss: discussFeatureSession,
  onAssistantReady: (_kind, session) => {
    if (session?.id) showFeatureSessionConversation(session, { passive: true });
    if (!assistantOpen) setAssistantBadge('answer');
  },
  onStateChange: () => {
    renderWorkspaceNavigation();
    saveCurrentUiWorkspace();
  },
});

qualityWorkspace = initQualityWorkspace({
  getApp: () => currentApp,
  onError: error => toast(error.message || 'Quality evidence could not be loaded.'),
});

bindActions({
  addScenarioToPlan,
  askAegis,
  askExplanation,
  askInsight,
  askWorkspaceContext,
  answerTemporaryScenarioSave,
  clearAssistantContext,
  closeAssistant,
  closeApiConsole,
  closeDrawer,
  closePlanProposal,
  copyReport,
  discardDesignIntake,
  exportReport,
  explainCurrentPlan,
  explainLatestResult,
  explainScenarioResult,
  handleOverlayClick,
  handlePlanOverlayClick,
  markLayerSkipped,
  openDrawer,
  openQualityTarget,
  openStartTask,
  openReportFromApiConsole,
  pageDesignIntakeQuestion,
  selectDesignIntakeGapDraft,
  selectDesignIntakeCustomDraft,
  previewScenario,
  previewScenarioFromPlan,
  removeScenarioFromPlan,
  removePendingChatFile,
  retryDesignIntakePreflightCase,
  runModule,
  runPlan,
  runRegression,
  runAssistantAction,
  runScenario,
  selectApiStep,
  selectApp,
  selectAssistantConversation,
  sendChat,
  sendHealAnswer,
  submitDesignIntakeGapAnswers,
  setActiveRunner,
  startNewTestDesignFromChat,
  startNewGeneralConversation,
  switchTab,
  switchJourneyStage,
  switchExecutionTab,
  switchWorkspaceTab,
  triggerSessionAttachment,
  analyzeActiveFeatureSession,
  toggleAppOverlay,
  toggleAssistant,
  togglePlan,
  toggleSidebar,
  jumpAssistantToBottom,
  viewActiveRun,
});

renderSidebarState();

document.getElementById('session-chat-files')?.addEventListener('change', event => {
  const files = event.target.files;
  if (files?.length) stageChatFiles(files);
  event.target.value = '';
});

document.getElementById('assistant-conversation-select')?.addEventListener('change', event => {
  selectAssistantConversation(event.target.value);
});

document.getElementById('chat-msgs')?.addEventListener('input', event => {
  if (!event.target.closest('[data-intake-case-field], [data-intake-proposal-field]')) return;
  const workflow = event.target.closest('.design-intake-workflow');
  workflow?.classList.add('dirty');
  const approval = workflow?.querySelector('[data-ui-action="approve-design-intake"]');
  if (approval) {
    approval.disabled = true;
    approval.title = 'Save case changes before approval';
  }
});

document.getElementById('chat-msgs')?.addEventListener('change', event => {
  if (!event.target.matches('[data-intake-case-selected]')) return;
  const workflow = event.target.closest('.design-intake-workflow');
  const selectedInputs = [...(workflow?.querySelectorAll('[data-intake-case-selected]:checked') || [])];
  const selectedCount = selectedInputs.length;
  const passedIds = new Set((activeDesignIntake?.preflight?.caseResults || [])
    .filter(result => result.status === 'passed')
    .map(result => result.caseId));
  const selectedPassed = selectedInputs.every(input =>
    passedIds.has(input.closest('[data-design-intake-case]')?.dataset.designIntakeCase)
  );
  const approval = workflow?.querySelector('[data-ui-action="approve-design-intake"]');
  if (approval && !workflow.classList.contains('dirty')) {
    approval.disabled = selectedCount === 0 || !selectedPassed;
    approval.title = selectedPassed ? 'Run final application checks' : 'Save the selection and repeat the clean-start check';
    approval.textContent = `Approve & create (${selectedCount})`;
  }
});

document.getElementById('chat-msgs')?.addEventListener('scroll', event => {
  if (assistantProgrammaticScroll) return;
  const messages = event.currentTarget;
  const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  assistantUserScrolledUp = !nearBottom;
  setAssistantJumpVisible(!nearBottom);
}, { passive: true });

const assistantPanel = document.getElementById('assistant-panel');
assistantPanel?.addEventListener('dragover', event => {
  if ((!activeSessionChatId && !activeDesignIntake?.id) || !event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  assistantPanel.classList.add('file-drag-active');
});
assistantPanel?.addEventListener('dragleave', event => {
  if (!assistantPanel.contains(event.relatedTarget)) assistantPanel.classList.remove('file-drag-active');
});
assistantPanel?.addEventListener('drop', event => {
  if ((!activeSessionChatId && !activeDesignIntake?.id) || !event.dataTransfer?.files?.length) return;
  event.preventDefault();
  assistantPanel.classList.remove('file-drag-active');
  stageChatFiles(event.dataTransfer.files);
});
