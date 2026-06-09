export function runnerAppliesToScenario(runnerId, scenario = {}) {
  if (!runnerId || runnerId === 'ui') return true;
  const id = String(scenario.id || scenario.name || '').toLowerCase();
  const mod = String(scenario.module || '').toLowerCase();
  if (runnerId === 'data') return mod.includes('table') || id.includes('table') || id.includes('filter') || id.includes('sort') || id.includes('paginat') || id.includes('export');
  if (runnerId === 'api') return mod.includes('table') || mod.includes('validation') || mod.includes('dataapp') || id.includes('api') || id.includes('validate');
  if (runnerId === 'perf') return id.includes('filter') || id.includes('search') || id.includes('load') || mod.includes('table') || id.includes('paginat');
  return true;
}

export function reportFromRunnerResults(results, runnerId, type = 'runner') {
  const passed = results.filter(row => row.result?.status === 'pass' || row.result?.status === 'success').length;
  const failed = results.filter(row => row.result?.status === 'fail' || row.result?.status === 'failed').length;
  const skipped = results.filter(row => row.result?.status === 'skip' || row.result?.status === 'skipped').length;
  return {
    type,
    runnerId,
    status: failed === 0 ? 'success' : 'failed',
    healCount: 0,
    scenarios: results,
    summary: { total: results.length, passed, failed, skipped, healed: 0 },
  };
}

export function createSpecialistSuite({ runWithRunner, send, log, phase, requestApiConsoleCloseBeforeContinue }) {
  return async function runSpecialistSuite(ws, runnerId, scenarios, runApp, type = 'runner') {
    const matching = scenarios.filter(scenario => runnerAppliesToScenario(runnerId, scenario));
    if (!matching.length) {
      send(ws, 'chat_reply', { text: `No ${runnerId.toUpperCase()} scenarios are available for this scope.`, intent: 'warn' });
      send(ws, 'agent_state', 'idle');
      return null;
    }
    const results = [];
    let stepOffset = 0;
    for (let index = 0; index < matching.length; index++) {
      const scenario = matching[index];
      phase(ws, `── [${runnerId.toUpperCase()}] ${scenario.module}/${scenario.name} ──`);
      send(ws, 'scenario_start', scenario);
      try {
        const result = await runWithRunner(runnerId, scenario, {
          baseUrl: runApp.baseUrl,
          headless: false,
          onStep: (stepIndex, step, status) => send(ws, 'step', { index: stepOffset + stepIndex, step, status }),
          onLog: (text, level) => log(ws, text, level),
        });
        results.push({ scenario, result, healCount: 0, healMeta: null });
        stepOffset += result.steps?.length || 0;
      } catch (error) {
        log(ws, `${scenario.name}: ${error.message}`, 'error');
        results.push({ scenario, result: { status: 'fail', steps: [], error: error.message }, healCount: 0, healMeta: null });
      }
      if (runnerId === 'api' && index < matching.length - 1) {
        await requestApiConsoleCloseBeforeContinue(ws, scenario, matching.length - index - 1);
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    const report = reportFromRunnerResults(results, runnerId, type);
    send(ws, 'report', report);
    return report;
  };
}
