import { findSimilarPlan } from '../memory.js';
import { loadAllDocs } from '../context.js';

export function memoryPreviewSteps(plan) {
  return (plan?.steps || []).map(step => ({
    action: step.action,
    selector: step.selector || '',
    value: step.value || '',
    target: step.target || '',
  }));
}

export function parseScenariosFromDoc(doc) {
  if (!doc?.content) return [];
  const section = doc.content.match(/##\s*Test Scenarios\s*\n([\s\S]*?)(?=\n##|$)/i);
  if (!section) return [];
  return section[1].trim().split('\n').map(line => {
    const match = line.match(/[-*]\s*([a-z_]+):\s*(.+)/i);
    return match ? {
      id: match[1].trim().toLowerCase(),
      name: match[1].trim().replace(/_/g, ' '),
      description: match[2].trim(),
      module: doc.name,
    } : null;
  }).filter(Boolean);
}

export function loadModulesForApp(app, { loadDocs = loadAllDocs, findPlan = findSimilarPlan } = {}) {
  try {
    return loadDocs(app.docsDir).map(doc => {
      const url = doc.content.match(/##\s*URL\s*\n(https?:\/\/[^\s]+)/i)?.[1] || '';
      const description = doc.content.match(/##\s*Description\s*\n([\s\S]*?)(?=\n##|$)/i)?.[1]?.trim()?.split('\n')[0] || '';
      const scenarios = parseScenariosFromDoc(doc).map(scenario => {
        const cachedPlan = findPlan(app.id, doc.name, scenario.id);
        return {
          ...scenario,
          cached: !!cachedPlan,
          memorySteps: cachedPlan ? memoryPreviewSteps(cachedPlan) : null,
        };
      });
      return {
        id: doc.name,
        name: doc.name.charAt(0).toUpperCase() + doc.name.slice(1),
        description,
        url,
        scenarios,
        cachedCount: scenarios.filter(scenario => scenario.cached).length,
      };
    });
  } catch {
    return [];
  }
}

