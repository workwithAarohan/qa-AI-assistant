/** Prepare private definition drafts only. Never migrate execution readiness or verification claims. */
export function prepareLegacyLibrary(library, { sourceAppId, sourceDigest }) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(sourceAppId || '')) throw new Error('Supply the source application ID.');
  if (!/^[a-f0-9]{64}$/.test(sourceDigest || '')) throw new Error('Supply the SHA-256 of the original source file.');
  if (!library || !Array.isArray(library.testCases) || !Array.isArray(library.features)) throw new Error('Expected features and testCases arrays.');
  if (library.testCases.length > 5000 || library.features.length > 5000) throw new Error('Library exceeds the 5,000-record preview limit.');
  const features = new Map(library.features.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
  const counts = new Map();
  for (const item of library.testCases) if (item && typeof item.id === 'string') counts.set(item.id, (counts.get(item.id) || 0) + 1);
  const graph = new Map(library.testCases.filter(item => item && typeof item.id === 'string').map(item => [item.id, Array.isArray(item.dependencies) ? item.dependencies : []]));
  const remaining=new Map(), reverse=new Map();
  for(const [id, values] of graph){const dependencies=[...new Set(values.filter(value=>typeof value==='string' && graph.has(value)))];remaining.set(id,dependencies.length);for(const dependency of dependencies){if(!reverse.has(dependency))reverse.set(dependency,[]);reverse.get(dependency).push(id);}}
  const queue=[...remaining].filter(([,count])=>count===0).map(([id])=>id);
  for(let index=0;index<queue.length;index++){for(const parent of reverse.get(queue[index])||[]){remaining.set(parent,remaining.get(parent)-1);if(remaining.get(parent)===0)queue.push(parent);}}
  const cases = library.testCases.map((raw, index) => {
    const item = raw && typeof raw === 'object' ? raw : {}; const issues = [];
    const legacyId = typeof item.id === 'string' ? item.id : `missing-id-${index + 1}`;
    if (typeof item.id !== 'string' || !item.id.trim() || counts.get(item.id) !== 1) issues.push('Missing or duplicate source case ID.');
    if (item.appId && item.appId !== sourceAppId) issues.push('Source application does not match this case.');
    if (String(item.type ?? 'ui').toLowerCase() !== 'ui') issues.push('Only UI definitions are supported by this import.');
    const feature = features.get(item.featureId);
    if (!feature || typeof feature.name !== 'string') issues.push('Feature is missing or unnamed.');
    if (feature?.appId && feature.appId !== sourceAppId) issues.push('Feature belongs to a different source application.');
    const string = (value, max, field) => { if (typeof value !== 'string' || !value.trim() || value.trim().length > max) { issues.push(`Invalid ${field}.`); return ''; } return value.trim(); };
    const list = (value, required, field) => {
      if (value === undefined && !required) return [];
      if (!Array.isArray(value) || value.length > 100 || required && value.length === 0 || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 4000)) { issues.push(`Invalid ${field}.`); return []; }
      return value.map(item => item.trim());
    };
    const dependencies = [...new Set(list(item.dependencies, false, 'dependencies'))];
    if (dependencies.some(id => !graph.has(id) || counts.get(id)!==1)) issues.push('A source dependency is missing.');
    if ((remaining.get(item.id)||0)>0) issues.push('Source dependencies contain a cycle.');
    const reference = `legacy://${sourceAppId}/${encodeURIComponent(legacyId)}?sha256=${sourceDigest}`;
    if (new TextEncoder().encode(reference).length > 2000) issues.push('Source reference is too long.');
    const priority = item.priority ?? 'medium'; if (!['low', 'medium', 'high', 'critical'].includes(priority)) issues.push('Unknown priority.');
    const definition = {
      featureName: string(feature?.name, 120, 'feature name'), title: string(item.title, 200, 'title'), objective: string(item.objective, 4000, 'objective'),
      preconditions: list(item.preconditions, false, 'preconditions'), expectedResults: list(item.expectedResults, true, 'expected results'),
      dependencies: [], priority, sourceReference: reference,
    };
    return { legacyId, definition, unresolvedDependencies: dependencies, importable: issues.length === 0, issues,
      previousState: { status: item.status ?? null, readiness: item.stepReadiness ?? null, version: item.version ?? null, definitionHash: item.definitionHash ?? null } };
  });
  return { schemaVersion: 1, sourceAppId, sourceDigest, cases,
    summary: { total: cases.length, importable: cases.filter(item => item.importable).length, blocked: cases.filter(item => !item.importable).length, dependencyMapping: cases.filter(item => item.unresolvedDependencies.length).length },
    notices: ['Import prepares private drafts only.', 'Source verification, execution results and cached steps are not promoted.', 'Dependencies must be mapped explicitly before review.'] };
}
