export function createPlanHandlers({
  loadAllDocs,
  loadModulesForApp,
  appendScenarioToDocs,
  saveToMemory,
  pushHistory,
  send,
  planRefinement,
}) {
  const {
    addScenarioToPlan,
    createTemporaryScenario,
    findDocumentedScenario,
    inferPlanModule,
    removeScenarioFromPlan,
    requestedScenarioDescriptors,
    slugify,
    speakPlanRefined,
    titleCase,
  } = planRefinement;

  async function editPlan({ ws, data, workspace }) {
    if (!workspace.currentPlan) {
      send(ws, 'chat_reply', { text: 'There is no active plan to edit yet. Ask me to create a test plan first.', intent: 'CLARIFY' });
      return;
    }

    const docs = loadAllDocs(workspace.currentApp.docsDir);
    const action = data?.action;
    let refinement = { plan: workspace.currentPlan, removed: [], added: [], changed: false };

    if (action === 'remove_scenario') {
      refinement = removeScenarioFromPlan(workspace.currentPlan, (scenario, layer) =>
        (!data.layerType || layer.type === data.layerType) &&
        String(scenario.module || '') === String(data.module || scenario.module || '') &&
        String(scenario.id || scenario.name || '') === String(data.scenarioId || '')
      );
    } else if (action === 'add_scenario') {
      const label = String(data.label || '').trim();
      const descriptor = requestedScenarioDescriptors(label)[0] || {
        id: slugify(label),
        name: titleCase(label),
        aliases: [label.toLowerCase()],
        description: data.description || `Temporary scenario for ${label}.`,
      };
      const moduleId = data.module || inferPlanModule(workspace.currentPlan);
      const documented = findDocumentedScenario(docs, descriptor, moduleId);
      const scenario = documented || createTemporaryScenario(descriptor, moduleId);
      const result = addScenarioToPlan(workspace.currentPlan, scenario, data.layerType || 'UI', data.runner || 'ui');
      refinement = { plan: result.plan, removed: [], added: result.changed ? [scenario] : [], changed: result.changed };
    }

    if (!refinement.changed) return;
    workspace.currentPlan = refinement.plan;
    const reply = speakPlanRefined(refinement);
    pushHistory(workspace, 'agent', reply);
    send(ws, 'test_plan_proposal', refinement.plan);
    send(ws, 'chat_reply', { text: reply, intent: 'PLAN' });
  }

  async function saveTemporaryScenario({ ws, data, workspace }) {
    const decision = String(data?.decision || '').toLowerCase();
    if (!workspace.pendingScenarioSaves?.length) {
      send(ws, 'chat_reply', { text: 'There is no passed temporary scenario waiting to be saved.', intent: 'TEMP_SAVE' });
      return;
    }

    if (decision === 'save') {
      const saved = [];
      for (const pending of workspace.pendingScenarioSaves) {
        appendScenarioToDocs(workspace.currentApp.docsDir, pending.scenario);
        saveToMemory(workspace.currentApp.id, {
          ...pending.plan,
          module: pending.scenario.module,
          scenario: pending.scenario.id,
        });
        saved.push(pending.scenario.name || pending.scenario.id);
      }
      workspace.pendingScenarioSaves = [];
      send(ws, 'modules', loadModulesForApp(workspace.currentApp));
      send(ws, 'chat_reply', { text: `Saved **${saved.join(', ')}** to the docs and reusable memory.`, intent: 'TEMP_SAVE' });
      return;
    }

    const kept = workspace.pendingScenarioSaves.map(pending => pending.scenario.name || pending.scenario.id).join(', ');
    workspace.pendingScenarioSaves = [];
    send(ws, 'chat_reply', { text: `Kept **${kept}** as session-only. Docs and memory were not changed.`, intent: 'TEMP_SAVE' });
  }

  return { editPlan, saveTemporaryScenario };
}

