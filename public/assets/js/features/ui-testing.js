import { esc, toast } from '../dom.js';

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
    targetUrl: plan.targetUrl,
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

export function initUiTesting({ getApp, sendCommand, onPlan, onRun, onPreview, onNavigate, onSessionConversation, onExplain = () => {}, onDiscuss = () => {}, onStateChange = () => {} }) {
  const state = {
    appId: null,
    library: { features: [], testCases: [] },
    sessions: [],
    sessionFilter: 'active',
    activeSession: null,
    runs: [],
    activeHistoryRun: null,
    selectedCases: new Set(),
    activePlan: null,
    orderUndo: null,
    draggedPlanItemId: null,
    editingPlan: false,
    previewedCaseId: null,
    workspace: 'library',
  };

  const base = () => `/api/apps/${encodeURIComponent(state.appId)}/ui-testing`;

  async function refresh(appId = getApp()?.id, journeyState = {}) {
    if (!appId) return;
    const appChanged = state.appId !== appId;
    state.appId = appId;
    if (appChanged) {
      state.selectedCases.clear();
      state.activePlan = null;
      state.editingPlan = false;
      state.previewedCaseId = null;
      state.activeSession = null;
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
  }

  function renderLibrary() {
    const cases = state.library.testCases || [];
    const features = state.library.features || [];
    const featureMap = new Map(features.map(feature => [feature.id, feature]));
    const search = document.getElementById('library-search')?.value?.trim()?.toLowerCase() || '';
    const status = document.getElementById('library-status-filter')?.value || 'all';
    const readiness = document.getElementById('library-readiness-filter')?.value || 'all';
    const filtered = cases.filter(testCase => {
      const feature = featureMap.get(testCase.featureId);
      const haystack = `${testCase.title} ${testCase.objective} ${feature?.name || ''}`.toLowerCase();
      return (!search || haystack.includes(search)) && (status === 'all' || testCase.status === status) && (readiness === 'all' || testCase.stepReadiness === readiness);
    });

    document.getElementById('library-total').textContent = cases.length;
    document.getElementById('library-verified').textContent = cases.filter(testCase => testCase.status === 'verified').length;
    document.getElementById('library-ready').textContent = cases.filter(testCase => testCase.stepReadiness === 'ready').length;
    document.getElementById('library-features').textContent = features.length;

    const grouped = new Map();
    for (const testCase of filtered) {
      if (!grouped.has(testCase.featureId)) grouped.set(testCase.featureId, []);
      grouped.get(testCase.featureId).push(testCase);
    }
    const host = document.getElementById('ui-library-groups');
    if (!grouped.size) {
      host.innerHTML = '<div class="quiet-empty"><strong>No matching test cases</strong><span>Change the filters or create a feature session for new coverage.</span></div>';
    } else {
      host.innerHTML = [...grouped.entries()].map(([featureId, testCases]) => {
        const feature = featureMap.get(featureId) || { name: humanStatus(featureId), description: '' };
        return `<section class="library-feature">
          <div class="library-feature-head">
            <div><h2>${esc(feature.name)}</h2><p>${esc(feature.description || `${testCases.length} reusable UI cases`)}</p></div>
            <span>${testCases.length} case${testCases.length === 1 ? '' : 's'}</span>
          </div>
          <div class="test-case-table">
            <div class="test-case-row table-head"><span></span><span>Test case</span><span>Lifecycle</span><span>Steps</span><span>Last result</span><span>Actions</span></div>
            ${testCases.map(testCase => `<div class="test-case-row" data-test-case-id="${esc(testCase.id)}">
              <label class="case-check"><input type="checkbox" data-ui-select-case="${esc(testCase.id)}" ${state.selectedCases.has(testCase.id) ? 'checked' : ''}><span></span></label>
              <div class="case-main"><strong>${esc(testCase.title)}</strong><p>${esc(testCase.objective)}</p>${testCase.autoAdded ? '<small>Dependency added</small>' : ''}</div>
              <span class="state-pill ${esc(testCase.status)}">${esc(humanStatus(testCase.status))}</span>
              <span class="readiness ${esc(testCase.stepReadiness)}">${testCase.stepReadiness === 'ready' ? 'Ready' : 'Needs preparation'}</span>
              <div class="last-result"><strong class="${esc(testCase.lastResult || '')}">${esc(humanStatus(testCase.lastResult || 'Not run'))}</strong><small>${esc(formatDate(testCase.lastRunAt))}</small></div>
              <div class="case-actions">
                ${testCase.status === 'review_required' ? `<button class="text-command" data-ui-action="approve-heal" data-id="${esc(testCase.id)}">Review heal</button>` : ''}
                <button class="icon-command" title="Preview saved steps" data-ui-action="preview-case" data-id="${esc(testCase.id)}" ${testCase.previewSteps?.length ? '' : 'disabled'}>›</button>
                <button class="btn compact" data-ui-action="run-case" data-id="${esc(testCase.id)}">Run</button>
              </div>
            </div>`).join('')}
          </div>
        </section>`;
      }).join('');
    }
    renderSelectionBar();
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
    bar.querySelector('[data-ui-action="create-library-plan"]').textContent = state.editingPlan ? 'Update plan' : 'Create plan';
    bar.querySelector('[data-ui-action="run-selected-cases"]').disabled = count === 0;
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
          ${item.steps?.length ? `<button class="icon-command" title="Preview saved steps" data-ui-action="preview-plan-case" data-id="${esc(item.testCaseId || item.draftCaseId)}">›</button>` : ''}
          ${editableLibraryPlan && !item.autoAdded ? `<button class="text-command danger" data-ui-action="remove-plan-item" data-id="${esc(item.testCaseId)}" ${explicitItemCount <= 1 ? 'disabled title="A plan requires at least one selected case"' : ''}>Remove</button>` : ''}
        </div>
      </div>`; }).join('')}
    </div>`;
    primary.style.display = '';
    primary.disabled = plan.preparationStatus === 'preparing';
    primary.textContent = completed ? 'Run again' : plan.preparationStatus === 'ready' ? 'Run plan' : plan.preparationStatus === 'preparing' ? 'Preparing...' : 'Prepare plan';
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
    document.querySelectorAll('.ui-plan-row.dragging,.ui-plan-row.drag-before,.ui-plan-row.drag-after').forEach(row => row.classList.remove('dragging', 'drag-before', 'drag-after'));
    state.draggedPlanItemId = null;
  }

  function renderSessions() {
    document.querySelectorAll('#session-filters button').forEach(button => button.classList.toggle('active', button.dataset.status === state.sessionFilter));
    const sessions = state.sessions.filter(session => session.status === state.sessionFilter);
    const host = document.getElementById('session-list');
    host.innerHTML = sessions.length ? sessions.map(session => `<button class="session-list-item ${state.activeSession?.id === session.id ? 'active' : ''}" data-ui-action="open-session" data-id="${esc(session.id)}">
      <strong>${esc(session.title)}</strong><span>${esc(humanStatus(session.analysisStatus))}</span><small>${esc(formatDate(session.updatedAt))}</small>
    </button>`).join('') : '<div class="session-list-empty">No sessions in this state.</div>';
  }

  async function loadRunHistory() {
    if (!state.appId) return;
    const query = document.getElementById('run-history-search')?.value?.trim() || '';
    const status = document.getElementById('run-history-status')?.value || 'all';
    const data = await request(`${base()}/runs?query=${encodeURIComponent(query)}&status=${encodeURIComponent(status)}&limit=200`);
    state.runs = data.runs || [];
    if (state.activeHistoryRun && !state.runs.some(run => run.id === state.activeHistoryRun.id)) state.activeHistoryRun = null;
    renderRunHistory();
  }

  function renderRunHistory() {
    const host = document.getElementById('run-history-list');
    if (!host) return;
    host.innerHTML = state.runs.length ? state.runs.map(run => {
      const summary = run.summary || {};
      const status = runStatus(run.status);
      return `<button class="history-row ${state.activeHistoryRun?.id === run.id ? 'active' : ''}" data-ui-action="open-history-run" data-id="${esc(run.id)}">
        <span class="history-status ${status}"></span>
        <span class="history-main"><strong>${esc(run.planName || `UI plan ${String(run.planId || run.id).slice(0, 8)}`)}</strong><small>${esc((run.results || []).map(result => result.scenarioName || result.scenarioId).filter(Boolean).slice(0, 3).join(', ') || `${summary.total || 0} test cases`)}</small></span>
        <span class="history-outcome ${status}">${status === 'success' ? 'Passed' : 'Failed'}</span>
        <span class="history-counts">${summary.passed || 0} passed · ${summary.failed || 0} failed${summary.healed ? ` · ${summary.healed} healed` : ''}</span>
        <span class="history-time">${esc(formatDuration(run.durationMs))}<small>${esc(formatDate(run.completedAt || run.createdAt))}</small></span>
      </button>`;
    }).join('') : '<div class="quiet-empty"><strong>No matching runs</strong><span>Completed UI plans will appear here.</span></div>';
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
      <div class="history-detail-actions"><button class="btn ghost" data-ui-action="explain-history-run" data-id="${esc(run.id)}">Explain result</button>${run.planId ? `<button class="btn ghost" data-ui-action="open-history-plan" data-id="${esc(run.id)}">View plan</button>` : ''}</div>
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
    if (!run || run.status === 'running') return;
    loadRunHistory().catch(error => toast(error.message));
  }

  async function openSession(id) {
    const session = await request(`${base()}/sessions/${encodeURIComponent(id)}`);
    state.activeSession = session;
    localStorage.setItem(`aegis.ui-session.${state.appId}`, session.id);
    renderSessions();
    renderSessionDetail();
    if (state.workspace === 'feature_sessions') onSessionConversation(session);
  }

  function draftCaseMarkup(testCase) {
    return `<article class="draft-case" data-draft-id="${esc(testCase.id)}">
      <div class="draft-case-head">
        <label class="case-check"><input type="checkbox" data-draft-select="${esc(testCase.id)}" ${testCase.selected !== false ? 'checked' : ''}><span></span></label>
        <input class="draft-title" data-draft-field="title" value="${esc(testCase.title)}" aria-label="Test case title">
        <select data-draft-field="priority" aria-label="Priority">${['low','medium','high','critical'].map(value => `<option value="${value}" ${testCase.priority === value ? 'selected' : ''}>${humanStatus(value)}</option>`).join('')}</select>
      </div>
      <textarea data-draft-field="objective" rows="2" aria-label="Objective">${esc(testCase.objective)}</textarea>
      <div class="draft-meta"><strong>Expected results</strong><textarea data-draft-field="expectedResults" rows="2" aria-label="Expected results">${esc((testCase.expectedResults || []).join('\n'))}</textarea></div>
    </article>`;
  }

  function renderSessionDetail() {
    const session = state.activeSession;
    const host = document.getElementById('session-detail');
    if (!session) {
      host.className = 'session-detail-empty';
      host.innerHTML = '<div><strong>No feature session selected</strong><p>Create a session to test new functionality without adding it to the permanent library.</p><button class="btn primary" data-ui-action="open-new-session">New feature session</button></div>';
      return;
    }
    const artifacts = session.artifacts || [];
    const questions = session.clarificationQuestions || [];
    const existingFeatureId = session.featureTarget?.mode === 'existing' ? session.featureTarget.id : '';
    const newFeatureName = session.featureTarget?.mode === 'new' ? session.featureTarget.name : '';
    const featureOptions = (state.library.features || []).map(feature => `<option value="${attr(feature.id)}" ${feature.id === existingFeatureId ? 'selected' : ''}>${esc(feature.name)}</option>`).join('');
    const contextReady = session.goal?.trim().length >= 12 || session.conversation?.some(message => message.role === 'user' && message.text?.trim().length >= 20);
    const currentStage = session.runIds?.length ? 'run' : session.planId ? 'plan' : session.draftCases?.length ? 'cases' : 'context';
    const stages = [['context','Context'],['cases','Cases'],['plan','Plan'],['run','Run'],['promote','Promote']];
    const currentStageIndex = stages.findIndex(([id]) => id === currentStage);
    host.className = 'session-detail';
    host.innerHTML = `<div class="session-detail-head">
      <div><span class="eyebrow">${esc(humanStatus(session.status))} session</span><h2>${esc(session.title)}</h2><p>${esc(session.goal || 'Describe the new behavior in chat or complete the session context below.')}</p></div>
      <div class="session-head-actions"><button class="btn ghost" data-ui-action="discuss-session">Discuss</button>${session.status === 'active' ? '<button class="btn ghost" data-ui-action="complete-session">Complete</button>' : ''}${session.status !== 'archived' ? '<button class="btn ghost" data-ui-action="archive-session">Archive</button>' : '<button class="btn danger" data-ui-action="delete-session">Delete</button>'}</div>
    </div>
    <div class="session-stage-strip">${stages.map(([id, label], index) => `<span class="${index < currentStageIndex ? 'complete' : index === currentStageIndex ? 'active' : ''}"><i>${index + 1}</i>${label}</span>`).join('')}</div>
    <form id="session-context-form" class="session-context-editor">
      <div class="session-context-heading"><div><h3>Session context</h3><p>Chat and documents provide evidence; these fields keep the testing objective explicit.</p></div><span class="context-readiness ${contextReady ? 'ready' : ''}">${contextReady ? 'Context available' : 'Needs context'}</span></div>
      <div class="session-context-fields">
        <label>Session title<input name="title" maxlength="100" required value="${attr(session.title)}" placeholder="Project permissions"></label>
        <label>Feature<select name="featureId"><option value="">Create a new feature</option>${featureOptions}</select></label>
        <label class="session-goal-field">Testing goal<textarea name="goal" rows="3" maxlength="2000" placeholder="Describe the behavior and observable outcome QA should validate.">${esc(session.goal || '')}</textarea></label>
        <label data-new-feature-field>New feature name<input name="featureName" maxlength="80" value="${attr(newFeatureName)}" placeholder="Permissions"></label>
        <label>Target URL override <span class="optional">optional</span><input name="targetUrl" type="url" value="${attr(session.targetUrl || '')}" placeholder="${attr(getApp()?.baseUrl || 'https://staging.example.com/feature')}"></label>
      </div>
      <div class="session-context-footer"><span>Changes stay private to this feature session.</span><button class="btn primary" type="submit">Save context</button></div>
    </form>
    <section class="session-section session-upload-dropzone">
      <div class="session-section-head"><div><h3>Source material</h3><p>Requirements and test cases used only inside this session.</p></div><label class="btn ghost upload-button">Add files<input id="session-add-files" type="file" multiple accept=".pdf,.docx,.md,.txt,.csv,.json"></label></div>
      <div class="artifact-list">${artifacts.length ? artifacts.map(artifact => `<div class="artifact-row"><span class="artifact-type">${esc(artifact.extension.slice(1).toUpperCase())}</span><strong>${esc(artifact.name)}</strong><span>${Math.ceil(artifact.size / 1024)} KB</span><span class="extraction ${esc(artifact.extractionStatus)}">${esc(humanStatus(artifact.extractionStatus))}</span></div>`).join('') : '<div class="inline-empty">Drop requirements here, attach them in chat, or use Add files.</div>'}</div>
    </section>
    <section class="session-section">
      <div class="session-section-head"><div><h3>Proposed test cases</h3><p>Analysis runs only when you request it. Nothing here is in the permanent library.</p></div><button class="btn primary" data-ui-action="analyze-session" ${session.analysisStatus === 'analyzing' ? 'disabled' : ''}>${session.analysisStatus === 'analyzing' ? 'Analyzing...' : 'Analyze context'}</button></div>
      ${questions.length ? `<div class="clarification-box"><strong>More information needed</strong>${questions.map(question => `<p>${esc(question)}</p>`).join('')}</div>` : ''}
      <div id="draft-case-list">${session.draftCases?.length ? session.draftCases.map(draftCaseMarkup).join('') : '<div class="inline-empty">Upload or describe the feature, then analyze the context to generate reviewable proposals.</div>'}</div>
      ${session.draftCases?.length ? `<div class="draft-actions"><button class="btn ghost" data-ui-action="save-draft-cases">Save edits</button><span>Selected cases can be tested temporarily or promoted explicitly.</span><button class="btn ghost" data-ui-action="promote-drafts">Promote selected</button><button class="btn primary" data-ui-action="create-session-plan">Create test plan</button></div>` : ''}
    </section>`;
    document.getElementById('session-add-files')?.addEventListener('change', event => uploadFiles(session.id, event.target.files));
    const featureSelect = host.querySelector('[name="featureId"]');
    const newFeatureField = host.querySelector('[data-new-feature-field]');
    const updateNewFeatureVisibility = () => { newFeatureField.hidden = !!featureSelect.value; };
    featureSelect.addEventListener('change', updateNewFeatureVisibility);
    updateNewFeatureVisibility();
  }

  async function saveSessionContext(form) {
    if (!state.activeSession) return;
    const fields = new FormData(form);
    const payload = Object.fromEntries(['title', 'goal', 'featureId', 'featureName', 'targetUrl'].map(key => [key, fields.get(key) || '']));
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
    return [...document.querySelectorAll('.draft-case')].map(card => {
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

  async function saveDraftCases() {
    const session = await request(`${base()}/sessions/${state.activeSession.id}/draft-cases`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draftCases: collectDraftCases() }),
    });
    state.activeSession = { ...session, artifacts: state.activeSession.artifacts };
    renderSessionDetail();
    toast('Draft test cases saved.');
    return session;
  }

  async function uploadFiles(sessionId, files) {
    if (!files?.length) return;
    const form = new FormData();
    [...files].forEach(file => form.append('files', file));
    try {
      await request(`${base()}/sessions/${sessionId}/artifacts`, { method: 'POST', body: form });
      await openSession(sessionId);
      toast('Source documents added to the session.');
    } catch (error) { toast(error.message); }
  }

  async function createSessionPlan() {
    const draftCases = collectDraftCases();
    await saveDraftCases();
    const selected = draftCases.filter(testCase => testCase.selected).map(testCase => testCase.id);
    const plan = await request(`${base()}/sessions/${state.activeSession.id}/plan`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draftCaseIds: selected }),
    });
    setActivePlan(plan);
  }

  async function promoteDrafts() {
    const draftCases = collectDraftCases();
    await saveDraftCases();
    const selected = draftCases.filter(testCase => testCase.selected).map(testCase => testCase.id);
    const target = state.activeSession.featureTarget;
    const body = target?.mode === 'existing' ? { draftCaseIds: selected, featureId: target.id } : { draftCaseIds: selected, featureName: target?.name || state.activeSession.title };
    const result = await request(`${base()}/sessions/${state.activeSession.id}/promotions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    await refresh(state.appId);
    onNavigate('library');
    toast(`${result.testCases.length} test case${result.testCases.length === 1 ? '' : 's'} promoted as Draft.`);
  }

  async function createDraftSession() {
    const session = await request(`${base()}/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draft: true }),
    });
    await loadSessions();
    onNavigate('sessions');
    await openSession(session.id);
    onDiscuss(state.activeSession);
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

  async function handleAction(button) {
    const action = button.dataset.uiAction;
    try {
      if (action === 'open-new-session') await createDraftSession();
      else if (action === 'close-preview') clearPreviewAction();
      else if (action === 'clear-selection') { state.selectedCases.clear(); state.editingPlan = false; renderLibrary(); }
      else if (action === 'create-library-plan') await createLibraryPlan();
      else if (action === 'run-selected-cases') await createLibraryPlan([...state.selectedCases], { runWhenReady: true });
      else if (action === 'run-all-cases') await createLibraryPlan(state.library.testCases.map(testCase => testCase.id), { runWhenReady: true });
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
      else if (action === 'explain-plan-item' && state.activePlan) onExplain({ type: 'plan', planId: state.activePlan.id, scenarioId: button.dataset.id });
      else if (action === 'modify-plan-selection') modifyPlanSelection();
      else if (action === 'remove-plan-item') await removePlanItem(button.dataset.id);
      else if (action === 'open-history-run') await openHistoryRun(button.dataset.id);
      else if (action === 'open-history-plan') await openHistoryPlan(button.dataset.id);
      else if (action === 'explain-history-run') onExplain({ type: 'run', runId: button.dataset.id });
      else if (action === 'explain-history-scenario') onExplain({ type: button.dataset.kind || 'scenario_result', runId: button.dataset.id, scenarioId: button.dataset.scenarioId });
      else if (action === 'discuss-session' && state.activeSession) onDiscuss(state.activeSession);
      else if (action === 'approve-heal') await approveHeal(button.dataset.id);
      else if (action === 'filter-sessions') { state.sessionFilter = button.dataset.status; renderSessions(); }
      else if (action === 'open-session') await openSession(button.dataset.id);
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
      else if (action === 'analyze-session') sendCommand('analyze_feature_session', { sessionId: state.activeSession.id });
      else if (action === 'save-draft-cases') await saveDraftCases();
      else if (action === 'create-session-plan') await createSessionPlan();
      else if (action === 'promote-drafts') await promoteDrafts();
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

  document.addEventListener('click', event => {
    const button = event.target.closest('[data-ui-action]');
    if (button) handleAction(button);
  });
  document.addEventListener('change', event => {
    if (event.target.matches('[data-ui-select-case]')) {
      if (event.target.checked) state.selectedCases.add(event.target.dataset.uiSelectCase);
      else state.selectedCases.delete(event.target.dataset.uiSelectCase);
      renderSelectionBar();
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
    document.querySelector(`.ui-plan-row[data-plan-item-id="${CSS.escape(touchPlanDrag.id)}"]`)?.classList.add('dragging');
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
  document.getElementById('library-status-filter')?.addEventListener('change', renderLibrary);
  document.getElementById('library-readiness-filter')?.addEventListener('change', renderLibrary);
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
      state.activeSession = data;
      const index = state.sessions.findIndex(session => session.id === data.id);
      if (index >= 0) state.sessions[index] = data;
      else state.sessions.unshift(data);
      renderSessions();
      renderSessionDetail();
      if (state.workspace === 'feature_sessions') onSessionConversation(data);
      return true;
    }
    if (type === 'ui_testing_error') {
      toast(data?.message || 'UI testing operation failed.');
      if (state.activePlan && data?.area === 'plan_preparation') {
        state.activePlan.preparationStatus = 'failed';
        renderPlanBuilder();
      }
      return true;
    }
    return false;
  }

  return {
    getActivePlanId: () => state.activePlan?.id || null,
    getActiveSessionId: () => state.workspace === 'feature_sessions' ? state.activeSession?.id || null : null,
    getEditingPlanId: () => state.editingPlan ? state.activePlan?.id || null : null,
    getPreviewCaseId: () => state.previewedCaseId,
    approveHealById: approveHeal,
    handleRunState,
    handleEvent,
    loadRunHistory,
    modifyPlanById,
    openPlanById,
    refresh,
    runPlanById,
    analyzeActiveSession() {
      if (!state.activeSession) throw new Error('Open a feature session before analyzing context.');
      sendCommand('analyze_feature_session', { sessionId: state.activeSession.id });
    },
    uploadActiveSessionFiles(files) {
      if (!state.activeSession) throw new Error('Open a feature session before attaching files.');
      return uploadFiles(state.activeSession.id, files);
    },
    setWorkspace(workspace) {
      state.workspace = workspace;
      if (workspace !== 'feature_sessions' && state.activeSession) onSessionConversation(null);
      else if (workspace === 'feature_sessions' && state.activeSession) onSessionConversation(state.activeSession);
    },
  };
}
