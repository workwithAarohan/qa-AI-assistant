import { esc, toast } from '../dom.js';
import {
  canPatchTestDesignPreparation,
  failTestDesignActivity,
  mergeTestDesignActivityTimeline,
  renderTestDesignActivity,
  startTestDesignPreparation,
  startTestDesignCaseGeneration,
  testDesignActivityHasStarted,
  testDesignActivityMarkup,
  updateTestDesignActivityTimers,
} from './test-design-activity.js';
import {
  compactStageNavigationMarkup,
  deriveTestDesignProcessState,
  deriveTestDesignWorkspaceView,
  testDesignStateSummaryMarkup,
} from './test-design-workspace.js';
import { isUntouchedDesignIntake } from './assistant-conversations.js';

function formatDate(value) {
  if (!value) return 'Never';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

function humanStatus(value) {
  return String(value || '').replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}

function attr(value) {
  return esc(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function icon(name) {
  const paths = {
    message: '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 9h8M8 13h5"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    archive: '<path d="M3 6h18M5 6v14h14V6M9 10h6"/><path d="M4 3h16v3H4z"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 10v6M14 10v6"/>',
    preview: '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5"/>',
    play: '<path d="m8 5 11 7-11 7z"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}

function formatDuration(milliseconds) {
  if (!Number.isFinite(Number(milliseconds))) return 'Duration unavailable';
  const seconds = Math.max(0, Math.round(Number(milliseconds) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function runStatus(value) {
  return ['success', 'pass', 'passed'].includes(String(value || '').toLowerCase()) ? 'success' : 'failed';
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function executionPlanFromStored(plan) {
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
      reason: 'Execute the exact test cases selected by QA.',
      runner: 'ui',
      depends_on: null,
      scenarios: plan.items.map(item => ({
        id: item.scenarioId,
        name: item.title,
        module: item.featureId,
        description: item.objective,
        testCaseId: item.testCaseId,
        draftCaseId: item.draftCaseId || null,
        version: item.version,
        definitionHash: item.definitionHash,
        preparedSteps: item.steps,
        status: item.status,
        autoAdded: item.autoAdded,
        temporary: plan.source === 'feature_session' && !item.testCaseId,
        sessionDraft: plan.source === 'feature_session' && !item.testCaseId,
      })),
    }],
    recommended_order: ['UI'],
  };
}

export function initUiTesting({ getApp, sendCommand, onPlan, onRun, onPreview, onNavigate, onSessionConversation, onDesignIntake = () => {}, onExplain = () => {}, onDiscuss = () => {}, onAssistantReady = () => {}, onStateChange = () => {}, onProcessState = () => {} }) {
  let intakeCreationPromise = null;
  const state = {
    appId: null,
    library: { features: [], testCases: [] },
    sessions: [],
    sessionFilter: 'active',
    activeSession: null,
    designIntake: null,
    designIntakeMode: false,
    activeSessionStage: 'context',
    sessionPlan: null,
    sessionRun: null,
    runs: [],
    activeHistoryRun: null,
    selectedCases: new Set(),
    activePlan: null,
    orderUndo: null,
    draggedPlanItemId: null,
    editingPlan: false,
    previewedCaseId: null,
    assetView: 'grouped',
    workspace: 'test_assets',
    changedDraftCaseIds: new Set(),
    caseHighlightTimer: null,
    intakeApprovalPending: false,
    pendingIntakeDecision: null,
    activityFocusId: null,
    activityListNode: null,
    activityFocusRequest: 0,
    activityManualScrollAt: 0,
    activityTimer: null,
  };

  const base = () => `/api/apps/${encodeURIComponent(state.appId)}/ui-testing`;

  function isOlderEntityState(previous, next) {
    if (!previous || previous.id !== next?.id) return false;
    const before = Date.parse(previous.updatedAt || '');
    const after = Date.parse(next.updatedAt || '');
    return Number.isFinite(before) && Number.isFinite(after) && after < before;
  }

  function activeActivityTimeline() {
    return state.designIntakeMode
      ? state.designIntake?.activityTimeline || null
      : state.activeSession?.activityTimeline || null;
  }

  function syncActivityTimer() {
    const timer = activeActivityTimeline()?.processTimer;
    if (timer?.running && !state.activityTimer) {
      state.activityTimer = setInterval(() => updateTestDesignActivityTimers(), 1000);
    } else if (!timer?.running && state.activityTimer) {
      clearInterval(state.activityTimer);
      state.activityTimer = null;
    }
    updateTestDesignActivityTimers();
  }

  function activityTimelineHostMarkup() {
    const timeline = activeActivityTimeline();
    syncActivityTimer();
    const markup = testDesignActivityHasStarted(timeline) ? testDesignActivityMarkup(timeline) : '';
    return `<div class="test-design-activity-host" data-test-design-activity-host>${markup}</div>`;
  }

  function activeDesignWorkspaceView() {
    return deriveTestDesignWorkspaceView({
      intake: state.designIntakeMode ? state.designIntake : null,
      session: state.designIntakeMode ? null : state.activeSession,
      plan: state.sessionPlan,
      run: state.sessionRun,
      timeline: activeActivityTimeline(),
      stage: state.activeSessionStage,
    });
  }

  function stateSummaryHostMarkup() {
    return `<div class="test-design-state-host" data-test-design-state-host>${testDesignStateSummaryMarkup(activeDesignWorkspaceView(), esc)}</div>`;
  }

  function renderActivityTimeline() {
    const host = document.querySelector('[data-test-design-activity-host]');
    const previousActivityId = state.activityFocusId;
    const workspaceScroll = document.getElementById('workspace-scroll');
    const currentAnchor = workspaceScroll?.querySelector('[data-test-design-current-activity]');
    const anchorTop = currentAnchor?.getBoundingClientRect().top ?? null;
    const scrollTop = workspaceScroll?.scrollTop ?? 0;
    const timeline = activeActivityTimeline();
    renderTestDesignActivity(host, timeline);
    if (!testDesignActivityHasStarted(timeline)) {
      state.activityFocusId = null;
      state.activityListNode = null;
    }
    focusCurrentActivity();
    if (previousActivityId === state.activityFocusId && workspaceScroll && anchorTop !== null) {
      window.requestAnimationFrame(() => {
        const nextAnchor = workspaceScroll.querySelector('[data-test-design-current-activity]');
        if (nextAnchor?.isConnected && workspaceScroll.isConnected) {
          workspaceScroll.scrollTop = scrollTop + nextAnchor.getBoundingClientRect().top - anchorTop;
        }
      });
    }
    const stateHost = document.querySelector('[data-test-design-state-host]');
    if (stateHost) stateHost.innerHTML = testDesignStateSummaryMarkup(activeDesignWorkspaceView(), esc);
    notifyProcessState();
    syncActivityTimer();
  }

  function applyActivityTimelineUpdate(previousTimeline) {
    const timeline = activeActivityTimeline();
    if (canPatchTestDesignPreparation(previousTimeline, timeline)) {
      updateActivityProgress(timeline);
      updateStateSummaryProgress();
      notifyProcessState();
      syncActivityTimer();
    } else {
      renderActivityTimeline();
    }
  }

  function updateStateSummaryProgress() {
    const host = document.querySelector('[data-test-design-state-host]');
    if (!host) return;
    const markup = testDesignStateSummaryMarkup(activeDesignWorkspaceView(), esc);
    const template = document.createElement('template');
    template.innerHTML = markup;
    const current = host.firstElementChild;
    const next = template.content.firstElementChild;
    if (!current || !next || Boolean(current.querySelector('.test-design-scope-lifecycle'))
      !== Boolean(next.querySelector('.test-design-scope-lifecycle'))) {
      host.innerHTML = markup;
      return;
    }
    current.className = next.className;
    for (const selector of ['.test-design-state-copy > span', '.test-design-state-copy > h3', '.test-design-state-copy > p', '.test-design-state-metrics dd', '.test-design-scope-lifecycle strong']) {
      const existing = current.querySelectorAll(selector);
      const updated = next.querySelectorAll(selector);
      if (existing.length !== updated.length) {
        host.innerHTML = markup;
        return;
      }
      existing.forEach((element, index) => { element.textContent = updated[index].textContent; });
    }
  }

  function updateIntakePreparationCount(intake) {
    const host = document.querySelector(`[data-design-intake-workflow="${CSS.escape(intake.id)}"]`);
    if (!host) return;
    const progress = intake.preflight?.preparationProgress;
    const total = Number(progress?.totalCases || intake.preflight?.totalCases || 0);
    if (!total) return;
    const current = Math.min(Number(progress?.completedPreparations ?? progress?.completedCases ?? 0), total);
    const activity = host.matches('.assistant-activity') ? host : host.querySelector('.assistant-activity');
    if (!activity) return;
    const label = activity.querySelector('.assistant-activity-label');
    if (label && intake.preflight?.activity?.label) label.textContent = intake.preflight.activity.label;
    let count = activity.querySelector('small');
    if (!count) {
      count = document.createElement('small');
      activity.append(count);
    }
    count.textContent = `${current} of ${total}`;
  }

  function updateActivityProgress(timeline) {
    const activities = (timeline?.activities || []).filter(item => !item.parentActivityId);
    const completeCount = activities.filter(item => item.status === 'completed').length;
    const host = document.querySelector('[data-test-design-activity-host]');
    if (!host) return;
    const summaryCount = host.querySelector('.test-design-activity-summary-meta > small');
    if (summaryCount) summaryCount.textContent = `${completeCount} of ${activities.length} complete`;
    const activity = activities.find(item => item.type === 'case_preparation');
    if (!activity) return;
    const currentLabel = host.querySelector('[data-test-design-current-activity]');
    if (currentLabel) currentLabel.textContent = `In progress · ${activity.title}`;
    const commentary = host.querySelector('.test-design-commentary p');
    if (commentary) commentary.textContent = activity.commentary?.message || activity.summary;
    const row = host.querySelector(`[data-test-design-activity-id="${CSS.escape(activity.activityId)}"]`);
    if (!row) return;
    const copy = row.querySelector('.test-design-activity-body > p');
    if (copy) copy.textContent = activity.summary;
    const progress = activity.progress;
    const progressHost = row.querySelector('.test-design-activity-progress');
    if (progressHost && progress?.total) {
      const current = Math.min(progress.current || 0, progress.total);
      const fill = progressHost.querySelector('span');
      const label = progressHost.querySelector('small');
      if (fill) fill.style.width = `${Math.round((current / progress.total) * 100)}%`;
      if (label) label.textContent = `${current} / ${progress.total}`;
      progressHost.setAttribute('aria-label', `${current} of ${progress.total} complete`);
    }
  }

  function notifyProcessState() {
    onProcessState(deriveTestDesignProcessState({
      intake: state.designIntakeMode ? state.designIntake : null,
      session: state.designIntakeMode ? null : state.activeSession,
      run: state.sessionRun,
      timeline: activeActivityTimeline(),
    }));
  }

  function focusCurrentActivity() {
    const current = document.querySelector('[data-test-design-activity-host] [aria-current="step"]');
    const activityId = current?.dataset.testDesignActivityId || null;
    const target = document.querySelector('[data-test-design-current-activity]');
    if (!target) return;
    const scrollContainer = document.getElementById('workspace-scroll');
    const previousList = state.activityListNode;
    const list = current?.closest('.test-design-activity-list') || null;
    const listWasReplaced = !!list && list !== previousList;
    if (activityId === state.activityFocusId) {
      if (listWasReplaced) {
        list.scrollTop = previousList?.scrollTop || 0;
        state.activityListNode = list;
      }
      return;
    }
    const manuallyNavigated = Date.now() - state.activityManualScrollAt < 8000;
    state.activityFocusId = activityId;
    const focusRequest = ++state.activityFocusRequest;
    if (list && manuallyNavigated && listWasReplaced) list.scrollTop = previousList?.scrollTop || 0;
    state.activityListNode = list;
    if (manuallyNavigated) return;
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      if (focusRequest !== state.activityFocusRequest || !target.isConnected || !scrollContainer?.isConnected) return;
      if (list?.isConnected && current?.isConnected) {
        const listRect = list.getBoundingClientRect();
        const currentRect = current.getBoundingClientRect();
        list.scrollTo({
          top: Math.max(0, list.scrollTop + currentRect.top - listRect.top
            - (list.clientHeight - currentRect.height) / 2),
          behavior: 'auto',
        });
      }
      const scrollRect = scrollContainer.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const targetTop = scrollContainer.scrollTop + targetRect.top - scrollRect.top
        - (scrollContainer.clientHeight - targetRect.height) / 2;
      scrollContainer.scrollTo({ top: Math.max(0, targetTop), behavior: 'auto' });
    }));
  }

  async function refresh(appId = getApp()?.id, journeyState = {}) {
    if (!appId) return;
    const appChanged = state.appId !== appId;
    state.appId = appId;
    if (appChanged) {
      onProcessState('idle');
      state.selectedCases.clear();
      state.activePlan = null;
      state.editingPlan = false;
      state.previewedCaseId = null;
      state.activeSession = null;
      state.designIntake = null;
      state.activityFocusId = null;
      state.activityListNode = null;
      state.activityManualScrollAt = 0;
      state.designIntakeMode = false;
      state.pendingIntakeDecision = null;
      state.activeSessionStage = 'context';
      state.sessionPlan = null;
      state.sessionRun = null;
      state.activeHistoryRun = null;
      onSessionConversation(null);
      renderPlanBuilder();
      closePreview();
    }
    const [library, sessionData, runData] = await Promise.all([
      request(`${base()}/library`),
      request(`${base()}/sessions`),
      request(`${base()}/runs`),
    ]);
    state.library = library;
    state.sessions = sessionData.sessions || [];
    state.runs = runData.runs || [];
    if (!state.activeHistoryRun && state.runs.length) state.activeHistoryRun = state.runs[0];
    renderLibrary();
    renderSessions();
    renderRunHistory();
    const savedPlanId = journeyState.activePlanId || sessionStorage.getItem(`aegis.ui-plan.${state.appId}`);
    if (!state.activePlan && savedPlanId) {
      try {
        const savedPlan = await request(`${base()}/plans/${encodeURIComponent(savedPlanId)}`);
        setActivePlan(savedPlan, executionPlanFromStored(savedPlan), { navigate: false });
      } catch { sessionStorage.removeItem(`aegis.ui-plan.${state.appId}`); }
    }
    if (state.activePlan && journeyState.editingPlanId === state.activePlan.id) {
      state.editingPlan = true;
      state.selectedCases = new Set(state.activePlan.items
        .filter(item => item.testCaseId && !item.autoAdded)
        .map(item => item.testCaseId));
      renderLibrary();
    }
    if (journeyState.previewCaseId) {
      const previewCase = state.library.testCases.find(item => item.id === journeyState.previewCaseId);
      if (previewCase?.previewSteps?.length) {
        state.previewedCaseId = previewCase.id;
        onPreview(previewCase, previewCase.previewSteps);
      }
    }
    const savedSessionId = localStorage.getItem(`aegis.ui-session.${state.appId}`);
    if (savedSessionId && state.sessions.some(session => session.id === savedSessionId)) await openSession(savedSessionId);
    else if (!state.activeSession) {
      const latestActive = [...state.sessions]
        .filter(session => session.status === 'active')
        .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))[0];
      if (latestActive) await openSession(latestActive.id);
    }
  }

  function renderLibrary() {
    const cases = state.library.testCases || [];
    const features = state.library.features || [];
    const featureMap = new Map(features.map(feature => [feature.id, feature]));
    const search = document.getElementById('library-search')?.value?.trim()?.toLowerCase() || '';
    const type = document.getElementById('library-type-filter')?.value || 'all';
    const featureFilter = document.getElementById('library-feature-filter')?.value || 'all';
    const status = document.getElementById('library-status-filter')?.value || 'all';
    const readiness = document.getElementById('library-readiness-filter')?.value || 'all';
    const result = document.getElementById('library-result-filter')?.value || 'all';
    const filtered = cases.filter(testCase => {
      const feature = featureMap.get(testCase.featureId);
      const haystack = `${testCase.title} ${testCase.objective} ${feature?.name || ''}`.toLowerCase();
      const resultMatches = result === 'all'
        || (result === 'not_run' ? !testCase.lastResult : testCase.lastResult === result);
      return (!search || haystack.includes(search))
        && (type === 'all' || (testCase.type || 'ui') === type)
        && (featureFilter === 'all' || testCase.featureId === featureFilter)
        && (status === 'all' || testCase.status === status)
        && (readiness === 'all' || testCase.stepReadiness === readiness)
        && resultMatches;
    });

    const featureSelect = document.getElementById('library-feature-filter');
    if (featureSelect) {
      const selectedFeature = featureSelect.value;
      featureSelect.innerHTML = '<option value="all">All features</option>' + features.map(feature => `<option value="${attr(feature.id)}">${esc(feature.name)}</option>`).join('');
      featureSelect.value = features.some(feature => feature.id === selectedFeature) ? selectedFeature : 'all';
    }

    document.getElementById('library-total').textContent = cases.length;
    document.getElementById('library-verified').textContent = cases.filter(testCase => testCase.status === 'verified').length;
    document.getElementById('library-ready').textContent = cases.filter(testCase => testCase.stepReadiness === 'ready').length;
    document.getElementById('library-features').textContent = features.length;

    const grouped = new Map();
    for (const testCase of filtered) {
      const groupId = state.assetView === 'flat' ? '__all__' : testCase.featureId;
      if (!grouped.has(groupId)) grouped.set(groupId, []);
      grouped.get(groupId).push(testCase);
    }
    const host = document.getElementById('ui-library-groups');
    if (!grouped.size) {
      host.innerHTML = '<div class="quiet-empty"><strong>No matching test assets</strong><span>Change the filters or create a Test Design for new coverage.</span></div>';
    } else {
      host.innerHTML = [...grouped.entries()].map(([featureId, testCases]) => {
        const feature = featureId === '__all__'
          ? { name: 'All Tests', description: 'A flat view across every configured application feature.' }
          : featureMap.get(featureId) || { name: humanStatus(featureId), description: '' };
        return `<section class="library-feature">
          <div class="library-feature-head">
            <div><h2>${esc(feature.name)}</h2><p>${esc(feature.description || `${testCases.length} reusable UI cases`)}</p></div>
            <span>${testCases.length} case${testCases.length === 1 ? '' : 's'}</span>
          </div>
          <div class="test-case-table">
            <div class="test-case-row table-head"><span></span><span>Test case</span><span>Lifecycle</span><span>Steps</span><span>Last result</span><span>Actions</span></div>
            ${testCases.map(testCase => `<div class="test-case-row" data-test-case-id="${esc(testCase.id)}">
              <label class="case-check"><input type="checkbox" data-ui-select-case="${esc(testCase.id)}" ${state.selectedCases.has(testCase.id) ? 'checked' : ''}><span></span></label>
              <div class="case-main"><strong>${esc(testCase.title)} <span class="asset-type">${esc(String(testCase.type || 'ui').toUpperCase())}</span></strong><p>${esc(testCase.objective)}</p>${testCase.autoAdded ? '<small>Dependency added</small>' : ''}</div>
              <span class="state-pill ${esc(testCase.status)}">${esc(humanStatus(testCase.status))}</span>
              <span class="readiness ${esc(testCase.stepReadiness)}">${testCase.stepReadiness === 'ready' ? 'Ready' : 'Needs preparation'}</span>
              <div class="last-result"><strong class="${esc(testCase.lastResult || '')}">${esc(humanStatus(testCase.lastResult || 'Not run'))}</strong><small>${esc(formatDate(testCase.lastRunAt))}</small></div>
              <div class="case-actions">
                ${testCase.status === 'review_required' ? `<button class="icon-command review" data-ui-action="approve-heal" data-id="${esc(testCase.id)}" aria-label="Review healed steps for ${attr(testCase.title)}" title="Review healed steps">${icon('check')}</button>` : ''}
                <button class="icon-command" data-ui-action="preview-case" data-id="${esc(testCase.id)}" aria-label="Preview steps for ${attr(testCase.title)}" title="Preview steps" ${testCase.previewSteps?.length ? '' : 'disabled'}>${icon('preview')}</button>
                <button class="icon-command primary" data-ui-action="run-case" data-id="${esc(testCase.id)}" aria-label="${testCase.stepReadiness === 'ready' ? 'Quick run' : 'Run'} ${attr(testCase.title)}" title="${testCase.stepReadiness === 'ready' ? 'Quick run' : 'Run test'}">${icon('play')}</button>
              </div>
            </div>`).join('')}
          </div>
        </section>`;
      }).join('');
    }
    renderSelectionBar();
    const viewToggle = document.getElementById('library-view-toggle');
    if (viewToggle) viewToggle.textContent = state.assetView === 'grouped' ? 'Flat view' : 'Group by feature';
    const suiteCount = document.getElementById('library-suite-count');
    if (suiteCount) suiteCount.textContent = `${cases.length} test${cases.length === 1 ? '' : 's'}`;
  }

  function renderSelectionBar() {
    const bar = document.getElementById('library-selection-bar');
    const count = state.selectedCases.size;
    document.getElementById('library-selected-count').textContent = count;
    document.getElementById('library-selection-note').textContent = state.editingPlan
      ? (count ? 'Update the current plan scope. A new immutable plan version will be created.' : 'Select at least one test case to update the plan.')
      : (count ? 'The plan will contain only this selection and declared dependencies.' : 'Choose cases from any feature.');
    bar.classList.toggle('visible', count > 0 || state.editingPlan);
    bar.querySelector('[data-ui-action="create-library-plan"]').disabled = count === 0;
    bar.querySelector('[data-ui-action="create-library-plan"]').textContent = state.editingPlan ? 'Update plan' : 'Review & run';
    document.getElementById('library-run-all').disabled = !(state.library.testCases || []).length;
  }

  async function createLibraryPlan(testCaseIds = [...state.selectedCases], { runWhenReady = false } = {}) {
    state.selectedCases = new Set(testCaseIds);
    const plan = await request(`${base()}/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ testCaseIds, source: 'library_selection' }),
    });
    state.editingPlan = false;
    const executionPlan = executionPlanFromStored(plan);
    setActivePlan(plan, executionPlan, { navigate: !(runWhenReady && plan.preparationStatus === 'ready') });
    if (runWhenReady) clearPreviewAction();
    if (runWhenReady && plan.preparationStatus === 'ready') {
      onRun(executionPlan);
    } else if (runWhenReady) {
      sendCommand('prepare_ui_plan', { planId: plan.id });
      toast('Preparing missing browser steps. Review the exact steps before running.');
    }
    return plan;
  }

  function setActivePlan(plan, executionPlan = executionPlanFromStored(plan), { navigate = true } = {}) {
    state.activePlan = plan;
    if (plan?.id) sessionStorage.setItem(`aegis.ui-plan.${state.appId}`, plan.id);
    renderPlanBuilder();
    onPlan(plan, executionPlan);
    if (navigate) onNavigate('plan');
  }

  function clearPreviewAction() {
    state.previewedCaseId = null;
    closePreview();
    onStateChange();
  }

  function closePreview() {
    document.getElementById('test-preview-drawer')?.classList.remove('open');
    document.getElementById('test-preview-backdrop')?.classList.remove('open');
    document.getElementById('test-preview-drawer')?.setAttribute('aria-hidden', 'true');
  }

  function renderPlanBuilder() {
    const host = document.getElementById('ui-plan-builder');
    const plan = state.activePlan;
    const primary = document.getElementById('ui-plan-primary');
    const modify = document.getElementById('ui-plan-modify');
    if (!plan) {
      host.innerHTML = '';
      primary.style.display = 'none';
      modify.hidden = true;
      document.getElementById('planning-workspace').classList.remove('ui-plan-active');
      return;
    }
    const completed = plan.status === 'completed';
    const autoRun = state.activeSession?.planId === plan.id ? state.activeSession.initialAutoRun : null;
    const autoRunActive = ['claimed', 'launching', 'running'].includes(String(autoRun?.status || '').toLowerCase());
    const editableLibraryPlan = !completed && plan.source === 'library_selection';
    const explicitItemCount = plan.items.filter(item => item.testCaseId && !item.autoAdded).length;
    document.getElementById('planning-workspace').classList.add('ui-plan-active');
    host.innerHTML = `<div class="ui-plan-notice ${plan.containsDrafts ? 'warn' : ''}">
      <strong>${plan.containsDrafts ? 'Plan contains unverified cases' : 'Verified plan scope'}</strong>
      <span>${plan.containsDrafts ? 'Draft cases can run, but their results should be reviewed before relying on them as regression coverage.' : 'Every selected test-case version is verified.'}</span>
    </div>
    ${state.orderUndo?.planId === plan.id ? '<div class="plan-order-undo"><span>Plan order updated.</span><button class="text-command" data-ui-action="undo-plan-order">Undo</button></div>' : ''}
    <div class="ui-plan-list">
      ${plan.items.map((item, index) => {
        const itemId = item.testCaseId || item.draftCaseId;
        return `<div class="ui-plan-row" data-plan-item-id="${esc(itemId)}">
        <div class="plan-order-control"><span class="plan-order">${index + 1}</span>${completed ? '' : `<button class="plan-drag-handle" draggable="true" data-plan-drag-id="${esc(itemId)}" title="Drag to reorder. Use arrow keys for keyboard reordering." aria-label="Reorder ${esc(item.title)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/></svg>
        </button>`}</div>
        <div><strong>${esc(item.title)}</strong><p>${esc(humanStatus(item.featureId))}${item.autoAdded ? ' · dependency added' : ''}</p></div>
        <span class="state-pill ${esc(item.status)}">${esc(humanStatus(item.status))}</span>
        <span class="readiness ${item.steps?.length ? 'ready' : 'needs_preparation'}">${item.steps?.length ? `${item.steps.length} steps` : 'Needs preparation'}</span>
        <div class="order-actions">
          ${item.autoAdded ? `<button class="text-command" data-ui-action="explain-plan-item" data-id="${esc(item.testCaseId || item.draftCaseId || item.scenarioId)}">Why included?</button>` : ''}
          ${item.steps?.length ? `<button class="icon-command" data-ui-action="preview-plan-case" data-id="${esc(item.testCaseId || item.draftCaseId)}" aria-label="Preview steps for ${attr(item.title)}" title="Preview steps">${icon('preview')}</button>` : ''}
          ${editableLibraryPlan && !item.autoAdded ? `<button class="text-command danger" data-ui-action="remove-plan-item" data-id="${esc(item.testCaseId)}" ${explicitItemCount <= 1 ? 'disabled title="A plan requires at least one selected case"' : ''}>Remove</button>` : ''}
        </div>
      </div>`; }).join('')}
    </div>`;
    primary.style.display = '';
    primary.disabled = plan.preparationStatus === 'preparing' || autoRunActive;
    primary.textContent = autoRunActive
      ? 'Running automatically...'
      : completed ? 'Run again' : plan.preparationStatus === 'ready' ? 'Run plan' : plan.preparationStatus === 'preparing' ? 'Preparing...' : 'Prepare plan';
    modify.hidden = !editableLibraryPlan;
  }

  function modifyPlanSelection() {
    state.selectedCases = new Set(state.activePlan.items.filter(item => item.testCaseId && !item.autoAdded).map(item => item.testCaseId));
    state.editingPlan = true;
    renderLibrary();
    onNavigate('library');
  }

  async function removePlanItem(testCaseId) {
    const selectedIds = state.activePlan.items
      .filter(item => item.testCaseId && !item.autoAdded && item.testCaseId !== testCaseId)
      .map(item => item.testCaseId);
    if (!selectedIds.length) return;
    state.selectedCases = new Set(selectedIds);
    await createLibraryPlan(selectedIds);
  }

  function planOrderIds() {
    return (state.activePlan?.items || []).map(item => item.testCaseId || item.draftCaseId);
  }

  function validatePlanOrder(ids) {
    const positions = new Map(ids.map((id, index) => [id, index]));
    const cases = new Map((state.library.testCases || []).map(testCase => [testCase.id, testCase]));
    for (const id of ids) {
      for (const dependencyId of cases.get(id)?.dependencies || []) {
        if (positions.has(dependencyId) && positions.get(dependencyId) > positions.get(id)) {
          return `${cases.get(dependencyId)?.title || dependencyId} must run before ${cases.get(id)?.title || id}.`;
        }
      }
    }
    return null;
  }

  async function persistPlanOrder(ids, { offerUndo = true } = {}) {
    const plan = state.activePlan;
    if (!plan || plan.status === 'completed') return;
    const previousIds = planOrderIds();
    if (ids.join('|') === previousIds.join('|')) return;
    const validationError = validatePlanOrder(ids);
    if (validationError) {
      toast(validationError);
      renderPlanBuilder();
      return;
    }
    try {
      const reordered = await request(`${base()}/plans/${encodeURIComponent(plan.id)}/order`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ testCaseIds: ids }),
      });
      state.activePlan = reordered;
      state.orderUndo = offerUndo ? { planId: plan.id, ids: previousIds, token: Date.now() } : null;
      renderPlanBuilder();
      onPlan(reordered, executionPlanFromStored(reordered), { navigate: false });
      if (state.orderUndo) {
        const token = state.orderUndo.token;
        setTimeout(() => {
          if (state.orderUndo?.token !== token) return;
          state.orderUndo = null;
          renderPlanBuilder();
        }, 6000);
      }
    } catch (error) {
      toast(error.message);
      renderPlanBuilder();
    }
  }

  async function movePlanItem(id, direction) {
    const ids = planOrderIds();
    const index = ids.indexOf(id);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    await persistPlanOrder(ids);
  }

  async function dropPlanItem(draggedId, targetRow, after) {
    if (!draggedId || !targetRow) return;
    const targetId = targetRow.dataset.planItemId;
    if (!targetId || draggedId === targetId) return;
    const ids = planOrderIds().filter(id => id !== draggedId);
    let targetIndex = ids.indexOf(targetId);
    if (targetIndex < 0) return;
    if (after) targetIndex += 1;
    ids.splice(targetIndex, 0, draggedId);
    await persistPlanOrder(ids);
  }

  function clearPlanDragState() {
    document.querySelectorAll('.ui-plan-row.dragging,.ui-plan-row.pointer-dragging,.ui-plan-row.drag-before,.ui-plan-row.drag-after').forEach(row => row.classList.remove('dragging', 'pointer-dragging', 'drag-before', 'drag-after'));
    state.draggedPlanItemId = null;
  }

  function renderSessions() {
    document.querySelectorAll('#session-filters button').forEach(button => button.classList.toggle('active', button.dataset.status === state.sessionFilter));
    const sessions = state.sessions.filter(session => session.status === state.sessionFilter);
    const host = document.getElementById('session-list');
    host.innerHTML = sessions.length ? sessions.map(session => `<button class="session-list-item ${state.activeSession?.id === session.id ? 'active' : ''}" data-ui-action="open-session" data-id="${esc(session.id)}">
      <strong>${esc(session.title)}</strong><span>${esc(designProgress(session))}</span><small>${esc(formatDate(session.updatedAt))}</small>
    </button>`).join('') : '<div class="session-list-empty">No sessions in this state.</div>';
  }

  function designProgress(session) {
    const latestRun = state.sessionRun && state.activeSession?.id === session.id ? state.sessionRun : null;
    if (latestRun && ['failed', 'error'].includes(String(latestRun.status).toLowerCase())) return 'Run failed';
    if (latestRun && ['success', 'pass', 'passed'].includes(String(latestRun.status).toLowerCase())) return 'Run complete';
    if (session.planId) return 'Plan ready';
    if (session.draftCases?.length) return `${session.draftCases.length} cases proposed`;
    if (session.analysisStatus === 'needs_clarification') return 'Needs clarification';
    return 'Needs context';
  }

  async function loadRunHistory() {
    if (!state.appId) return;
    const query = document.getElementById('run-history-search')?.value?.trim() || '';
    const status = document.getElementById('run-history-status')?.value || 'all';
    const data = await request(`${base()}/runs?query=${encodeURIComponent(query)}&status=${encodeURIComponent(status)}&limit=200`);
    state.runs = data.runs || [];
    if (state.activeHistoryRun && !state.runs.some(run => run.id === state.activeHistoryRun.id)) state.activeHistoryRun = null;
    if (!state.activeHistoryRun && state.runs.length) {
      state.activeHistoryRun = await request(`${base()}/runs/${encodeURIComponent(state.runs[0].id)}`).catch(() => state.runs[0]);
    }
    renderRunHistory();
  }

  function renderRunHistory() {
    const host = document.getElementById('run-history-list');
    if (!host) return;
    const rows = state.runs.map(run => {
      const summary = run.summary || {};
      const status = runStatus(run.status);
      return { run, html: `<button class="history-row ${state.activeHistoryRun?.id === run.id ? 'active' : ''}" data-ui-action="open-history-run" data-id="${esc(run.id)}">
        <span class="history-status ${status}"></span>
        <span class="history-main"><strong>${esc(run.planName || `Execution ${String(run.planId || run.id).slice(0, 8)}`)}</strong><small>${esc((run.results || []).map(result => result.scenarioName || result.scenarioId).filter(Boolean).slice(0, 3).join(', ') || `${summary.total || 0} test cases`)}</small></span>
        <span class="history-outcome ${status}">${status === 'success' ? 'Passed' : 'Failed'}</span>
        <span class="history-counts">${Math.max(0, (summary.passed || 0) - (summary.healed || 0))} clean · ${summary.failed || 0} failed${summary.healed ? ` · ${summary.healed} healed` : ''}</span>
        <span class="history-time">${esc(formatDuration(run.durationMs))}<small>${esc(formatDate(run.completedAt || run.createdAt))}</small></span>
      </button>` };
    });
    const groups = [['Today', []], ['Yesterday', []], ['Earlier', []]];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (const row of rows) {
      const at = new Date(row.run.completedAt || row.run.createdAt || 0);
      const age = Math.floor((today.getTime() - new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()) / 86400000);
      groups[age <= 0 ? 0 : age === 1 ? 1 : 2][1].push(row.html);
    }
    host.innerHTML = rows.length
      ? groups.filter(([, items]) => items.length).map(([label, items]) => `<div class="history-group"><div class="history-group-label">${label}</div>${items.join('')}</div>`).join('')
      : '<div class="quiet-empty"><strong>No matching runs</strong><span>Completed test executions will appear here.</span></div>';
    renderRunHistoryDetail();
  }

  function renderRunHistoryDetail() {
    const host = document.getElementById('run-history-detail');
    if (!host) return;
    const run = state.activeHistoryRun;
    if (!run) {
      host.className = 'history-detail-empty';
      host.innerHTML = '<div><strong>Select a run</strong><p>Inspect its plan snapshot, scenario outcomes, errors, and healing changes.</p></div>';
      return;
    }
    const summary = run.summary || {};
    const status = runStatus(run.status);
    host.className = 'history-detail';
    host.innerHTML = `<div class="history-detail-head">
      <div><span class="state-pill ${status === 'success' ? 'verified' : 'review_required'}">${status === 'success' ? 'Passed' : 'Failed'}</span><h2>${esc(run.planName || 'UI test plan')}</h2><p>${esc(formatDate(run.completedAt || run.createdAt))} · ${esc(formatDuration(run.durationMs))}</p></div>
      <div class="history-detail-actions"><button class="btn ghost" data-ui-action="explain-history-run" data-id="${esc(run.id)}">Explain result</button>${run.planId ? `<button class="btn ghost" data-ui-action="open-history-plan" data-id="${esc(run.id)}">View plan</button><button class="btn primary" data-ui-action="run-history-again" data-id="${esc(run.planId)}">Run again</button>` : ''}</div>
    </div>
    <div class="history-summary-strip"><span><strong>${summary.total || run.results?.length || 0}</strong>Total</span><span class="passed"><strong>${summary.passed || 0}</strong>Passed</span><span class="failed"><strong>${summary.failed || 0}</strong>Failed</span><span class="healed"><strong>${summary.healed || 0}</strong>Healed</span></div>
    <div class="history-results">${(run.results || []).length ? run.results.map(result => {
      const resultStatus = runStatus(result.status);
      return `<article class="history-result">
        <span class="history-status ${resultStatus}"></span>
        <div><strong>${esc(result.scenarioName || humanStatus(result.scenarioId || 'Scenario'))}</strong><p>${esc(result.featureName || result.featureId || result.layer || 'UI')}</p>${result.error ? `<div class="history-error">${esc(result.error)}</div>` : ''}${result.healCount ? `<div class="history-heal">Auto-healed ${result.healCount} time${result.healCount === 1 ? '' : 's'}${result.healing?.classification?.reason ? ` · ${esc(result.healing.classification.reason)}` : ''}</div>` : ''}</div>
        <div class="history-result-actions"><span class="history-outcome ${resultStatus}">${resultStatus === 'success' ? (result.healCount ? 'Review heal' : 'Passed') : 'Failed'}</span><button class="text-command" data-ui-action="explain-history-scenario" data-id="${esc(run.id)}" data-scenario-id="${esc(result.scenarioId || result.testCaseId)}" data-kind="${result.healCount ? 'heal' : 'scenario_result'}">${result.healCount ? 'Explain heal' : resultStatus === 'success' ? 'Explain result' : 'Explain failure'}</button></div>
      </article>`;
    }).join('') : '<div class="inline-empty">Detailed scenario results were not stored for this older run.</div>'}</div>`;
  }

  async function openHistoryRun(runId) {
    state.activeHistoryRun = await request(`${base()}/runs/${encodeURIComponent(runId)}`);
    renderRunHistory();
  }

  async function openHistoryPlan(runId) {
    const run = state.activeHistoryRun?.id === runId ? state.activeHistoryRun : await request(`${base()}/runs/${encodeURIComponent(runId)}`);
    let plan = run.planSnapshot;
    if (!plan && run.planId) plan = await request(`${base()}/plans/${encodeURIComponent(run.planId)}`);
    if (!plan) throw new Error('The immutable plan snapshot is unavailable for this older run.');
    plan = { ...plan, status: 'completed', preparationStatus: 'ready' };
    setActivePlan(plan);
  }

  async function openPlanById(planId) {
    if (!planId) throw new Error('Plan details are unavailable for this run.');
    const plan = await request(`${base()}/plans/${encodeURIComponent(planId)}`);
    setActivePlan(plan, executionPlanFromStored(plan));
  }

  async function modifyPlanById(planId) {
    if (!state.activePlan || state.activePlan.id !== planId) {
      const plan = await request(`${base()}/plans/${encodeURIComponent(planId)}`);
      setActivePlan(plan, executionPlanFromStored(plan), { navigate: false });
    }
    if (state.activePlan.status === 'completed') throw new Error('Completed plans are read-only. Create a new plan version to change the selection.');
    modifyPlanSelection();
  }

  async function runPlanById(planId) {
    const plan = await request(`${base()}/plans/${encodeURIComponent(planId)}`);
    const executionPlan = executionPlanFromStored(plan);
    setActivePlan(plan, executionPlan, { navigate: false });
    if (plan.preparationStatus !== 'ready') {
      onNavigate('plan');
      toast('Review and prepare this plan before running it again.');
      return;
    }
    onRun(executionPlan);
  }

  function handleRunState(run) {
    if (!run) return;
    if (state.sessionPlan?.id && run.planId === state.sessionPlan.id) {
      state.sessionRun = run;
      setSessionStage('run');
      if (run.status !== 'running' && run.id) {
        request(`${base()}/runs/${encodeURIComponent(run.id)}`)
          .then(storedRun => { state.sessionRun = storedRun; renderSessionDetail(); })
          .catch(() => renderSessionDetail());
      }
    }
    if (run.status !== 'running') loadRunHistory().catch(error => toast(error.message));
  }

  const SESSION_STAGES = ['context', 'cases', 'plan', 'run', 'promote'];

  function sessionStageStorageKey(sessionId = state.activeSession?.id) {
    return `aegis.ui-session-stage.${state.appId}.${sessionId}`;
  }

  function inferredSessionStage(session = state.activeSession) {
    if (!session) return 'context';
    if (state.sessionRun && state.sessionPlan && state.sessionRun.planId === state.sessionPlan.id) return 'run';
    if (session.planId) return 'plan';
    if (session.draftCases?.length) return 'cases';
    return 'context';
  }

  function sessionStageEnabled(stage, session = state.activeSession) {
    if (!session || stage === 'context') return stage === 'context';
    if (stage === 'cases') return !!session.draftCases?.length;
    if (stage === 'plan') return !!session.planId && !!state.sessionPlan;
    if (stage === 'run') return !!state.sessionRun && state.sessionRun.planId === state.sessionPlan?.id;
    if (stage === 'promote') return sessionStageEnabled('run', session) && !['running', 'starting'].includes(state.sessionRun?.status);
    return false;
  }

  function setSessionStage(stage, { persist = true } = {}) {
    if (!SESSION_STAGES.includes(stage) || !state.activeSession) return;
    if (!sessionStageEnabled(stage)) return;
    state.activeSessionStage = stage;
    if (persist) localStorage.setItem(sessionStageStorageKey(), stage);
    renderSessionDetail();
    onStateChange();
  }

  async function loadSessionPlanAndRun(session) {
    state.sessionPlan = session.planId ? await request(`${base()}/plans/${encodeURIComponent(session.planId)}`).catch(() => null) : null;
    state.sessionRun = null;
    const runIds = [...new Set([...(session.runIds || []), session.initialAutoRun?.runId].filter(Boolean))].reverse();
    for (const runId of runIds) {
      const run = await request(`${base()}/runs/${encodeURIComponent(runId)}`).catch(() => null);
      if (run?.planId === state.sessionPlan?.id) {
        state.sessionRun = run;
        break;
      }
    }
  }

  async function openSession(id) {
    const session = await request(`${base()}/sessions/${encodeURIComponent(id)}`);
    state.designIntakeMode = false;
    state.designIntake = null;
    state.activeSession = session;
    await loadSessionPlanAndRun(session);
    const savedStage = localStorage.getItem(sessionStageStorageKey(session.id));
    const automaticRunExists = !!(session.planId && session.initialAutoRun?.runId
      && (!session.initialAutoRun.planId || session.initialAutoRun.planId === session.planId))
      || state.sessionRun?.executionMode === 'automatic_after_approval';
    state.activeSessionStage = automaticRunExists && sessionStageEnabled('run', session)
      ? 'run'
      : sessionStageEnabled(savedStage, session) ? savedStage : inferredSessionStage(session);
    localStorage.setItem(`aegis.ui-session.${state.appId}`, session.id);
    renderSessions();
    renderSessionDetail();
    onSessionConversation(session);
    return session;
  }

  function draftCaseMarkup(testCase) {
    return `<article class="draft-case ${state.changedDraftCaseIds.has(testCase.id) ? 'case-changed' : ''}" data-draft-id="${esc(testCase.id)}">
      <details>
        <summary><label class="case-check"><input type="checkbox" data-draft-select="${esc(testCase.id)}" ${testCase.selected !== false ? 'checked' : ''}><span></span></label><span><strong>${esc(testCase.title)}</strong><small>${esc(testCase.objective || 'No description')}</small></span><b class="priority ${esc(testCase.priority)}">${esc(humanStatus(testCase.priority))}</b><em>Edit</em></summary>
        <div class="draft-case-editor">
          <label>Title<input class="draft-title" data-draft-field="title" value="${esc(testCase.title)}"></label>
          <label>Priority<select data-draft-field="priority">${['low','medium','high','critical'].map(value => `<option value="${value}" ${testCase.priority === value ? 'selected' : ''}>${humanStatus(value)}</option>`).join('')}</select></label>
          <label class="wide">Description<textarea data-draft-field="objective" rows="2">${esc(testCase.objective)}</textarea></label>
          <label class="wide">Expected results<textarea data-draft-field="expectedResults" rows="2">${esc((testCase.expectedResults || []).join('\n'))}</textarea></label>
        </div>
      </details>
    </article>`;
  }

  function testDesignReviewMarkup(review) {
    if (!review || !review.scopeHash) return '';
    if (review.status !== 'completed') {
      const message = review.status === 'stale'
        ? 'This advisory review is stale because the proposed coverage changed.'
        : 'The local advisory review is unavailable. This does not affect the Test Design workflow.';
      return `<section class="design-review unavailable" aria-label="Test Design advisory review"><header><div><span>Design Review</span><h4>Advisory review unavailable</h4></div><small>${esc(humanStatus(review.status || 'unavailable'))}</small></header><p>${esc(message)}</p></section>`;
    }
    const findings = Array.isArray(review.findings) ? review.findings : [];
    const groups = [
      ['What is strong', findings.filter(item => item.type === 'strength')],
      ['Needs attention', findings.filter(item => ['gap', 'weak_coverage', 'risk', 'review_priority'].includes(item.type))],
      ['Possible overlap', findings.filter(item => item.type === 'redundancy')],
      ['Ambiguity or conflict', findings.filter(item => ['ambiguity', 'conflict'].includes(item.type))],
    ].filter(([, items]) => items.length);
    return `<section class="design-review" aria-label="Test Design advisory review">
      <header><div><span>Design Review</span><h4>Advisory QA review</h4></div><small>Ollama</small></header>
      ${review.summary ? `<p>${esc(review.summary)}</p>` : ''}
      <div class="design-review-sections">${groups.map(([label, items]) => `<section><h5>${esc(label)} <span>${items.length}</span></h5>${items.map(item => `<article class="design-review-finding ${esc(item.priority)}"><div><strong>${esc(item.title)}</strong><span>${esc(humanStatus(item.priority))}</span></div><p>${esc(item.explanation)}</p>${item.rationale ? `<details><summary>Why this was surfaced</summary><p>${esc(item.rationale)}</p></details>` : ''}</article>`).join('')}</section>`).join('')}</div>
    </section>`;
  }

  function artifactListMarkup(artifacts) {
    return artifacts.length ? artifacts.map(artifact => `<div class="artifact-row" data-artifact-id="${esc(artifact.id)}"><span class="artifact-type">${esc(artifact.extension.slice(1).toUpperCase())}</span><strong>${esc(artifact.name)}</strong><span>${Math.ceil(artifact.size / 1024)} KB</span><span class="extraction ${esc(artifact.extractionStatus)}">${esc(humanStatus(artifact.extractionStatus))}</span><button class="icon-command danger artifact-remove" type="button" data-ui-action="delete-session-artifact" data-id="${esc(artifact.id)}" aria-label="Delete ${attr(artifact.name)}" title="Delete file">${icon('trash')}</button></div>`).join('') : '<div class="inline-empty">Drop requirements here, attach them in chat, or upload files.</div>';
  }

  function sourceFactsMarkup(summary) {
    const facts = [];
    if (summary.headings?.length) facts.push(`<div><span>Sections</span><p>${summary.headings.map(esc).join(' · ')}</p></div>`);
    if (summary.acceptanceCriteria?.length) facts.push(`<div><span>Acceptance criteria</span><ul>${summary.acceptanceCriteria.map(item => `<li>${esc(item)}</li>`).join('')}</ul></div>`);
    if (summary.requirementStatements?.length) facts.push(`<div><span>Requirement statements</span><ul>${summary.requirementStatements.map(item => `<li>${esc(item)}</li>`).join('')}</ul></div>`);
    if (summary.columns?.length) facts.push(`<div><span>Columns</span><p>${summary.columns.map(esc).join(', ')}</p></div>`);
    if (Number.isFinite(summary.rowCount)) facts.push(`<div><span>Rows</span><p>${summary.rowCount}</p></div>`);
    if (summary.sampleValues && Object.keys(summary.sampleValues).length) {
      facts.push(`<div><span>Sample values</span><dl>${Object.entries(summary.sampleValues).map(([key, values]) => `<dt>${esc(key)}</dt><dd>${values.length ? values.map(esc).join(', ') : 'No non-empty samples'}</dd>`).join('')}</dl></div>`);
    }
    if (summary.fields?.length) facts.push(`<div><span>Fields</span><p>${summary.fields.map(esc).join(', ')}</p></div>`);
    if (summary.excerpt) facts.push(`<div><span>Extracted context</span><p>${esc(summary.excerpt)}</p></div>`);
    if (summary.warnings?.length) facts.push(`<div class="analysis-warning"><span>Extraction notes</span><p>${summary.warnings.map(esc).join(' ')}</p></div>`);
    return facts.join('') || '<p>No structured facts were available.</p>';
  }

  function analysisMarkup(session) {
    const analysis = session.analysis;
    if (!analysis || analysis.status === 'not_started') return '';
    const busy = ['analyzing', 'generating_cases'].includes(analysis.status);
    const sources = analysis.sourceSummaries || [];
    const gaps = analysis.gaps || [];
    const counts = analysis.riskCounts || {};
    const proposals = analysis.proposedCases || [];
    const proposalGroups = ['critical','high','medium','low']
      .map(priority => [priority, proposals.filter(testCase => testCase.priority === priority)])
      .filter(([, cases]) => cases.length);
    return `<section class="session-analysis" data-analysis-status="${esc(analysis.status)}">
      <div class="session-section-head"><div><h3>Analysis findings</h3><p>Review what AEGIS understood before using its proposed coverage.</p></div><span class="analysis-state ${esc(analysis.status)}">${esc(humanStatus(analysis.status))}</span></div>
      ${sources.length ? `<div class="analysis-sources">
        <div class="analysis-order-label"><i>1</i><span>What AEGIS read</span></div>
        ${sources.map(summary => `<article class="analysis-source"><header><span class="artifact-type">${esc(String(summary.kind || 'text').toUpperCase())}</span><strong>${esc(summary.name)}</strong></header>${sourceFactsMarkup(summary)}</article>`).join('')}
      </div>` : ''}
      <div class="analysis-gaps">
        <div class="analysis-order-label"><i>2</i><span>Requirement gaps</span></div>
        ${gaps.length ? gaps.map(gap => `<article class="analysis-gap ${gap.blocking ? 'blocking' : 'advisory'}">
          <div><span class="gap-classification">${esc(humanStatus(gap.classification || 'other'))}</span><strong>${esc(gap.statement)}</strong><p>${esc(gap.impact)}</p><small>${gap.blocking ? 'Blocks case generation' : 'Advisory; uncertain behavior will be excluded'}</small></div>
          <div class="gap-options">${gap.options.map(option => `<button class="${gap.selectedOptionId === option.id ? 'selected' : ''}" data-ui-action="resolve-analysis-gap" data-gap-id="${esc(gap.id)}" data-option-id="${esc(option.id)}" ${busy ? 'disabled' : ''}><strong>${esc(option.label)}</strong><span>${esc(option.resolution)}</span></button>`).join('')}</div>
        </article>`).join('') : '<div class="analysis-clear">No requirement gaps were found in the supplied context.</div>'}
      </div>
      <div class="analysis-proposals">
        <div class="analysis-order-label"><i>3</i><span>Proposed coverage</span></div>
        ${analysis.status === 'ready' ? `<div class="risk-counts">${['critical','high','medium','low'].map(risk => `<span class="${risk}"><strong>${counts[risk] || 0}</strong>${humanStatus(risk)}</span>`).join('')}</div>
          <div class="proposal-preview">${proposalGroups.map(([risk, cases]) => `<section data-risk="${risk}"><header><strong>${humanStatus(risk)}</strong><span>${cases.length}</span></header>${cases.map(testCase => `<div><strong>${esc(testCase.title)}</strong><p>${esc(testCase.objective)}</p></div>`).join('')}</section>`).join('')}</div>
          ${analysis.proposalStatus === 'approved'
            ? `<button class="btn primary" data-ui-action="review-generated-cases">Edit ${session.draftCases.length} approved case${session.draftCases.length === 1 ? '' : 's'}</button>`
            : `<button class="btn primary" data-ui-action="approve-proposed-cases">Approve &amp; create ${proposals.length} case${proposals.length === 1 ? '' : 's'}</button>`}` :
          analysis.status === 'failed' ? `<div class="analysis-error"><strong>Analysis could not complete</strong><p>${esc(analysis.error || 'No safe structured response was returned.')}</p></div>` :
          `<div class="analysis-pending">${busy ? 'AEGIS is processing the confirmed context.' : 'Resolve the blocking decisions above before cases are generated.'}</div>`}
      </div>
    </section>`;
  }

  function sessionContextMarkup(session, { artifacts, questions, contextReady, existingFeatureId, newFeatureName, featureOptions }) {
    const analysisBusy = ['analyzing', 'generating_cases'].includes(session.analysis?.status);
    return `<div class="session-stage-content" data-session-content="context">
      <div class="session-stage-heading"><div><span>Context</span><h3>What AEGIS knows</h3><p>${contextReady ? 'Feature goal, target, and private source material.' : 'A meaningful title and observable goal are still required.'}</p></div><span class="context-readiness ${contextReady ? 'ready' : ''}">${contextReady ? 'Available' : 'Needs context'}</span></div>
      <div class="session-environment-lock"><span class="environment-lock-icon">⌾</span><div><strong>${esc(getApp()?.name || 'Application')} environment</strong><p>Execution is locked to the selected application. Generated tests cannot navigate to another origin.</p></div><code>${esc(getApp()?.baseUrl || 'Configured application URL')}</code></div>
      <form id="session-context-form" class="session-context-editor">
        <div class="session-context-fields">
          <label>Session title<input name="title" maxlength="100" required value="${attr(session.title)}" placeholder="Project permissions"></label>
          <label>Feature<select name="featureId"><option value="">Create a new feature</option>${featureOptions}</select></label>
          <label class="session-goal-field">Testing goal<textarea name="goal" rows="3" maxlength="2000" placeholder="Describe the behavior and observable outcome QA should validate.">${esc(session.goal || '')}</textarea></label>
          <label data-new-feature-field>New feature name<input name="featureName" maxlength="80" value="${attr(newFeatureName)}" placeholder="Permissions"></label>
        </div>
      <div class="session-context-footer"><span>Changes and files stay private to this Test Design.</span><button class="btn ghost" type="submit">Save context</button></div>
      </form>
      <section class="session-section session-upload-dropzone">
        <div class="session-section-head"><div><h3>Source material</h3><p>Requirements and test cases used only inside this session.</p></div><label class="btn ghost upload-button">${artifacts.length ? 'Upload more' : 'Upload files'}<input id="session-add-files" type="file" multiple accept=".pdf,.docx,.md,.txt,.csv,.json"></label></div>
        <div class="artifact-list">${artifactListMarkup(artifacts)}</div>
      </section>
      ${analysisMarkup(session)}
      ${questions.length && session.analysis?.status === 'not_started' ? `<div class="clarification-box"><strong>More information needed</strong>${questions.map(question => `<p>${esc(question)}</p>`).join('')}</div>` : ''}
      <div class="session-stage-actions"><span>${analysisBusy ? 'AEGIS is analyzing the saved context.' : 'Analysis uses only this design’s conversation and private sources.'}</span><button class="btn ${session.analysis?.status === 'failed' ? 'primary' : 'ghost'}" data-ui-action="analyze-session" ${analysisBusy || !contextReady ? 'disabled' : ''}>${analysisBusy ? 'Analyzing...' : session.analysis?.status === 'failed' ? 'Retry analysis' : session.analysis?.status === 'ready' ? 'Analyze again' : 'Analyze context'}</button></div>
    </div>`;
  }

  function sessionCasesMarkup(session) {
    const groups = ['critical','high','medium','low']
      .map(priority => [priority, session.draftCases.filter(testCase => testCase.priority === priority)])
      .filter(([, cases]) => cases.length);
    return `<div class="session-stage-content" data-session-content="cases">
      <div class="session-stage-heading"><div><span>Cases</span><h3>Proposed coverage</h3><p>Scan the selected scope. Expand a case only when its details need editing.</p></div><span class="session-stage-count">${session.draftCases.filter(testCase => testCase.selected !== false).length} selected</span></div>
      ${testDesignReviewMarkup(session.analysis?.testDesignReview)}
      <div class="case-priority-summary" aria-label="Priority distribution">${groups.map(([priority, cases]) => `<span class="${priority}"><strong>${cases.length}</strong>${humanStatus(priority)}</span>`).join('')}</div>
      <div id="draft-case-list">${groups.map(([priority, cases]) => `<section class="draft-risk-group" data-risk="${priority}"><header><strong>${humanStatus(priority)}</strong><span>${cases.length} case${cases.length === 1 ? '' : 's'}</span></header>${cases.map(draftCaseMarkup).join('')}</section>`).join('')}</div>
      <div class="session-stage-actions"><button class="btn ghost" data-ui-action="session-stage" data-stage="context">View context</button><span>Only checked cases enter the private execution plan.</span></div>
    </div>`;
  }

  function sessionPlanMarkup(plan, session = state.activeSession) {
    if (!plan) return '<div class="inline-empty"><strong>No plan is available</strong><span>Return to Cases and create the private execution plan again.</span></div>';
    const ready = plan.preparationStatus === 'ready';
    const preparing = plan.preparationStatus === 'preparing';
    const autoRunStatus = session?.planId === plan.id ? session.initialAutoRun?.status : null;
    const autoRunActive = ['claimed', 'launching', 'running'].includes(String(autoRunStatus || '').toLowerCase());
    const autoRunCompleted = autoRunStatus === 'completed';
    const autoRunFailed = ['launch_failed', 'interrupted'].includes(String(autoRunStatus || '').toLowerCase());
    const selectedStrategy = (session?.testStrategy?.recommendations || [])
      .filter(item => (session?.testStrategy?.selectedLayers || []).includes(item.type));
    return `<div class="session-stage-content" data-session-content="plan">
      <div class="session-stage-heading"><div><span>Plan</span><h3>What will run</h3><p>${plan.items.length} ordered tests · ${plan.items.reduce((total, item) => total + (item.steps?.length || 0), 0)} browser steps</p></div><span class="readiness ${ready ? 'ready' : 'needs_preparation'}">${ready ? 'Ready' : esc(humanStatus(plan.preparationStatus))}</span></div>
      ${selectedStrategy.length ? `<aside class="session-test-strategy-note"><strong>Recommended testing scope</strong><span>${selectedStrategy.map(item => esc(item.label || item.type)).join(' · ')}</span><small>This plan runs browser/UI cases. Other selected layers are strategy recommendations and need their own layer plan.</small></aside>` : ''}
      <div class="session-plan-list">${plan.items.map((item, index) => `<article class="session-plan-row">
        <span class="session-plan-order">${index + 1}</span><div><strong>${esc(item.title)}</strong><p>${item.autoAdded ? 'Dependency added · ' : ''}${esc(item.objective)}</p></div><span class="readiness ${item.steps?.length ? 'ready' : 'needs_preparation'}">${item.steps?.length ? `${item.steps.length} steps · Ready` : 'Needs preparation'}</span>
        ${item.steps?.length ? `<button class="icon-command" data-ui-action="preview-session-plan-case" data-id="${esc(item.draftCaseId || item.scenarioId)}" aria-label="Preview steps for ${attr(item.title)}" title="Preview steps">${icon('preview')}</button>` : '<span></span>'}
      </article>`).join('')}</div>
      <div class="session-stage-actions"><span>${autoRunActive ? 'AEGIS is automatically running the approved tests in the application. Live progress and results are available in Run.' : autoRunCompleted ? 'The automatic application run is complete. Review its results in Run; promotion remains optional.' : autoRunFailed ? 'The automatic application run did not complete. Review the execution issue before running again.' : ready ? 'After approval, AEGIS automatically runs these tests in the application and reports the results in Run.' : preparing ? 'AEGIS is validating the plan.' : 'Preparation validates every generated action before execution.'}</span></div>
    </div>`;
  }

  function sessionRunMarkup(session, run) {
    if (!run) return `<div class="session-stage-content"><div class="session-stage-heading"><div><span>Run</span><h3>Execution has not started</h3><p>Certification starts the approved run automatically.</p></div></div><div class="inline-empty"><strong>No execution evidence yet</strong><span>The approved plan will appear here when execution begins.</span></div><div class="session-stage-actions"><button class="btn ghost" data-ui-action="session-stage" data-stage="plan">View plan</button></div></div>`;
    const running = run.status === 'running' || run.status === 'starting';
    const summary = run.summary || {};
    const total = run.total || summary.total || run.results?.length || state.sessionPlan?.items?.length || 0;
    const completed = run.completed ?? (running ? 0 : total);
    const passed = ['success', 'pass', 'passed'].includes(String(run.status).toLowerCase());
    return `<div class="session-stage-content" data-session-content="run">
      <div class="session-stage-heading"><div><span>Run</span><h3>${running ? 'Execution in progress' : passed ? 'Execution passed' : 'Execution needs review'}</h3><p>${running ? `${completed} of ${total} tests complete.` : `${summary.passed || 0} passed · ${summary.failed || 0} failed · ${summary.healed || 0} healed`}</p></div><span class="state-pill ${running ? 'running' : passed ? 'verified' : 'review_required'}">${running ? 'Running' : passed ? 'Passed' : 'Failed'}</span></div>
      ${running ? `<div class="session-run-progress"><span style="width:${total ? Math.round((completed / total) * 100) : 0}%"></span></div>` : ''}
      <div class="session-run-results">${run.results?.length ? run.results.map(result => `<article><span class="history-status ${runStatus(result.status)}"></span><div><strong>${esc(result.scenarioName || humanStatus(result.scenarioId))}</strong><p>${result.error ? esc(result.error) : result.healCount ? `Passed after ${result.healCount} heal` : 'Execution completed'}</p></div><span class="history-outcome ${runStatus(result.status)}">${runStatus(result.status) === 'success' ? 'Passed' : 'Failed'}</span></article>`).join('') : `<div class="inline-empty">${running ? 'Scenario results will appear here after execution.' : 'Detailed results are unavailable for this run.'}</div>`}</div>
      <div class="session-stage-actions"><button class="btn ghost" data-ui-action="session-stage" data-stage="plan">View immutable plan</button>${!running ? '<button class="btn ghost" data-ui-action="session-stage" data-stage="promote">Optional promotion</button>' : ''}<span>${running ? 'Execution continues if you leave this workspace.' : 'Promotion is separate and optional.'}</span></div>
    </div>`;
  }

  function sessionPromoteMarkup(session, run) {
    const promoted = new Set(session.promotedDraftCaseIds || []);
    const resultMap = new Map((run?.results || []).map(result => [result.draftCaseId || result.scenarioId, result]));
    const remaining = session.draftCases.filter(testCase => !promoted.has(testCase.id));
    return `<div class="session-stage-content" data-session-content="promote">
      <div class="session-stage-heading"><div><span>Optional reuse</span><h3>Promote to Test Library</h3><p>Private cases become reusable Draft assets only when you select and promote them.</p></div><span class="session-stage-count">${remaining.length} private</span></div>
      <div class="session-promotion-list">${session.draftCases.map(testCase => {
        const result = resultMap.get(testCase.id);
        const isPromoted = promoted.has(testCase.id);
        const status = result ? runStatus(result.status) : 'unknown';
        return `<label class="session-promotion-row ${isPromoted ? 'promoted' : ''}"><span class="case-check"><input type="checkbox" data-promote-select="${esc(testCase.id)}" ${isPromoted ? 'checked disabled' : ''}><span aria-hidden="true"></span></span><span><strong>${esc(testCase.title)}</strong><small>${isPromoted ? 'Promoted as Draft' : result ? (status === 'success' ? 'Latest run passed' : 'Latest run failed') : 'No matching result'}</small></span><span class="state-pill ${isPromoted ? 'draft' : status === 'success' ? 'verified' : 'review_required'}">${isPromoted ? 'Draft' : result ? humanStatus(status) : 'Not run'}</span></label>`;
      }).join('')}</div>
      <div class="session-stage-actions"><span>${remaining.length ? 'Unchecked cases remain private to this Test Design.' : 'Every proposed case is now represented in Test Library.'}</span></div>
    </div>`;
  }

  function renderSessionDetail() {
    const session = state.activeSession;
    const host = document.getElementById('session-detail');
    const previousActivityFocusId = state.activityFocusId;
    const workspaceScroll = document.getElementById('workspace-scroll');
    const preservedScrollTop = workspaceScroll?.scrollTop || 0;
    const preservedAnchor = workspaceScroll?.querySelector('[data-test-design-current-activity]') || null;
    const preservedAnchorTop = preservedAnchor?.getBoundingClientRect().top ?? null;
    const restoreWorkspaceScroll = () => window.requestAnimationFrame(() => {
      if (!workspaceScroll?.isConnected) return;
      const nextAnchor = workspaceScroll.querySelector('[data-test-design-current-activity]');
      if (preservedAnchorTop !== null && nextAnchor) {
        workspaceScroll.scrollTop = preservedScrollTop + nextAnchor.getBoundingClientRect().top - preservedAnchorTop;
      } else {
        workspaceScroll.scrollTop = preservedScrollTop;
      }
    });
    if (state.designIntakeMode) {
      const intakeId = state.designIntake?.id || '';
      if (host.classList.contains('design-intake-placeholder')
        && host.dataset.testDesignIntakeId === intakeId
        && host.querySelector('[data-test-design-activity-host]')
        && host.querySelector('[data-test-design-state-host]')) {
        renderActivityTimeline();
        return;
      }
      host.className = 'session-detail design-intake-placeholder';
      host.dataset.testDesignIntakeId = intakeId;
      host.innerHTML = `${stateSummaryHostMarkup()}${activityTimelineHostMarkup()}<div class="design-intake-empty-copy"><span class="eyebrow">Private design intake</span><strong>Working with AEGIS</strong><p>Your understanding, requirement decisions, and proposed cases remain private until validation and approval create the Test Design.</p></div>`;
      focusCurrentActivity();
      if (previousActivityFocusId === state.activityFocusId) restoreWorkspaceScroll();
      notifyProcessState();
      return;
    }
    if (!session) {
      host.className = 'session-detail-empty';
      delete host.dataset.testDesignIntakeId;
      host.innerHTML = '<div><strong>No test design selected</strong><p>Create a design to test new functionality without adding it to the permanent Test Library.</p><button class="btn primary" data-ui-action="open-new-session">New test design</button></div>';
      return;
    }
    const artifacts = session.artifacts || [];
    const questions = session.clarificationQuestions || [];
    const existingFeatureId = session.featureTarget?.mode === 'existing' ? session.featureTarget.id : '';
    const newFeatureName = session.featureTarget?.mode === 'new' ? session.featureTarget.name : '';
    const featureOptions = (state.library.features || []).map(feature => `<option value="${attr(feature.id)}" ${feature.id === existingFeatureId ? 'selected' : ''}>${esc(feature.name)}</option>`).join('');
    const meaningfulTitle = session.title?.trim().length >= 4 && !/^untitled\b/i.test(session.title);
    const contextReady = meaningfulTitle && session.goal?.trim().length >= 12;
    const stages = [['context','Context'],['cases','Cases'],['plan','Plan'],['run','Run'],['promote','Promote']];
    if (!sessionStageEnabled(state.activeSessionStage)) state.activeSessionStage = inferredSessionStage(session);
    const stageContent = state.activeSessionStage === 'context'
      ? sessionContextMarkup(session, { artifacts, questions, contextReady, existingFeatureId, newFeatureName, featureOptions })
      : state.activeSessionStage === 'cases' ? sessionCasesMarkup(session)
        : state.activeSessionStage === 'plan' ? sessionPlanMarkup(state.sessionPlan, session)
          : state.activeSessionStage === 'run' ? sessionRunMarkup(session, state.sessionRun)
            : sessionPromoteMarkup(session, state.sessionRun);
    host.className = 'session-detail';
    delete host.dataset.testDesignIntakeId;
    host.innerHTML = `<div class="session-detail-head">
      <div><span class="eyebrow">${esc(humanStatus(session.status))}</span><h2>${esc(session.title)}</h2><p>${esc(session.goal || 'Feature context is not yet available.')}</p></div>
      <div class="session-head-actions"><button class="icon-command" data-ui-action="discuss-session" aria-label="Discuss this test design" title="Discuss with AEGIS">${icon('message')}</button>${session.status === 'active' ? `<button class="icon-command" data-ui-action="complete-session" aria-label="Complete this test design" title="Mark complete">${icon('check')}</button>` : ''}${session.status !== 'archived' ? `<button class="icon-command" data-ui-action="archive-session" aria-label="Archive this test design" title="Archive design">${icon('archive')}</button>` : `<button class="icon-command danger" data-ui-action="delete-session" aria-label="Delete this test design" title="Delete design">${icon('trash')}</button>`}</div>
    </div>
    ${stateSummaryHostMarkup()}
    ${activityTimelineHostMarkup()}
    ${compactStageNavigationMarkup(stages, state.activeSessionStage, sessionStageEnabled, esc)}
    ${stageContent}`;
    document.getElementById('session-add-files')?.addEventListener('change', event => uploadFiles(session.id, event.target.files));
    const featureSelect = host.querySelector('[name="featureId"]');
    const newFeatureField = host.querySelector('[data-new-feature-field]');
    if (featureSelect && newFeatureField) {
      const updateNewFeatureVisibility = () => { newFeatureField.hidden = !!featureSelect.value; };
      featureSelect.addEventListener('change', updateNewFeatureVisibility);
      updateNewFeatureVisibility();
    }
    focusCurrentActivity();
    if (previousActivityFocusId === state.activityFocusId) restoreWorkspaceScroll();
    notifyProcessState();
  }

  async function saveSessionContext(form) {
    if (!state.activeSession) return;
    const fields = new FormData(form);
    const payload = Object.fromEntries(['title', 'goal', 'featureId', 'featureName'].map(key => [key, fields.get(key) || '']));
    const updated = await request(`${base()}/sessions/${state.activeSession.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    state.activeSession = { ...updated, artifacts: state.activeSession.artifacts };
    await loadSessions();
    renderSessionDetail();
    onSessionConversation(state.activeSession);
    toast('Session context saved.');
  }

  function collectDraftCases() {
    const cards = [...document.querySelectorAll('.draft-case')];
    if (!cards.length) return state.activeSession?.draftCases || [];
    return cards.map(card => {
      const original = state.activeSession.draftCases.find(item => item.id === card.dataset.draftId);
      const value = field => card.querySelector(`[data-draft-field="${field}"]`)?.value || '';
      return {
        ...original,
        title: value('title').trim(),
        objective: value('objective').trim(),
        expectedResults: value('expectedResults').split('\n').map(item => item.trim()).filter(Boolean),
        priority: value('priority'),
        selected: card.querySelector('[data-draft-select]')?.checked !== false,
      };
    });
  }

  async function saveDraftCases({ silent = false } = {}) {
    const session = await request(`${base()}/sessions/${state.activeSession.id}/draft-cases`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draftCases: collectDraftCases() }),
    });
    state.activeSession = { ...session, artifacts: state.activeSession.artifacts };
    renderSessionDetail();
    if (!silent) toast('Draft test cases saved.');
    return session;
  }

  async function uploadFiles(sessionId, files) {
    if (!files?.length) return;
    const form = new FormData();
    [...files].forEach(file => form.append('files', file));
    try {
      const result = await request(`${base()}/sessions/${sessionId}/artifacts`, { method: 'POST', body: form });
      await openSession(sessionId);
      toast('Source documents added to the session.');
      return result.artifacts || [];
    } catch (error) {
      toast(error.message);
      throw error;
    }
  }

  async function createSessionPlan() {
    const draftCases = collectDraftCases();
    await saveDraftCases();
    const selected = draftCases.filter(testCase => testCase.selected).map(testCase => testCase.id);
    const plan = await request(`${base()}/sessions/${state.activeSession.id}/plan`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draftCaseIds: selected }),
    });
    state.sessionPlan = plan;
    state.sessionRun = null;
    state.activeSession = { ...state.activeSession, planId: plan.id };
    setSessionStage('plan');
    await loadSessions();
    toast('Session plan created. Review and prepare it here before running.');
  }

  async function promoteDrafts() {
    const selected = [...document.querySelectorAll('[data-promote-select]:checked:not(:disabled)')].map(input => input.dataset.promoteSelect);
    if (!selected.length) throw new Error('Select at least one session case to promote.');
    const target = state.activeSession.featureTarget;
    const body = target?.mode === 'existing' ? { draftCaseIds: selected, featureId: target.id } : { draftCaseIds: selected, featureName: target?.name || state.activeSession.title };
    const result = await request(`${base()}/sessions/${state.activeSession.id}/promotions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    state.activeSession = { ...result.session, artifacts: state.activeSession.artifacts };
    state.library = await request(`${base()}/library`);
    renderLibrary();
    await loadSessions();
    renderSessionDetail();
    toast(`${result.testCases.length} test case${result.testCases.length === 1 ? '' : 's'} promoted as Draft.`);
  }

  async function createDesignIntake() {
    if (isUntouchedDesignIntake(state.designIntake)) return state.designIntake;
    if (intakeCreationPromise) return intakeCreationPromise;
    if (state.designIntake && [
      'preflighting',
      'preparing_plan',
      'certifying',
      'awaiting_repair_review',
      'converting',
    ].includes(state.designIntake.status)) {
      throw new Error('Complete or review the active Test Design certification before starting another design.');
    }
    const current = state.designIntake;
    const currentIsActive = current?.id && !['converted', 'superseded'].includes(current.status);
    if (currentIsActive && !window.confirm('A Test Design conversation is already in progress. Start another design and close the current intake?')) {
      return current;
    }
    intakeCreationPromise = (async () => {
      const storageKey = `aegis.design-intake.${state.appId}`;
      const supersedeIntakeId = currentIsActive
        ? current.id
        : sessionStorage.getItem(storageKey) || null;
      const intake = await request(`${base()}/intakes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supersedeIntakeId }),
      });
      sessionStorage.setItem(storageKey, intake.id);
      state.activeSession = null;
      state.sessionPlan = null;
      state.sessionRun = null;
      state.designIntake = intake;
      state.designIntakeMode = true;
      state.intakeApprovalPending = false;
      state.pendingIntakeDecision = null;
      onNavigate('sessions');
      renderSessions();
      renderSessionDetail();
      return intake;
    })();
    try {
      return await intakeCreationPromise;
    } finally {
      intakeCreationPromise = null;
    }
  }

  async function uploadIntakeFiles(intakeId, files) {
    if (!files?.length) return [];
    const form = new FormData();
    [...files].forEach(file => form.append('files', file));
    const result = await request(`${base()}/intakes/${encodeURIComponent(intakeId)}/artifacts`, { method: 'POST', body: form });
    const intake = await request(`${base()}/intakes/${encodeURIComponent(intakeId)}`);
    const current = state.designIntake?.id === intakeId ? state.designIntake : null;
    state.designIntake = current?.status === 'analyzing'
      ? { ...intake, status: current.status, activityTimeline: current.activityTimeline }
      : intake;
    return result.artifacts || [];
  }

  function beginIntakeAnalysis(intakeId) {
    if (state.designIntake?.id !== intakeId || state.designIntake.status !== 'collecting_context') return false;
    const at = new Date().toISOString();
    state.designIntake = {
      ...state.designIntake,
      status: 'analyzing',
      transientProcessError: false,
      activityTimeline: startTestDesignPreparation(state.designIntake.activityTimeline, at),
    };
    onDesignIntake(state.designIntake, { passive: true, workflowOnly: true });
    renderActivityTimeline();
    return true;
  }

  function approveDesignIntake(intakeId, input = {}) {
    if (state.intakeApprovalPending) return;
    state.intakeApprovalPending = true;
    sendCommand('approve_design_intake', {
      intakeId,
      analysisId: input.analysisId,
      proposalRevision: input.proposalRevision,
      caseIds: input.caseIds,
    });
  }

  async function discardDesignIntake(intakeId) {
    await request(`${base()}/intakes/${encodeURIComponent(intakeId)}`, { method: 'DELETE' });
    sessionStorage.removeItem(`aegis.design-intake.${state.appId}`);
    state.designIntake = null;
    state.designIntakeMode = false;
    renderSessionDetail();
  }

  async function loadSessions() {
    const data = await request(`${base()}/sessions`);
    state.sessions = data.sessions || [];
    renderSessions();
  }

  async function approveHeal(testCaseId) {
    await request(`${base()}/test-cases/${encodeURIComponent(testCaseId)}/heal-approval`, { method: 'POST' });
    await refresh(state.appId);
    toast('Healed steps approved. The current version is Verified.');
  }

  function collectEditableIntakeProposal(workflow) {
    const cards = [...(workflow?.querySelectorAll('[data-design-intake-proposal-case]') || [])];
    if (!cards.length) throw new Error('The editable test proposal is unavailable.');
    return cards.map((card, index) => {
      const expectedResults = String(card.querySelector('[data-intake-proposal-field="expectedResults"]')?.value || '')
        .split('\n').map(value => value.trim()).filter(Boolean);
      const testCase = {
        id: card.dataset.designIntakeProposalCase,
        selected: !!card.querySelector('[data-intake-proposal-selected]')?.checked,
        title: card.querySelector('[data-intake-proposal-field="title"]')?.value.trim() || '',
        priority: card.querySelector('[data-intake-proposal-field="priority"]')?.value || '',
        objective: card.querySelector('[data-intake-proposal-field="objective"]')?.value.trim() || '',
        expectedResults,
      };
      if (!testCase.title || !testCase.objective || !testCase.expectedResults.length) {
        throw new Error(`Case ${index + 1} needs a title, description, and expected result.`);
      }
      return testCase;
    });
  }

  function intakeProposalChanged(cases) {
    const selected = new Set(state.designIntake?.selectedCaseIds || []);
    return cases.some(candidate => {
      const current = state.designIntake?.proposedCases?.find(testCase => testCase.id === candidate.id);
      return !current
        || current.title !== candidate.title
        || current.priority !== candidate.priority
        || current.objective !== candidate.objective
        || JSON.stringify(current.expectedResults || []) !== JSON.stringify(candidate.expectedResults)
        || selected.has(candidate.id) !== candidate.selected;
    });
  }

  function sendIntakeProposalDecision(button, decision) {
    if (state.intakeApprovalPending || state.pendingIntakeDecision) return;
    const workflow = button.closest('[data-design-intake-workflow]');
    const cases = collectEditableIntakeProposal(workflow);
    const selectedCaseIds = cases.filter(testCase => testCase.selected).map(testCase => testCase.id);
    if (decision === 'approve' && !selectedCaseIds.length) throw new Error('Approve at least one proposed test case.');
    state.intakeApprovalPending = true;
    workflow?.querySelectorAll('button,input,select,textarea').forEach(control => { control.disabled = true; });
    if (intakeProposalChanged(cases)) {
      state.pendingIntakeDecision = {
        intakeId: state.designIntake.id,
        analysisId: state.designIntake.analysis?.id,
        proposalRevision: state.designIntake.proposalRevision,
        decision,
      };
      sendCommand('update_design_intake_cases', {
        intakeId: state.designIntake.id,
        analysisId: state.designIntake.analysis?.id,
        proposalRevision: state.designIntake.proposalRevision,
        cases,
      });
      return;
    }
    sendCommand('confirm_design_intake_cases', {
      intakeId: state.designIntake.id,
      analysisId: state.designIntake.analysis?.id,
      proposalRevision: state.designIntake.proposalRevision,
      action: decision,
      caseIds: selectedCaseIds,
    });
  }

  async function handleAction(button) {
    const action = button.dataset.uiAction;
    try {
      if (action === 'open-new-session') {
        const intake = await createDesignIntake();
        onDesignIntake(intake, { creation: true });
      }
      else if (action === 'close-preview') clearPreviewAction();
      else if (action === 'clear-selection') { state.selectedCases.clear(); state.editingPlan = false; renderLibrary(); onStateChange(); }
      else if (action === 'create-library-plan') await createLibraryPlan();
      else if (action === 'toggle-asset-view') {
        state.assetView = state.assetView === 'grouped' ? 'flat' : 'grouped';
        renderLibrary();
      }
      else if (action === 'run-all-cases') {
        const count = state.library.testCases.length;
        if (!window.confirm(`Run the complete configured UI suite containing ${count} test${count === 1 ? '' : 's'}?`)) return;
        await createLibraryPlan(state.library.testCases.map(testCase => testCase.id), { runWhenReady: true });
      }
      else if (action === 'run-case') await createLibraryPlan([button.dataset.id], { runWhenReady: true });
      else if (action === 'preview-case') {
        const testCase = state.library.testCases.find(item => item.id === button.dataset.id);
        if (testCase?.previewSteps?.length) {
          state.previewedCaseId = testCase.id;
          onPreview(testCase, testCase.previewSteps);
          onStateChange();
        }
      }
      else if (action === 'run-preview-case' && state.previewedCaseId) await createLibraryPlan([state.previewedCaseId], { runWhenReady: true });
      else if (action === 'preview-plan-case') {
        const item = state.activePlan?.items.find(candidate => (candidate.testCaseId || candidate.draftCaseId) === button.dataset.id);
        if (item?.steps?.length) {
          state.previewedCaseId = item.testCaseId || null;
          onPreview(
            { id: item.testCaseId, scenarioId: item.scenarioId, title: item.title, featureId: item.featureId, objective: item.objective },
            item.steps,
            { runnable: !!item.testCaseId },
          );
          onStateChange();
        }
      }
      else if (action === 'preview-session-plan-case') {
        const item = state.sessionPlan?.items.find(candidate => (candidate.draftCaseId || candidate.scenarioId) === button.dataset.id);
        if (item?.steps?.length) {
          onPreview(
            { id: null, scenarioId: item.scenarioId, title: item.title, featureId: item.featureId, objective: item.objective },
            item.steps,
            { runnable: false },
          );
          onStateChange();
        }
      }
      else if (action === 'explain-plan-item' && state.activePlan) onExplain({ type: 'plan', planId: state.activePlan.id, scenarioId: button.dataset.id });
      else if (action === 'modify-plan-selection') modifyPlanSelection();
      else if (action === 'remove-plan-item') await removePlanItem(button.dataset.id);
      else if (action === 'open-history-run') await openHistoryRun(button.dataset.id);
      else if (action === 'open-history-plan') await openHistoryPlan(button.dataset.id);
      else if (action === 'run-history-again') await runPlanById(button.dataset.id);
      else if (action === 'explain-history-run') onExplain({ type: 'run', runId: button.dataset.id });
      else if (action === 'explain-history-scenario') onExplain({ type: button.dataset.kind || 'scenario_result', runId: button.dataset.id, scenarioId: button.dataset.scenarioId });
      else if (action === 'discuss-session' && state.activeSession) onDiscuss(state.activeSession);
      else if (action === 'approve-heal') await approveHeal(button.dataset.id);
      else if (action === 'filter-sessions') { state.sessionFilter = button.dataset.status; renderSessions(); }
      else if (action === 'open-session') await openSession(button.dataset.id);
      else if (action === 'session-stage') setSessionStage(button.dataset.stage);
      else if (action === 'open-live-execution') onNavigate('runs');
      else if (action === 'archive-session') {
        await request(`${base()}/sessions/${state.activeSession.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'archived' }) });
        localStorage.removeItem(`aegis.ui-session.${state.appId}`); state.activeSession = null; onSessionConversation(null); await loadSessions(); renderSessionDetail();
      }
      else if (action === 'complete-session') {
        const updated = await request(`${base()}/sessions/${state.activeSession.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'completed' }) });
        state.activeSession = { ...updated, artifacts: state.activeSession.artifacts }; onSessionConversation(updated); await loadSessions(); renderSessionDetail();
      }
      else if (action === 'delete-session') {
        if (!window.confirm('Permanently delete this session, its private files, plans, and run records? Promoted library cases will remain.')) return;
        await request(`${base()}/sessions/${state.activeSession.id}`, { method: 'DELETE' });
        localStorage.removeItem(`aegis.ui-session.${state.appId}`); state.activeSession = null; onSessionConversation(null); await loadSessions(); renderSessionDetail();
      }
      else if (action === 'delete-session-artifact') {
        if (!window.confirm('Delete this source document from the feature session? Existing proposals remain until you analyze the updated context again.')) return;
        await request(`${base()}/sessions/${state.activeSession.id}/artifacts/${button.dataset.id}`, { method: 'DELETE' });
        await openSession(state.activeSession.id);
        toast('Source document deleted. Analyze the updated context before preparing a new plan.');
      }
      else if (action === 'analyze-session') sendCommand('analyze_feature_session', { sessionId: state.activeSession.id });
      else if (action === 'approve-proposed-cases') sendCommand('approve_feature_session_cases', {
        sessionId: state.activeSession.id,
        analysisId: state.activeSession.analysis?.id,
      });
      else if (action === 'resolve-analysis-gap') sendCommand('resolve_feature_session_gap', {
        sessionId: state.activeSession.id,
        analysisId: state.activeSession.analysis?.id,
        gapId: button.dataset.gapId,
        optionId: button.dataset.optionId,
      });
      else if (action === 'resolve-design-intake-gap') {
        const question = button.closest('[data-intake-gap-question]');
        const customResolution = button.dataset.optionId === 'other'
          ? question?.querySelector('[data-intake-custom-resolution]')?.value.trim()
          : '';
        sendCommand('resolve_design_intake_gap', {
          intakeId: state.designIntake?.id,
          analysisId: state.designIntake?.analysis?.id,
          gapId: button.dataset.gapId,
          ...(button.dataset.optionId === 'other'
            ? { customResolution }
            : { optionId: button.dataset.optionId }),
        });
      }
      else if (action === 'retry-design-intake-analysis') {
        if (!state.designIntake?.id) throw new Error('No Test Design intake is available to analyze.');
        button.disabled = true;
        button.textContent = 'Retrying...';
        sendCommand('analyze_design_intake', {
          intakeId: state.designIntake.id,
        });
      }
      else if (action === 'regenerate-design-intake-proposal') {
        if (!state.designIntake?.id) throw new Error('No Test Design intake is available to analyze.');
        button.disabled = true;
        button.textContent = 'Regenerating...';
        sendCommand('analyze_design_intake', {
          intakeId: state.designIntake.id,
        });
      }
      else if (action === 'generate-design-intake-cases') {
        if (!state.designIntake?.id) throw new Error('No Test Design intake is available.');
        const strategy = button.closest('[data-design-intake-workflow]')
          ?.querySelector('[data-design-intake-strategy]');
        const selectedLayers = [...(strategy?.querySelectorAll('[data-intake-test-layer]:checked') || [])]
          .map(input => input.dataset.intakeTestLayer);
        if (!selectedLayers.includes('UI')) throw new Error('Select UI testing to generate executable cases.');
        state.designIntake = {
          ...state.designIntake,
          status: 'generating_cases',
          activityTimeline: startTestDesignCaseGeneration(state.designIntake.activityTimeline),
        };
        button.disabled = true;
        button.textContent = 'Generating UI cases...';
        onDesignIntake(state.designIntake, { passive: true, workflowOnly: true });
        renderActivityTimeline();
        sendCommand('update_design_intake_strategy', {
          intakeId: state.designIntake.id,
          analysisId: state.designIntake.analysis?.id,
          selectedLayers,
          generateCases: true,
        });
      }
      else if (action === 'save-design-intake-cases') {
        const cards = [...document.querySelectorAll('[data-design-intake-case]')];
        const cases = cards.map(card => ({
          id: card.dataset.designIntakeCase,
          selected: !!card.querySelector('[data-intake-case-selected]')?.checked,
          priority: card.querySelector('[data-intake-case-field="priority"]')?.value,
          title: card.querySelector('[data-intake-case-field="title"]')?.value,
          objective: card.querySelector('[data-intake-case-field="objective"]')?.value,
          expectedResults: String(card.querySelector('[data-intake-case-field="expectedResults"]')?.value || '')
            .split('\n').map(value => value.trim()).filter(Boolean),
          preconditions: state.designIntake.proposedCases.find(item => item.id === card.dataset.designIntakeCase)?.preconditions || [],
          dependencies: state.designIntake.proposedCases.find(item => item.id === card.dataset.designIntakeCase)?.dependencies || [],
        }));
        sendCommand('update_design_intake_cases', {
          intakeId: state.designIntake.id,
          analysisId: state.designIntake.analysis?.id,
          proposalRevision: state.designIntake.proposalRevision,
          cases,
        });
      }
      else if (action === 'confirm-design-intake-cases') sendIntakeProposalDecision(button, button.dataset.decision);
      else if (action === 'approve-design-intake') {
        button.disabled = true;
        button.textContent = 'Starting certification...';
        const checkedCaseIds = [...document.querySelectorAll('[data-design-intake-case] [data-intake-case-selected]:checked')]
          .map(input => input.closest('[data-design-intake-case]')?.dataset.designIntakeCase)
          .filter(Boolean);
        approveDesignIntake(state.designIntake.id, {
          analysisId: state.designIntake.analysis?.id,
          proposalRevision: state.designIntake.proposalRevision,
          caseIds: checkedCaseIds.length ? checkedCaseIds : state.designIntake.selectedCaseIds || [],
        });
      }
      else if (action === 'review-intake-validation-detail') {
        const workflow = button.closest('[data-design-intake-workflow]');
        const heading = [...(workflow?.querySelectorAll('h4') || [])]
          .find(item => item.textContent.toLowerCase().includes(button.dataset.detail === 'defects' ? 'defect' : 'correction'));
        heading?.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      else if (action === 'recheck-design-intake-environment') {
        button.disabled = true;
        sendCommand('recheck_design_intake_environment', {
          intakeId: state.designIntake?.id,
        });
      }
      else if (action === 'retry-design-intake-preflight') {
        button.disabled = true;
        sendCommand('retry_design_intake_preflight', {
          intakeId: state.designIntake?.id,
          analysisId: state.designIntake?.analysis?.id,
          proposalRevision: state.designIntake?.proposalRevision,
        });
      }
      else if (action === 'resolve-design-intake-defect') {
        button.disabled = true;
        sendCommand('resolve_design_intake_defect', {
          intakeId: state.designIntake?.id,
          preflightId: state.designIntake?.preflight?.id,
          caseId: button.dataset.caseId,
          decision: button.dataset.decision,
        });
      }
      else if (action === 'review-design-intake-repair') {
        const certification = state.designIntake?.certification;
        if (!certification?.pendingRepair) throw new Error('No repaired step is awaiting review.');
        button.disabled = true;
        sendCommand('review_design_intake_repair', {
          intakeId: state.designIntake.id,
          certificationId: certification.id,
          proposalRevision: certification.proposalRevision,
          repairId: certification.pendingRepair.id,
          decision: button.dataset.decision,
        });
      }
      else if (action === 'retry-design-intake-case' || action === 'resume-design-intake-certification') {
        const certification = state.designIntake?.certification;
        if (!certification) throw new Error('Certification state is unavailable.');
        button.disabled = true;
        sendCommand(action === 'retry-design-intake-case'
          ? 'retry_design_intake_case'
          : 'resume_design_intake_certification', {
          intakeId: state.designIntake.id,
          certificationId: certification.id,
          proposalRevision: certification.proposalRevision,
          caseId: certification.blockedFailure?.caseId || null,
        });
      }
      else if (action === 'edit-blocked-design-intake') {
        state.designIntake = { ...state.designIntake, status: 'reviewing_cases' };
        state.intakeApprovalPending = false;
        onDesignIntake(state.designIntake, { passive: true });
      }
      else if (action === 'undo-design-intake-change') sendCommand('undo_design_intake_change', {
        intakeId: state.designIntake?.id,
        changeId: button.dataset.changeId,
      });
      else if (action === 'review-generated-cases') setSessionStage('cases');
      else if (action === 'undo-session-case-change') sendCommand('undo_feature_session_change', {
        sessionId: state.activeSession.id,
        changeId: button.dataset.changeId,
      });
      else if (action === 'save-draft-cases') await saveDraftCases();
      else if (action === 'create-session-plan') await createSessionPlan();
      else if (action === 'promote-drafts') await promoteDrafts();
      else if (action === 'session-plan-primary') {
        if (!state.sessionPlan) throw new Error('The feature session plan is unavailable.');
        if (state.sessionPlan.preparationStatus === 'ready') {
          state.sessionRun = {
            id: null,
            planId: state.sessionPlan.id,
            planName: state.sessionPlan.name,
            status: 'starting',
            completed: 0,
            total: state.sessionPlan.items.length,
          };
          state.activeSessionStage = 'run';
          localStorage.setItem(sessionStageStorageKey(), 'run');
          renderSessionDetail();
          onRun(executionPlanFromStored(state.sessionPlan));
        } else {
          sendCommand('prepare_ui_plan', { planId: state.sessionPlan.id });
        }
      }
      else if (action === 'prepare-ui-plan') {
        if (state.activePlan?.preparationStatus === 'ready') onRun(executionPlanFromStored(state.activePlan));
        else sendCommand('prepare_ui_plan', { planId: state.activePlan?.id });
      }
      else if (action === 'undo-plan-order' && state.orderUndo) {
        const previous = state.orderUndo.ids;
        state.orderUndo = null;
        await persistPlanOrder(previous, { offerUndo: false });
      }
    } catch (error) { toast(error.message); }
  }

  document.addEventListener('wheel', event => {
    if (event.target.closest?.('#workspace-scroll, .test-design-activity-list')) state.activityManualScrollAt = Date.now();
  }, { passive: true });
  document.addEventListener('touchstart', event => {
    if (event.target.closest?.('#workspace-scroll, .test-design-activity-list')) state.activityManualScrollAt = Date.now();
  }, { passive: true });
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-ui-action]');
    if (button) handleAction(button);
  });
  document.addEventListener('change', event => {
    if (event.target.matches('[data-intake-test-layer]')) {
      const strategy = event.target.closest('[data-design-intake-strategy]');
      const intake = state.designIntake;
      if (!strategy || !intake?.id || strategy.dataset.designIntakeStrategy !== intake.id) return;
      const selectedLayers = [...strategy.querySelectorAll('[data-intake-test-layer]:checked')]
        .map(input => input.dataset.intakeTestLayer);
      const generateButton = strategy.closest('[data-design-intake-workflow]')
        ?.querySelector('[data-ui-action="generate-design-intake-cases"]');
      if (generateButton) generateButton.disabled = true;
      strategy.querySelectorAll('[data-intake-test-layer]').forEach(input => { input.disabled = true; });
      const status = strategy.querySelector('[data-intake-strategy-status]');
      if (status) status.textContent = 'Saving your choices...';
      sendCommand('update_design_intake_strategy', {
        intakeId: intake.id,
        analysisId: intake.analysis?.id,
        selectedLayers,
      });
      return;
    }
    if (event.target.matches('[data-ui-select-case]')) {
      if (event.target.checked) state.selectedCases.add(event.target.dataset.uiSelectCase);
      else state.selectedCases.delete(event.target.dataset.uiSelectCase);
      renderSelectionBar();
      onStateChange();
    }
    if (event.target.matches('[data-draft-select]') && state.activeSession) {
      const draft = state.activeSession.draftCases?.find(testCase => testCase.id === event.target.dataset.draftSelect);
      if (draft) draft.selected = event.target.checked;
      const summaryHost = document.querySelector('[data-test-design-state-host]');
      if (summaryHost) summaryHost.innerHTML = testDesignStateSummaryMarkup(activeDesignWorkspaceView(), esc);
    }
    if (event.target.matches('[data-intake-proposal-selected]')) {
      const workflow = event.target.closest('[data-design-intake-workflow]');
      const selectedCount = workflow?.querySelectorAll('[data-intake-proposal-selected]:checked').length || 0;
      const approve = workflow?.querySelector('[data-ui-action="confirm-design-intake-cases"][data-decision="approve"]');
      if (approve) {
        approve.disabled = selectedCount === 0;
        approve.textContent = `Approve selected (${selectedCount})`;
      }
    }
  });
  document.addEventListener('submit', event => {
    if (event.target.id !== 'session-context-form') return;
    event.preventDefault();
    saveSessionContext(event.target).catch(error => toast(error.message));
  });
  document.addEventListener('keydown', event => {
    const handle = event.target.closest('[data-plan-drag-id]');
    if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    movePlanItem(handle.dataset.planDragId, event.key === 'ArrowUp' ? 'up' : 'down').catch(error => toast(error.message));
  });
  document.addEventListener('dragstart', event => {
    const handle = event.target.closest('[data-plan-drag-id]');
    if (!handle || state.activePlan?.status === 'completed') return;
    state.draggedPlanItemId = handle.dataset.planDragId;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', state.draggedPlanItemId);
    requestAnimationFrame(() => handle.closest('.ui-plan-row')?.classList.add('dragging'));
  });
  document.addEventListener('dragover', event => {
    const row = event.target.closest('.ui-plan-row[data-plan-item-id]');
    if (!row || state.activePlan?.status === 'completed') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const draggedId = state.draggedPlanItemId || event.dataTransfer.getData('text/plain');
    if (!draggedId || row.dataset.planItemId === draggedId) return;
    document.querySelectorAll('.ui-plan-row.drag-before,.ui-plan-row.drag-after').forEach(item => item.classList.remove('drag-before', 'drag-after'));
    row.classList.add(event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2 ? 'drag-after' : 'drag-before');
  });
  document.addEventListener('drop', event => {
    const row = event.target.closest('.ui-plan-row[data-plan-item-id]');
    if (!row) return;
    event.preventDefault();
    const draggedId = state.draggedPlanItemId || event.dataTransfer.getData('text/plain');
    if (!draggedId) return;
    const after = row.classList.contains('drag-after');
    clearPlanDragState();
    dropPlanItem(draggedId, row, after).catch(error => toast(error.message));
  });
  document.addEventListener('dragend', clearPlanDragState);

  let touchPlanDrag = null;
  document.addEventListener('pointerdown', event => {
    const handle = event.target.closest('[data-plan-drag-id]');
    if (!handle || event.pointerType === 'mouse' || state.activePlan?.status === 'completed') return;
    touchPlanDrag = { id: handle.dataset.planDragId, startY: event.clientY, active: false };
    handle.setPointerCapture?.(event.pointerId);
  });
  document.addEventListener('pointermove', event => {
    if (!touchPlanDrag) return;
    if (!touchPlanDrag.active && Math.abs(event.clientY - touchPlanDrag.startY) < 6) return;
    event.preventDefault();
    touchPlanDrag.active = true;
    state.draggedPlanItemId = touchPlanDrag.id;
    document.querySelector(`.ui-plan-row[data-plan-item-id="${CSS.escape(touchPlanDrag.id)}"]`)?.classList.add('dragging', 'pointer-dragging');
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest('.ui-plan-row[data-plan-item-id]');
    document.querySelectorAll('.ui-plan-row.drag-before,.ui-plan-row.drag-after').forEach(item => item.classList.remove('drag-before', 'drag-after'));
    if (row && row.dataset.planItemId !== touchPlanDrag.id) row.classList.add(event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2 ? 'drag-after' : 'drag-before');
  }, { passive: false });
  document.addEventListener('pointerup', event => {
    if (!touchPlanDrag) return;
    const drag = touchPlanDrag;
    touchPlanDrag = null;
    if (!drag.active) return;
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest('.ui-plan-row[data-plan-item-id]')
      || document.querySelector('.ui-plan-row.drag-before,.ui-plan-row.drag-after');
    const after = row?.classList.contains('drag-after');
    clearPlanDragState();
    if (row) dropPlanItem(drag.id, row, after).catch(error => toast(error.message));
  });
  document.addEventListener('pointercancel', () => { touchPlanDrag = null; clearPlanDragState(); });
  document.addEventListener('dragover', event => {
    const dropzone = event.target.closest('.session-upload-dropzone');
    if (!dropzone || !event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    dropzone.classList.add('file-drag-active');
  });
  document.addEventListener('dragleave', event => {
    const dropzone = event.target.closest('.session-upload-dropzone');
    if (dropzone && !dropzone.contains(event.relatedTarget)) dropzone.classList.remove('file-drag-active');
  });
  document.addEventListener('drop', event => {
    const dropzone = event.target.closest('.session-upload-dropzone');
    if (!dropzone || !event.dataTransfer?.files?.length || !state.activeSession) return;
    event.preventDefault();
    dropzone.classList.remove('file-drag-active');
    uploadFiles(state.activeSession.id, event.dataTransfer.files).catch(error => toast(error.message));
  });
  document.getElementById('library-search')?.addEventListener('input', renderLibrary);
  document.getElementById('library-type-filter')?.addEventListener('change', renderLibrary);
  document.getElementById('library-feature-filter')?.addEventListener('change', renderLibrary);
  document.getElementById('library-status-filter')?.addEventListener('change', renderLibrary);
  document.getElementById('library-readiness-filter')?.addEventListener('change', renderLibrary);
  document.getElementById('library-result-filter')?.addEventListener('change', renderLibrary);
  let historySearchTimer = null;
  document.getElementById('run-history-search')?.addEventListener('input', () => {
    clearTimeout(historySearchTimer);
    historySearchTimer = setTimeout(() => loadRunHistory().catch(error => toast(error.message)), 180);
  });
  document.getElementById('run-history-status')?.addEventListener('change', () => loadRunHistory().catch(error => toast(error.message)));

  function handleEvent(type, data) {
    if (type === 'ui_library_state') {
      refresh(state.appId).catch(error => toast(error.message));
      return true;
    }
    if (type === 'ui_plan_state') {
      if (data.plan?.source === 'feature_session' || data.plan?.featureSessionId) {
        state.sessionPlan = data.plan;
        if (state.activeSession?.id === data.plan.featureSessionId) {
          state.activeSession = { ...state.activeSession, planId: data.plan.id };
          if (data.plan.status === 'completed' && state.sessionRun) state.activeSessionStage = 'run';
          renderSessionDetail();
        }
        return true;
      }
      const completed = data.plan?.status === 'completed';
      if (completed) {
        state.selectedCases.clear();
        state.editingPlan = false;
        clearPreviewAction();
        renderLibrary();
      }
      setActivePlan(data.plan, data.executionPlan || executionPlanFromStored(data.plan), { navigate: !completed });
      return true;
    }
    if (type === 'feature_session_state') {
      if (isOlderEntityState(state.activeSession, data)) return true;
      if (!data.planId || state.sessionPlan?.id !== data.planId) {
        state.sessionPlan = null;
        state.sessionRun = null;
      }
      const previousAnalysisId = state.activeSession?.analysis?.id;
      const previousAnalysisStatus = state.activeSession?.analysis?.status;
      const previousProposalStatus = state.activeSession?.analysis?.proposalStatus;
      const priorTimeline = state.activeSession?.id === data.id ? state.activeSession.activityTimeline : null;
      state.activeSession = {
        ...data,
        activityTimeline: data.activityTimeline || priorTimeline,
      };
      if (data.preparedPlan) state.sessionPlan = data.preparedPlan;
      const index = state.sessions.findIndex(session => session.id === data.id);
      if (index >= 0) state.sessions[index] = data;
      else state.sessions.unshift(data);
      renderSessions();
      if (data.analysis?.id && (data.analysis.id !== previousAnalysisId || data.analysis.status !== previousAnalysisStatus)
        && ['ready', 'awaiting_gap_resolution', 'failed'].includes(data.analysis.status)) onAssistantReady('analysis', data);
      if (data.analysis?.proposalStatus === 'approved' && previousProposalStatus === 'pending') {
        state.activeSessionStage = data.openStage === 'plan' && state.sessionPlan ? 'plan' : 'cases';
        localStorage.setItem(sessionStageStorageKey(data.id), state.activeSessionStage);
      }
      const autoRunId = data.planId
        && (!data.initialAutoRun?.planId || data.initialAutoRun.planId === data.planId)
        ? data.initialAutoRun?.runId || null : null;
      const matchingRun = data.planId && data.run?.planId === data.planId ? data.run : null;
      if (matchingRun || autoRunId) {
        state.sessionRun = matchingRun || {
          id: autoRunId,
          planId: data.initialAutoRun?.planId || data.planId,
          status: data.initialAutoRun?.status === 'completed'
            ? 'success'
            : ['launch_failed', 'interrupted'].includes(data.initialAutoRun?.status)
              ? 'failed'
              : 'running',
          executionMode: data.initialAutoRun?.mode || 'automatic_after_approval',
          startedAt: data.initialAutoRun?.launchedAt || data.initialAutoRun?.claimedAt || null,
          completed: 0,
          total: data.finalIncludedCaseIds?.length || data.draftCases?.length || 0,
          results: [],
        };
        state.activeSessionStage = 'run';
        localStorage.setItem(sessionStageStorageKey(data.id), 'run');
        if (!matchingRun && autoRunId) {
          request(`${base()}/runs/${encodeURIComponent(autoRunId)}`).then(run => {
            if (state.activeSession?.id !== data.id || state.activeSession?.initialAutoRun?.runId !== autoRunId) return;
            state.sessionRun = run;
            state.activeSessionStage = 'run';
            localStorage.setItem(sessionStageStorageKey(data.id), 'run');
            renderSessionDetail();
          }).catch(() => {});
        }
      }
      if (data.planId && state.sessionPlan?.id !== data.planId) {
        request(`${base()}/plans/${encodeURIComponent(data.planId)}`).then(plan => {
          state.sessionPlan = plan;
          renderSessionDetail();
        }).catch(() => {});
      }
      const latestRunId = data.runIds?.at(-1);
      if (latestRunId && state.sessionRun?.id !== latestRunId) {
        request(`${base()}/runs/${encodeURIComponent(latestRunId)}`).then(run => {
          if (run.planId !== data.planId) return;
          state.sessionRun = run;
          state.activeSessionStage = 'run';
          localStorage.setItem(sessionStageStorageKey(data.id), 'run');
          renderSessionDetail();
        }).catch(() => {});
      }
      renderSessionDetail();
      onSessionConversation(data, { passive: true });
      return true;
    }
    if (type === 'design_intake_state') {
      if (isOlderEntityState(state.designIntake, data)) return true;
      const previousIntake = state.designIntake;
      const priorTimeline = state.designIntake?.id === data.id ? state.designIntake.activityTimeline : null;
      state.designIntake = {
        ...data,
        transientProcessError: false,
        activityTimeline: data.activityTimeline || priorTimeline,
      };
      const preparationProgressOnly = previousIntake?.id === data.id
        && previousIntake.status === 'preflighting'
        && data.status === 'preflighting'
        && previousIntake.preflight?.id === data.preflight?.id
        && data.preflight?.status === 'preparing'
        && previousIntake.analysis?.id === data.analysis?.id
        && previousIntake.proposalRevision === data.proposalRevision
        && canPatchTestDesignPreparation(priorTimeline, state.designIntake.activityTimeline);
      if (preparationProgressOnly) {
        updateIntakePreparationCount(state.designIntake);
        applyActivityTimelineUpdate(priorTimeline);
        return true;
      }
      document.querySelectorAll(`[data-design-intake-strategy="${CSS.escape(data.id)}"]`).forEach(strategy => {
        const selected = new Set(data.testStrategy?.selectedLayers || ['UI']);
        strategy.querySelectorAll('[data-intake-test-layer]').forEach(input => {
          input.checked = selected.has(input.dataset.intakeTestLayer);
          input.disabled = ['converted', 'superseded', 'preparing_plan', 'certifying', 'awaiting_repair_review', 'converting'].includes(data.status);
        });
        const generateButton = strategy.closest('[data-design-intake-workflow]')
          ?.querySelector('[data-ui-action="generate-design-intake-cases"]');
        if (generateButton && data.status === 'awaiting_layer_selection') {
          generateButton.disabled = !selected.has('UI');
        }
        const status = strategy.querySelector('[data-intake-strategy-status]');
        if (status) status.textContent = data.testStrategy?.updatedAt ? 'Saved with this design.' : '';
      });
      const pendingDecision = state.pendingIntakeDecision;
      const shouldContinueDecision = pendingDecision
        && data.id === pendingDecision.intakeId
        && data.analysis?.id === pendingDecision.analysisId
        && Number(data.proposalRevision) > Number(pendingDecision.proposalRevision)
        && data.status === 'waiting_for_confirmation';
      if (shouldContinueDecision) {
        state.pendingIntakeDecision = null;
        sendCommand('confirm_design_intake_cases', {
          intakeId: data.id,
          analysisId: data.analysis.id,
          proposalRevision: data.proposalRevision,
          action: pendingDecision.decision,
          caseIds: data.selectedCaseIds || [],
        });
      }
      state.intakeApprovalPending = shouldContinueDecision || [
        'certifying',
        'awaiting_repair_review',
        'converting',
      ].includes(data.status);
      if (data.status === 'converted' && data.convertedSession) {
        sessionStorage.removeItem(`aegis.design-intake.${state.appId}`);
        state.designIntakeMode = false;
        state.activeSession = data.convertedSession;
        state.sessionPlan = data.convertedPlan || null;
        state.activeSessionStage = data.convertedSession.initialAutoRun?.runId
          || data.convertedSession.runIds?.length
          ? 'run'
          : state.sessionPlan?.preparationStatus === 'ready' ? 'plan' : 'cases';
        localStorage.setItem(`aegis.ui-session.${state.appId}`, data.convertedSession.id);
        localStorage.setItem(sessionStageStorageKey(data.convertedSession.id), state.activeSessionStage);
        const index = state.sessions.findIndex(session => session.id === data.convertedSession.id);
        if (index >= 0) state.sessions[index] = data.convertedSession;
        else state.sessions.unshift(data.convertedSession);
        state.workspace = 'test_design';
        onNavigate('test_design');
        onSessionConversation(data.convertedSession);
      } else {
        state.designIntakeMode = !['converted', 'superseded'].includes(data.status);
        if (state.designIntakeMode) state.activeSession = null;
      }
      renderSessions();
      renderSessionDetail();
      onDesignIntake(data, { passive: true });
      notifyProcessState();
      return true;
    }
    if (type === 'test_design_activity') {
      if (data.entity?.type === 'intake' && state.designIntake?.id === data.entity.id) {
        const previousTimeline = state.designIntake.activityTimeline;
        state.designIntake = {
          ...state.designIntake,
          activityTimeline: mergeTestDesignActivityTimeline(previousTimeline, data),
        };
        applyActivityTimelineUpdate(previousTimeline);
        onDesignIntake(state.designIntake, { passive: true, activityOnly: true });
      } else if (data.entity?.type === 'session' && state.activeSession?.id === data.entity.id) {
        state.activeSession = {
          ...state.activeSession,
          activityTimeline: mergeTestDesignActivityTimeline(state.activeSession.activityTimeline, data),
        };
        renderActivityTimeline();
      }
      return true;
    }
    if (type === 'design_intake_activity') {
      if (!state.designIntake || data.intakeId !== state.designIntake.id) return true;
      if (data.preflightId || state.designIntake.preflight?.id) {
        state.designIntake = {
          ...state.designIntake,
          preflight: {
            ...(state.designIntake.preflight || {}),
            activity: {
              phase: data.phase,
              label: data.label,
              message: data.message,
              persistent: data.persistent === true,
              at: data.at,
            },
            completedCases: data.completedCases,
            totalCases: data.totalCases,
          },
        };
      } else if (data.certificationId || state.designIntake.certification?.id) {
        state.designIntake = {
          ...state.designIntake,
          certification: {
            ...(state.designIntake.certification || {}),
            activity: {
              phase: data.phase,
              label: data.label,
              message: data.message,
              persistent: data.persistent === true,
              at: data.at,
            },
            completedCases: data.completedCases,
            totalCases: data.totalCases,
            cycle: data.cycle,
            maxCycles: data.maxCycles,
          },
        };
      } else {
        const processingGapAnswers = ['checking_requirements', 'generating_cases'].includes(data.phase);
        state.designIntake = {
          ...state.designIntake,
          ...(processingGapAnswers ? { status: 'generating_cases' } : {}),
          transientActivity: {
            phase: data.phase,
            label: data.label,
            message: data.message,
            persistent: data.persistent === true,
            at: data.at,
          },
        };
      }
      onDesignIntake(state.designIntake, {
        passive: true,
        // The workflow must replace the layer picker as soon as generation starts.
        activityOnly: data.persistent !== true && data.phase !== 'generating_cases',
        workflowOnly: data.phase === 'generating_cases',
      });
      notifyProcessState();
      return true;
    }
    if (type === 'design_intake_certification_result') {
      if (state.designIntake && data.intakeId === state.designIntake.id && data.status === 'blocked') {
        state.intakeApprovalPending = false;
      }
      return true;
    }
    if (type === 'feature_session_case_change') {
      if (!state.activeSession || data.sessionId !== state.activeSession.id) return true;
      clearTimeout(state.caseHighlightTimer);
      state.changedDraftCaseIds = new Set(data.changedCaseIds || []);
      state.sessionPlan = null;
      state.sessionRun = null;
      state.activeSessionStage = 'cases';
      localStorage.setItem(sessionStageStorageKey(data.sessionId), 'cases');
      renderSessionDetail();
      state.caseHighlightTimer = setTimeout(() => {
        state.changedDraftCaseIds.clear();
        renderSessionDetail();
      }, 2500);
      return true;
    }
    if (type === 'ui_testing_error') {
      if (String(data?.area || '').startsWith('design_intake')) {
        state.intakeApprovalPending = false;
        state.pendingIntakeDecision = null;
        if (state.designIntake) {
          state.designIntake = {
            ...state.designIntake,
            transientProcessError: true,
            activityTimeline: failTestDesignActivity(
              state.designIntake.activityTimeline,
              data?.message || 'This step could not finish. Review the error and try again.',
            ),
          };
          onDesignIntake(state.designIntake, { passive: true });
          renderActivityTimeline();
        }
      }
      toast(data?.message || 'UI testing operation failed.');
      if (state.activePlan && data?.area === 'plan_preparation') {
        state.activePlan.preparationStatus = 'failed';
        renderPlanBuilder();
      }
      if (state.sessionPlan && data?.area === 'plan_preparation') {
        state.sessionPlan.preparationStatus = 'failed';
        renderSessionDetail();
      }
      return true;
    }
    return false;
  }

  return {
    hasSelection: () => state.selectedCases.size > 0 || state.editingPlan,
    getActivePlanId: () => state.activePlan?.id || null,
    getActiveSessionId: () => state.workspace === 'test_design' ? state.activeSession?.id || null : null,
    getActiveHistoryRunId: () => state.activeHistoryRun?.id || null,
    getEditingPlanId: () => state.editingPlan ? state.activePlan?.id || null : null,
    beginIntakeAnalysis,
    getPreviewCaseId: () => state.previewedCaseId,
    approveHealById: approveHeal,
    handleRunState,
    handleEvent,
    loadRunHistory,
    openHistoryRunById: openHistoryRun,
    openSessionById: openSession,
    modifyPlanById,
    openPlanById,
    refresh,
    runPlanById,
    isFeatureSessionPlanId: planId => !!planId && state.sessionPlan?.id === planId,
    showActiveFeatureSessionRun() {
      if (!state.activeSession || !state.sessionPlan) return false;
      state.workspace = 'test_design';
      if (state.sessionRun) setSessionStage('run');
      return true;
    },
    analyzeActiveSession() {
      if (!state.activeSession) throw new Error('Open a feature session before analyzing context.');
      sendCommand('analyze_feature_session', { sessionId: state.activeSession.id });
    },
    uploadActiveSessionFiles(files) {
      if (!state.activeSession) throw new Error('Open a feature session before attaching files.');
      return uploadFiles(state.activeSession.id, files);
    },
    createDesignIntake,
    approveDesignIntake,
    discardDesignIntake,
    uploadIntakeFiles,
    async resumeDesignIntake(intakeId) {
      const intake = await request(`${base()}/intakes/${encodeURIComponent(intakeId)}`);
      state.designIntake = intake;
      state.designIntakeMode = true;
      state.activeSession = null;
      renderSessions();
      renderSessionDetail();
      const hasMeaningfulTitle = intake.title?.trim().length >= 4 && !/^untitled\b/i.test(intake.title);
      const hasReadyRequirements = (intake.artifacts || []).some(artifact => artifact.extractionStatus === 'ready');
      if (intake.status === 'collecting_context'
        && hasMeaningfulTitle
        && intake.goal?.trim().length < 12
        && hasReadyRequirements) {
        sendCommand('analyze_design_intake', { intakeId: intake.id });
      }
      return intake;
    },
    showDesignIntake(intake) {
      state.designIntake = intake;
      state.designIntakeMode = true;
      state.activeSession = null;
      renderSessions();
      renderSessionDetail();
    },
    flushActiveDraftCases() {
      if (!state.activeSession || state.activeSessionStage !== 'cases') return Promise.resolve(state.activeSession);
      return saveDraftCases({ silent: true });
    },
    setWorkspace(workspace) {
      state.workspace = workspace;
    },
    focusAssetById(testCaseId) {
      const testCase = state.library.testCases.find(item => item.id === testCaseId);
      if (!testCase) return;
      const search = document.getElementById('library-search');
      if (search) search.value = testCase.title;
      renderLibrary();
      requestAnimationFrame(() => document.querySelector(`[data-test-case-id="${CSS.escape(testCaseId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    },
  };
}
