function classifyScenarioRunners(scenarioId, moduleId) {
  const id  = (scenarioId  || '').toLowerCase();
  const mod = (moduleId || '').toLowerCase();
  const runners = ['ui']; // UI always applies

  // Data validation runner — table/data modules
  if (mod.includes('table') || id.includes('table') || id.includes('filter') ||
      id.includes('sort') || id.includes('paginat') || id.includes('export')) {
    runners.push('data');
  }
  // API runner — any module that has backend data
  if (mod.includes('table') || mod.includes('validation') || mod.includes('dataapp')) {
    runners.push('api');
  }
  // Perf runner — search, filter, large datasets
  if (id.includes('filter') || id.includes('search') || id.includes('load') ||
      mod.includes('table') || id.includes('paginat')) {
    runners.push('perf');
  }
  return runners;
}

export { classifyScenarioRunners };
