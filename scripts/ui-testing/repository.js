import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { parseScenariosFromDoc } from '../applications/module-catalog.js';
import { validatePlan } from '../validator.js';

const SCHEMA_VERSION = 1;
const CASE_STATUSES = new Set(['draft', 'verified', 'review_required']);
const SESSION_STATUSES = new Set(['active', 'completed', 'archived']);
const INTAKE_STATUSES = new Set([
  'collecting_context',
  'analyzing',
  'awaiting_answers',
  'generating_cases',
  'reviewing_cases',
  'converting',
  'converted',
  'superseded',
  'failed',
]);
const TERMINAL_INTAKE_STATUSES = new Set(['converted', 'superseded']);

function safeId(value, fallback = 'item') {
  return String(value || fallback).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

function titleCase(value) {
  return String(value || '').replace(/[-_]/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}

function now() {
  return new Date().toISOString();
}

function clone(value) {
  return structuredClone(value);
}

function emptyAnalysis() {
  return {
    id: null,
    status: 'not_started',
    inputHash: null,
    analyzedAt: null,
    sourceSummaries: [],
    gaps: [],
    riskCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    proposedCases: [],
    proposalStatus: null,
    approvedAt: null,
    error: null,
  };
}

function normalizeSession(session) {
  if (!session) return null;
  const draftCases = Array.isArray(session.draftCases) ? session.draftCases.map(normalizeDraftCase) : [];
  const storedAnalysis = session.analysis || {};
  const analysis = { ...emptyAnalysis(), ...storedAnalysis };
  analysis.proposedCases = Array.isArray(storedAnalysis.proposedCases)
    ? storedAnalysis.proposedCases.map(normalizeDraftCase)
    : analysis.status === 'ready' ? draftCases : [];
  analysis.proposalStatus = storedAnalysis.proposalStatus
    || (analysis.status === 'ready' && draftCases.length ? 'approved' : null);
  return {
    ...session,
    analysis,
    analysisStatus: session.analysisStatus || 'not_started',
    clarificationQuestions: Array.isArray(session.clarificationQuestions) ? session.clarificationQuestions : [],
    artifactIds: Array.isArray(session.artifactIds) ? session.artifactIds : [],
    conversation: Array.isArray(session.conversation) ? session.conversation : [],
    draftCases,
    caseRevision: Number(session.caseRevision) || 0,
    pendingCaseInstruction: session.pendingCaseInstruction || null,
    caseChangeHistory: Array.isArray(session.caseChangeHistory) ? session.caseChangeHistory.slice(-10) : [],
  };
}

function normalizeIntake(intake) {
  if (!intake) return null;
  const storedAnalysis = intake.analysis || {};
  const analysis = { ...emptyAnalysis(), ...storedAnalysis };
  analysis.proposedCases = Array.isArray(storedAnalysis.proposedCases)
    ? storedAnalysis.proposedCases.map(normalizeDraftCase)
    : [];
  return {
    ...intake,
    status: INTAKE_STATUSES.has(intake.status) ? intake.status : 'collecting_context',
    title: String(intake.title || '').trim(),
    goal: String(intake.goal || '').trim(),
    featureTarget: intake.featureTarget || { mode: 'new', name: '' },
    artifactIds: Array.isArray(intake.artifactIds) ? intake.artifactIds : [],
    conversation: Array.isArray(intake.conversation) ? intake.conversation : [],
    analysis,
    proposedCases: Array.isArray(intake.proposedCases)
      ? intake.proposedCases.map(normalizeDraftCase)
      : analysis.proposedCases,
    proposalRevision: Number(intake.proposalRevision) || 0,
    selectedCaseIds: Array.isArray(intake.selectedCaseIds) ? intake.selectedCaseIds.map(String) : [],
    caseChangeHistory: Array.isArray(intake.caseChangeHistory) ? intake.caseChangeHistory.slice(-10) : [],
    pendingCaseInstruction: intake.pendingCaseInstruction || null,
    activeQuestionGapId: intake.activeQuestionGapId || null,
    convertedSessionId: intake.convertedSessionId || null,
    supersededAt: intake.supersededAt || null,
    supersededReason: intake.supersededReason || null,
  };
}

function withoutTargetUrl(value) {
  if (!value) return value;
  const result = clone(value);
  delete result.targetUrl;
  return result;
}

export function definitionHash(testCase) {
  const definition = {
    objective: testCase.objective || '',
    preconditions: testCase.preconditions || [],
    expectedResults: testCase.expectedResults || [],
    featureId: testCase.featureId || '',
  };
  return crypto.createHash('sha256').update(JSON.stringify(definition)).digest('hex');
}

function defaultDocument(kind) {
  return { schemaVersion: SCHEMA_VERSION, [kind]: [] };
}

function normalizeDraftCase(input, index = 0) {
  const title = String(input.title || input.name || `Scenario ${index + 1}`).trim();
  return {
    id: safeId(input.id || title, `scenario_${index + 1}`),
    title,
    objective: String(input.objective || input.description || '').trim(),
    preconditions: Array.isArray(input.preconditions) ? input.preconditions.map(String).filter(Boolean) : [],
    expectedResults: Array.isArray(input.expectedResults) ? input.expectedResults.map(String).filter(Boolean) : [],
    dependencies: Array.isArray(input.dependencies) ? input.dependencies.map(String).filter(Boolean) : [],
    priority: ['low', 'medium', 'high', 'critical'].includes(input.priority) ? input.priority : 'medium',
    selected: input.selected !== false,
  };
}

export function cachedPlanIsUsable(cached, expectedHash = null) {
  if (!cached?.steps?.length) return false;
  if (expectedHash && cached.definitionHash && cached.definitionHash !== expectedHash) return false;
  try {
    validatePlan(structuredClone({ ...cached, module: cached.module || 'feature', scenario: cached.scenario || 'scenario' }));
    return true;
  } catch {
    return false;
  }
}

export function createUiTestRepository({ root = process.cwd() } = {}) {
  const baseDir = path.join(root, 'data', 'ui-testing');

  function appDir(appId) {
    return path.join(baseDir, safeId(appId, 'testapp'));
  }

  function documentPath(appId, kind) {
    return path.join(appDir(appId), `${kind}.json`);
  }

  function readDocument(appId, kind) {
    const file = documentPath(appId, kind);
    if (!fs.existsSync(file)) return defaultDocument(kind);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { ...defaultDocument(kind), ...parsed, [kind]: Array.isArray(parsed[kind]) ? parsed[kind] : [] };
    } catch {
      return defaultDocument(kind);
    }
  }

  function writeDocument(appId, kind, value) {
    const dir = appDir(appId);
    fs.mkdirSync(dir, { recursive: true });
    const file = documentPath(appId, kind);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ ...value, schemaVersion: SCHEMA_VERSION }, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  function migrateApplication(app, docs, getCachedPlan) {
    const library = readDocument(app.id, 'library');
    library.features ||= [];
    library.testCases ||= [];
    let changed = false;

    for (const doc of docs) {
      const featureId = safeId(doc.name);
      if (!library.features.some(feature => feature.id === featureId)) {
        const description = doc.content.match(/##\s*Description\s*\n([\s\S]*?)(?=\n##|$)/i)?.[1]?.trim()?.split('\n')[0] || '';
        library.features.push({
          id: featureId,
          appId: app.id,
          name: titleCase(doc.name),
          description,
          sourceReferences: [{ type: 'markdown', path: doc.path || `${doc.name}.md` }],
          createdAt: now(),
          updatedAt: now(),
        });
        changed = true;
      }

      for (const scenario of parseScenariosFromDoc(doc)) {
        const id = `${featureId}__${safeId(scenario.id)}`;
        const cached = getCachedPlan?.(app.id, scenario.module, scenario.id) || null;
        const existing = library.testCases.find(testCase => testCase.id === id);
        if (!existing) {
          const testCase = {
            id,
            appId: app.id,
            type: 'ui',
            featureId,
            scenarioId: scenario.id,
            title: titleCase(scenario.name),
            objective: scenario.description,
            preconditions: [],
            expectedResults: [scenario.description],
            dependencies: [],
            origin: 'imported',
            status: 'draft',
            version: 1,
            stepReadiness: cachedPlanIsUsable(cached) ? 'ready' : 'needs_preparation',
            definitionHash: '',
            lastResult: null,
            lastRunAt: null,
            createdAt: now(),
            updatedAt: now(),
          };
          testCase.definitionHash = definitionHash(testCase);
          library.testCases.push(testCase);
          changed = true;
        } else {
          if (!existing.type) {
            existing.type = 'ui';
            changed = true;
          }
          const readiness = cachedPlanIsUsable(cached, existing.definitionHash) ? 'ready' : 'needs_preparation';
          if (existing.stepReadiness !== readiness) {
            existing.stepReadiness = readiness;
            existing.updatedAt = now();
            changed = true;
          }
        }
      }
    }

    for (const testCase of library.testCases) {
      if (testCase.type) continue;
      testCase.type = 'ui';
      testCase.updatedAt = now();
      changed = true;
    }

    if (changed) writeDocument(app.id, 'library', library);
    return getLibrary(app.id);
  }

  function getLibrary(appId) {
    const library = readDocument(appId, 'library');
    return clone({ features: library.features || [], testCases: library.testCases || [] });
  }

  function getTestCase(appId, testCaseId) {
    return getLibrary(appId).testCases.find(testCase => testCase.id === testCaseId) || null;
  }

  function resolvePlanCases(testCases, selectedIds) {
    const byId = new Map(testCases.map(testCase => [testCase.id, testCase]));
    const selected = new Set(selectedIds);
    const autoAdded = new Set();
    const visitDependencies = id => {
      const testCase = byId.get(id);
      if (!testCase) throw new Error(`Unknown test case: ${id}`);
      for (const dependencyId of testCase.dependencies || []) {
        if (!byId.has(dependencyId)) throw new Error(`Missing dependency ${dependencyId} required by ${id}.`);
        if (!selected.has(dependencyId)) {
          selected.add(dependencyId);
          autoAdded.add(dependencyId);
          visitDependencies(dependencyId);
        }
      }
    };
    [...selected].forEach(visitDependencies);

    const ordered = [];
    const visiting = new Set();
    const visited = new Set();
    const visit = id => {
      if (visited.has(id)) return;
      if (visiting.has(id)) throw new Error(`Circular test dependency involving ${id}.`);
      visiting.add(id);
      const testCase = byId.get(id);
      for (const dependencyId of testCase.dependencies || []) if (selected.has(dependencyId)) visit(dependencyId);
      visiting.delete(id);
      visited.add(id);
      ordered.push({ ...testCase, autoAdded: autoAdded.has(id) });
    };
    [...selected].forEach(visit);
    return ordered;
  }

  function createPlan(appId, input, getCachedPlan) {
    const selectedIds = [...new Set((input.testCaseIds || []).map(String))];
    if (!selectedIds.length) throw new Error('Select at least one test case.');
    const library = getLibrary(appId);
    const cases = resolvePlanCases(library.testCases, selectedIds);
    const createdAt = now();
    const items = cases.map((testCase, index) => {
      const cached = getCachedPlan?.(appId, testCase.featureId, testCase.scenarioId) || null;
      const cacheMatches = cachedPlanIsUsable(cached, testCase.definitionHash);
      return {
        order: index,
        testCaseId: testCase.id,
        version: testCase.version,
        definitionHash: testCase.definitionHash,
        featureId: testCase.featureId,
        scenarioId: testCase.scenarioId,
        title: testCase.title,
        objective: testCase.objective,
        status: testCase.status,
        autoAdded: !!testCase.autoAdded,
        steps: cacheMatches ? cached.steps : [],
      };
    });
    const commonFeature = new Set(items.map(item => item.featureId)).size === 1 ? titleCase(items[0].featureId) : null;
    const generatedName = items.length === 1
      ? items[0].title
      : commonFeature ? `${commonFeature} regression: ${items.length} tests` : `Cross-feature plan: ${items.length} tests`;
    const plan = {
      id: crypto.randomUUID(),
      appId,
      name: String(input.name || generatedName).trim(),
      source: input.source || 'library_selection',
      featureSessionId: input.featureSessionId || null,
      status: items.every(item => item.steps.length) ? 'ready' : 'draft',
      preparationStatus: items.every(item => item.steps.length) ? 'ready' : 'needs_preparation',
      containsDrafts: items.some(item => item.status !== 'verified'),
      items,
      createdAt,
      updatedAt: createdAt,
    };
    const plans = readDocument(appId, 'plans');
    plans.plans.push(plan);
    writeDocument(appId, 'plans', plans);
    return clone(plan);
  }

  function createSessionPlan(appId, sessionId, input = {}) {
    const session = getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const selectedIds = new Set((input.draftCaseIds || []).map(String));
    const selected = session.draftCases.filter(draftCase => selectedIds.has(draftCase.id));
    if (!selected.length) throw new Error('Select at least one draft case.');
    const createdAt = now();
    const featureId = session.featureTarget?.id || safeId(session.featureTarget?.name || session.title);
    const plan = {
      id: crypto.randomUUID(),
      appId,
      name: String(input.name || `${session.title} plan`).trim(),
      source: 'feature_session',
      featureSessionId: session.id,
      status: 'draft',
      preparationStatus: 'needs_preparation',
      containsDrafts: true,
      items: selected.map((draftCase, index) => ({
        order: index,
        testCaseId: null,
        draftCaseId: draftCase.id,
        version: 1,
        definitionHash: crypto.createHash('sha256').update(JSON.stringify(draftCase)).digest('hex'),
        featureId,
        scenarioId: draftCase.id,
        title: draftCase.title,
        objective: draftCase.objective,
        status: 'session_draft',
        autoAdded: false,
        steps: [],
      })),
      createdAt,
      updatedAt: createdAt,
    };
    const plans = readDocument(appId, 'plans');
    plans.plans.push(plan);
    writeDocument(appId, 'plans', plans);
    updateSession(appId, sessionId, { planId: plan.id });
    return clone(plan);
  }

  function getPlan(appId, planId) {
    return withoutTargetUrl(readDocument(appId, 'plans').plans.find(plan => plan.id === planId) || null);
  }

  function updatePlan(appId, planId, changes) {
    const plans = readDocument(appId, 'plans');
    const plan = plans.plans.find(item => item.id === planId);
    if (!plan) throw new Error('Plan not found.');
    if (changes.items) plan.items = changes.items;
    if (changes.status) plan.status = changes.status;
    if (changes.preparationStatus) plan.preparationStatus = changes.preparationStatus;
    if (changes.name) plan.name = String(changes.name).trim();
    plan.updatedAt = now();
    writeDocument(appId, 'plans', plans);
    return withoutTargetUrl(plan);
  }

  function reorderPlan(appId, planId, orderedIds) {
    const plan = getPlan(appId, planId);
    if (!plan) throw new Error('Plan not found.');
    const byId = new Map(plan.items.map(item => [item.testCaseId || item.draftCaseId, item]));
    if (orderedIds.length !== plan.items.length || orderedIds.some(id => !byId.has(id))) throw new Error('Plan order must include every selected test case once.');
    const positions = new Map(orderedIds.map((id, index) => [id, index]));
    const library = getLibrary(appId);
    const cases = new Map(library.testCases.map(item => [item.id, item]));
    for (const id of orderedIds) {
      for (const dependency of cases.get(id)?.dependencies || []) {
        if (positions.has(dependency) && positions.get(dependency) > positions.get(id)) throw new Error(`${dependency} must run before ${id}.`);
      }
    }
    return updatePlan(appId, planId, { items: orderedIds.map((id, index) => ({ ...byId.get(id), order: index })) });
  }

  function createSession(appId, input) {
    const title = String(input.title || '').trim();
    const goal = String(input.goal || '').trim();
    const isDraft = input.draft === true;
    if (!isDraft && (!title || !goal)) throw new Error('Session title and testing goal are required.');
    const sessions = readDocument(appId, 'sessions');
    const createdAt = now();
    const session = {
      id: crypto.randomUUID(),
      appId,
      title: title || 'Untitled feature session',
      goal,
      featureTarget: input.featureId ? { mode: 'existing', id: safeId(input.featureId) } : { mode: 'new', name: String(input.featureName || title).trim() },
      type: 'feature',
      status: 'active',
      analysisStatus: 'not_started',
      clarificationQuestions: [],
      analysis: emptyAnalysis(),
      artifactIds: [],
      conversation: [],
      draftCases: [],
      caseRevision: 0,
      pendingCaseInstruction: null,
      caseChangeHistory: [],
      planId: null,
      runIds: [],
      promotedDraftCaseIds: [],
      createdAt,
      updatedAt: createdAt,
    };
    sessions.sessions.unshift(session);
    writeDocument(appId, 'sessions', sessions);
    return clone(session);
  }

  function createIntake(appId) {
    const intakes = readDocument(appId, 'intakes');
    const createdAt = now();
    const intake = {
      id: crypto.randomUUID(),
      appId,
      status: 'collecting_context',
      title: '',
      goal: '',
      featureTarget: { mode: 'new', name: '' },
      artifactIds: [],
      conversation: [],
      analysis: emptyAnalysis(),
      proposedCases: [],
      proposalRevision: 0,
      selectedCaseIds: [],
      caseChangeHistory: [],
      pendingCaseInstruction: null,
      activeQuestionGapId: null,
      convertedSessionId: null,
      supersededAt: null,
      supersededReason: null,
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };
    intakes.intakes.unshift(intake);
    writeDocument(appId, 'intakes', intakes);
    return clone(intake);
  }

  function getIntake(appId, intakeId) {
    return normalizeIntake(readDocument(appId, 'intakes').intakes.find(intake => intake.id === intakeId) || null);
  }

  function intakeExpired(intake) {
    return !!intake?.expiresAt && Date.parse(intake.expiresAt) <= Date.now();
  }

  function assertIntakeMutable(appId, intakeId) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (intakeExpired(intake)) throw new Error('This Test Design intake has expired.');
    if (TERMINAL_INTAKE_STATUSES.has(intake.status)) {
      throw new Error(`This Test Design intake is ${intake.status} and can no longer be changed.`);
    }
    if (intake.status === 'converting') throw new Error('This Test Design is already being created.');
    return intake;
  }

  function updateIntake(appId, intakeId, changes = {}, { allowTerminal = false } = {}) {
    const intakes = readDocument(appId, 'intakes');
    const intake = intakes.intakes.find(item => item.id === intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (!allowTerminal) {
      if (intakeExpired(intake)) throw new Error('This Test Design intake has expired.');
      if (TERMINAL_INTAKE_STATUSES.has(intake.status) || intake.status === 'converting') {
        throw new Error(`This Test Design intake is ${intake.status} and can no longer be changed.`);
      }
    }
    if (changes.status !== undefined && !INTAKE_STATUSES.has(changes.status)) throw new Error('Invalid Test Design intake status.');
    if (changes.title !== undefined) intake.title = String(changes.title).trim().slice(0, 100);
    if (changes.goal !== undefined) intake.goal = String(changes.goal).trim().slice(0, 2000);
    if (changes.featureId !== undefined || changes.featureName !== undefined) {
      intake.featureTarget = changes.featureId
        ? { mode: 'existing', id: safeId(changes.featureId) }
        : { mode: 'new', name: String(changes.featureName || intake.title).trim().slice(0, 80) };
    }
    for (const key of [
      'status', 'artifactIds', 'conversation', 'expiresAt', 'analysis', 'proposedCases', 'proposalRevision',
      'selectedCaseIds', 'caseChangeHistory', 'pendingCaseInstruction', 'activeQuestionGapId',
      'convertedSessionId', 'supersededAt', 'supersededReason',
    ]) {
      if (changes[key] !== undefined) intake[key] = clone(changes[key]);
    }
    intake.updatedAt = now();
    writeDocument(appId, 'intakes', intakes);
    return clone(normalizeIntake(intake));
  }

  function addIntakeConversation(appId, intakeId, role, input) {
    const intake = assertIntakeMutable(appId, intakeId);
    const message = typeof input === 'object' && input
      ? {
          id: input.id || crypto.randomUUID(),
          role,
          text: String(input.text || '').slice(0, 4000),
          kind: input.kind || 'text',
          structured: input.structured ? clone(input.structured) : undefined,
          at: input.at || now(),
        }
      : { id: crypto.randomUUID(), role, text: String(input).slice(0, 4000), kind: 'text', at: now() };
    return updateIntake(appId, intakeId, {
      conversation: [...intake.conversation, message].slice(-100),
    });
  }

  function supersedeIntake(appId, intakeId, reason = 'context_changed') {
    const intake = getIntake(appId, intakeId);
    if (!intake) return null;
    if (intake.status === 'converted' || intake.status === 'superseded') return intake;
    return updateIntake(appId, intakeId, {
      status: 'superseded',
      supersededAt: now(),
      supersededReason: String(reason || 'context_changed').slice(0, 80),
      activeQuestionGapId: null,
    }, { allowTerminal: true });
  }

  function deleteIntake(appId, intakeId, { preserveArtifacts = false } = {}) {
    const intakes = readDocument(appId, 'intakes');
    const before = intakes.intakes.length;
    intakes.intakes = intakes.intakes.filter(intake => intake.id !== intakeId);
    if (intakes.intakes.length === before) return false;
    writeDocument(appId, 'intakes', intakes);
    if (!preserveArtifacts) {
      const artifacts = readDocument(appId, 'artifacts');
      artifacts.artifacts = artifacts.artifacts.filter(artifact => artifact.sessionId !== intakeId);
      writeDocument(appId, 'artifacts', artifacts);
      const artifactDir = path.resolve(appDir(appId), 'artifacts', safeId(intakeId));
      const artifactRoot = path.resolve(appDir(appId), 'artifacts');
      if (artifactDir.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(artifactDir)) {
        fs.rmSync(artifactDir, { recursive: true, force: true });
      }
    }
    return true;
  }

  function convertIntake(appId, intakeId) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (intake.status === 'converted' && intake.convertedSessionId) {
      const existing = getSession(appId, intake.convertedSessionId);
      if (existing) return existing;
    }
    if (intake.analysis?.proposalStatus !== 'approved' || !intake.proposedCases.length) {
      throw new Error('Finalize and approve the proposed test cases before creating the Test Design.');
    }
    if (intake.title.length < 4 || intake.goal.length < 12) {
      throw new Error('A meaningful title and testing goal are required before creating the test design.');
    }
    updateIntake(appId, intakeId, { status: 'converting' }, { allowTerminal: true });
    const input = {
      title: intake.title,
      goal: intake.goal,
      ...(intake.featureTarget?.mode === 'existing'
        ? { featureId: intake.featureTarget.id }
        : { featureName: intake.featureTarget?.name || intake.title }),
    };
    let session = null;
    const artifactSnapshot = readDocument(appId, 'artifacts');
    const artifactRoot = path.resolve(appDir(appId), 'artifacts');
    const oldDir = path.resolve(artifactRoot, safeId(intakeId));
    let newDir = null;
    try {
      session = createSession(appId, input);
      const artifacts = readDocument(appId, 'artifacts');
      const ownedArtifacts = artifacts.artifacts.filter(artifact => artifact.sessionId === intakeId);
      newDir = path.resolve(artifactRoot, safeId(session.id));
      if (oldDir.startsWith(`${artifactRoot}${path.sep}`) && newDir.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(oldDir)) {
        fs.renameSync(oldDir, newDir);
      }
      const oldPrefix = path.join('artifacts', safeId(intakeId));
      const newPrefix = path.join('artifacts', safeId(session.id));
      for (const artifact of ownedArtifacts) {
        artifact.sessionId = session.id;
        if (artifact.storagePath) artifact.storagePath = artifact.storagePath.replace(oldPrefix, newPrefix);
        if (artifact.extractedTextPath) artifact.extractedTextPath = artifact.extractedTextPath.replace(oldPrefix, newPrefix);
      }
      if (ownedArtifacts.length) writeDocument(appId, 'artifacts', artifacts);
      session = updateSession(appId, session.id, {
        artifactIds: ownedArtifacts.map(artifact => artifact.id),
        conversation: intake.conversation,
        analysis: intake.analysis,
        analysisStatus: 'ready',
        draftCases: intake.proposedCases,
        caseRevision: intake.proposalRevision,
      });
      updateIntake(appId, intakeId, {
        status: 'converted',
        convertedSessionId: session.id,
        activeQuestionGapId: null,
      }, { allowTerminal: true });
      return session;
    } catch (error) {
      if (session) {
        try {
          if (newDir?.startsWith(`${artifactRoot}${path.sep}`)
            && oldDir.startsWith(`${artifactRoot}${path.sep}`)
            && fs.existsSync(newDir)
            && !fs.existsSync(oldDir)) {
            fs.renameSync(newDir, oldDir);
          }
        } catch {}
        writeDocument(appId, 'artifacts', artifactSnapshot);
        deleteSession(appId, session.id);
        writeDocument(appId, 'artifacts', artifactSnapshot);
      }
      updateIntake(appId, intakeId, { status: 'failed' }, { allowTerminal: true });
      throw error;
    }
  }

  function approveIntake(appId, intakeId, input = {}) {
    const intake = getIntake(appId, intakeId);
    if (!intake) throw new Error('Test design intake not found.');
    if (intake.status === 'converted' && intake.convertedSessionId) return convertIntake(appId, intakeId);
    assertIntakeMutable(appId, intakeId);
    if (intake.status !== 'reviewing_cases' || intake.analysis?.status !== 'ready') {
      throw new Error('Review the latest proposed test cases before creating the Test Design.');
    }
    if (input.analysisId !== intake.analysis.id) throw new Error('These proposed cases are no longer current.');
    if (Number(input.proposalRevision) !== intake.proposalRevision) throw new Error('The proposed cases changed. Review the latest revision before approval.');
    const requestedIds = Array.isArray(input.caseIds) && input.caseIds.length
      ? input.caseIds.map(String)
      : intake.selectedCaseIds;
    const selectedIds = new Set(requestedIds);
    const selectedCases = intake.proposedCases.filter(testCase => selectedIds.has(testCase.id));
    if (!selectedCases.length) throw new Error('Select at least one proposed test case.');
    if (selectedCases.length !== selectedIds.size) throw new Error('One or more selected test cases are stale.');
    const approvedAt = now();
    const approvedAnalysis = {
      ...intake.analysis,
      proposedCases: selectedCases,
      riskCounts: Object.fromEntries(['critical', 'high', 'medium', 'low'].map(priority => [
        priority,
        selectedCases.filter(testCase => testCase.priority === priority).length,
      ])),
      proposalStatus: 'approved',
      approvedAt,
    };
    updateIntake(appId, intakeId, {
      analysis: approvedAnalysis,
      proposedCases: selectedCases,
      selectedCaseIds: selectedCases.map(testCase => testCase.id),
    });
    return convertIntake(appId, intakeId);
  }

  function listSessions(appId, status = null) {
    const sessions = readDocument(appId, 'sessions').sessions.map(normalizeSession);
    return (status ? sessions.filter(session => session.status === status) : sessions).map(withoutTargetUrl);
  }

  function deleteSession(appId, sessionId) {
    const sessions = readDocument(appId, 'sessions');
    const before = sessions.sessions.length;
    sessions.sessions = sessions.sessions.filter(session => session.id !== sessionId);
    if (sessions.sessions.length === before) return false;
    writeDocument(appId, 'sessions', sessions);

    const artifacts = readDocument(appId, 'artifacts');
    artifacts.artifacts = artifacts.artifacts.filter(artifact => artifact.sessionId !== sessionId);
    writeDocument(appId, 'artifacts', artifacts);
    const plans = readDocument(appId, 'plans');
    plans.plans = plans.plans.filter(plan => plan.featureSessionId !== sessionId);
    writeDocument(appId, 'plans', plans);
    const runs = readDocument(appId, 'runs');
    runs.runs = runs.runs.filter(run => run.featureSessionId !== sessionId);
    writeDocument(appId, 'runs', runs);

    const artifactDir = path.resolve(appDir(appId), 'artifacts', safeId(sessionId));
    const appArtifactRoot = path.resolve(appDir(appId), 'artifacts');
    if (artifactDir.startsWith(`${appArtifactRoot}${path.sep}`) && fs.existsSync(artifactDir)) fs.rmSync(artifactDir, { recursive: true, force: true });
    return true;
  }

  function getSession(appId, sessionId) {
    return withoutTargetUrl(normalizeSession(readDocument(appId, 'sessions').sessions.find(session => session.id === sessionId) || null));
  }

  function updateSession(appId, sessionId, changes) {
    const sessions = readDocument(appId, 'sessions');
    const session = sessions.sessions.find(item => item.id === sessionId);
    if (!session) throw new Error('Feature test session not found.');
    if (changes.status && !SESSION_STATUSES.has(changes.status)) throw new Error('Invalid session status.');
    if (changes.title !== undefined) {
      const title = String(changes.title).trim();
      if (!title) throw new Error('Session title is required.');
      session.title = title.slice(0, 100);
    }
    if (changes.goal !== undefined) session.goal = String(changes.goal).trim().slice(0, 2000);
    delete session.targetUrl;
    if (changes.featureId !== undefined || changes.featureName !== undefined) {
      session.featureTarget = changes.featureId
        ? { mode: 'existing', id: safeId(changes.featureId) }
        : { mode: 'new', name: String(changes.featureName || session.title).trim().slice(0, 80) };
    }
    const contextChanged = changes.title !== undefined || changes.goal !== undefined || changes.featureId !== undefined || changes.featureName !== undefined;
    const allowed = [
      'status', 'analysisStatus', 'clarificationQuestions', 'analysis', 'draftCases', 'planId', 'runIds',
      'promotedDraftCaseIds', 'artifactIds', 'conversation', 'caseRevision', 'pendingCaseInstruction', 'caseChangeHistory',
    ];
    for (const key of allowed) if (changes[key] !== undefined) session[key] = changes[key];
    if (contextChanged && changes.analysis === undefined) {
      session.analysis = emptyAnalysis();
      session.analysisStatus = 'not_started';
      session.clarificationQuestions = [];
      session.planId = null;
    }
    session.updatedAt = now();
    writeDocument(appId, 'sessions', sessions);
    return clone(session);
  }

  function addConversation(appId, sessionId, role, input) {
    const session = getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const message = typeof input === 'object' && input
      ? {
          id: input.id || crypto.randomUUID(),
          role,
          text: String(input.text || '').slice(0, 4000),
          kind: input.kind || 'text',
          structured: input.structured ? clone(input.structured) : undefined,
          actions: Array.isArray(input.actions) ? clone(input.actions).slice(0, 5) : undefined,
          at: input.at || now(),
        }
      : { id: crypto.randomUUID(), role, text: String(input).slice(0, 4000), kind: 'text', at: now() };
    const conversation = [...session.conversation, message].slice(-100);
    return updateSession(appId, sessionId, {
      conversation,
      ...(input?.invalidateAnalysis ? {
        analysis: emptyAnalysis(),
        analysisStatus: 'not_started',
        clarificationQuestions: [],
        planId: null,
      } : {}),
    });
  }

  function addArtifact(appId, sessionId, artifact) {
    const artifacts = readDocument(appId, 'artifacts');
    artifacts.artifacts.push(artifact);
    writeDocument(appId, 'artifacts', artifacts);
    const session = getSession(appId, sessionId);
    if (session) {
      updateSession(appId, sessionId, {
        artifactIds: [...session.artifactIds, artifact.id],
        analysisStatus: 'not_started',
        clarificationQuestions: [],
        analysis: emptyAnalysis(),
        planId: null,
      });
    } else {
      const intake = getIntake(appId, sessionId);
      if (!intake) throw new Error('Artifact owner not found.');
      updateIntake(appId, sessionId, {
        artifactIds: [...intake.artifactIds, artifact.id],
        status: 'collecting_context',
        analysis: emptyAnalysis(),
        proposedCases: [],
        selectedCaseIds: [],
        activeQuestionGapId: null,
      });
    }
    return clone(artifact);
  }

  function listArtifacts(appId, sessionId) {
    return clone(readDocument(appId, 'artifacts').artifacts.filter(artifact => artifact.sessionId === sessionId));
  }

  function removeArtifact(appId, sessionId, artifactId) {
    const session = getSession(appId, sessionId);
    const intake = session ? null : getIntake(appId, sessionId);
    if (!session && !intake) throw new Error('Artifact owner not found.');
    const artifacts = readDocument(appId, 'artifacts');
    const artifact = artifacts.artifacts.find(item => item.id === artifactId && item.sessionId === sessionId);
    if (!artifact) return null;

    artifacts.artifacts = artifacts.artifacts.filter(item => item.id !== artifact.id);
    writeDocument(appId, 'artifacts', artifacts);
    if (session) {
      updateSession(appId, sessionId, {
        artifactIds: session.artifactIds.filter(id => id !== artifact.id),
        analysisStatus: 'not_started',
        clarificationQuestions: [],
        analysis: emptyAnalysis(),
        planId: null,
      });
    } else {
      updateIntake(appId, sessionId, {
        artifactIds: intake.artifactIds.filter(id => id !== artifact.id),
        status: 'collecting_context',
        analysis: emptyAnalysis(),
        proposedCases: [],
        selectedCaseIds: [],
        activeQuestionGapId: null,
      });
    }

    const artifactRoot = path.resolve(appDir(appId), 'artifacts');
    const storageDir = path.resolve(artifactRoot, safeId(sessionId), safeId(artifact.id));
    if (storageDir.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(storageDir)) {
      fs.rmSync(storageDir, { recursive: true, force: true });
    }
    return clone(artifact);
  }

  function setDraftCases(appId, sessionId, draftCases, analysisStatus = 'ready') {
    return updateSession(appId, sessionId, {
      draftCases: draftCases.map(normalizeDraftCase),
      analysisStatus,
      clarificationQuestions: [],
    });
  }

  function promoteDraftCases(appId, sessionId, input) {
    const session = getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const selectedIds = new Set((input.draftCaseIds || []).map(String));
    if (!selectedIds.size) throw new Error('Select at least one draft case to promote.');
    const selected = session.draftCases.filter(draftCase => selectedIds.has(draftCase.id));
    if (!selected.length) throw new Error('No matching draft cases found.');

    const library = readDocument(appId, 'library');
    library.features ||= [];
    library.testCases ||= [];
    let featureId = input.featureId ? safeId(input.featureId) : safeId(input.featureName || session.featureTarget?.name || session.title);
    let feature = library.features.find(item => item.id === featureId);
    if (!feature) {
      feature = {
        id: featureId,
        appId,
        name: titleCase(input.featureName || session.featureTarget?.name || featureId),
        description: session.goal,
        sourceReferences: session.artifactIds.map(id => ({ type: 'session_artifact', id })),
        createdAt: now(),
        updatedAt: now(),
      };
      library.features.push(feature);
    }

    const promoted = selected.map((draftCase, index) => {
      const scenarioId = safeId(draftCase.id || draftCase.title, `scenario_${index + 1}`);
      let id = `${featureId}__${scenarioId}`;
      if (library.testCases.some(item => item.id === id)) id = `${id}_${Date.now()}_${index + 1}`;
      const alreadyPromoted = library.testCases.find(item => item.sourceSessionId === sessionId && item.sourceDraftCaseId === draftCase.id);
      if (alreadyPromoted) return alreadyPromoted;
      const testCase = {
        id,
        appId,
        type: 'ui',
        featureId,
        scenarioId: id.slice(featureId.length + 2),
        title: draftCase.title,
        objective: draftCase.objective,
        preconditions: draftCase.preconditions,
        expectedResults: draftCase.expectedResults,
        dependencies: [],
        origin: 'feature_session',
        sourceSessionId: sessionId,
        sourceDraftCaseId: draftCase.id,
        status: 'draft',
        version: 1,
        stepReadiness: 'needs_preparation',
        definitionHash: '',
        lastResult: null,
        lastRunAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      testCase.definitionHash = definitionHash(testCase);
      library.testCases.push(testCase);
      return testCase;
    });
    writeDocument(appId, 'library', library);
    const updatedSession = updateSession(appId, sessionId, {
      promotedDraftCaseIds: [...new Set([...(session.promotedDraftCaseIds || []), ...selected.map(testCase => testCase.id)])],
    });
    return clone({ feature, testCases: promoted, session: updatedSession });
  }

  function recordRun(appId, input) {
    const runs = readDocument(appId, 'runs');
    const run = { id: input.id || crypto.randomUUID(), appId, ...input, createdAt: input.createdAt || now() };
    runs.runs.unshift(run);
    writeDocument(appId, 'runs', runs);
    return clone(run);
  }

  function listRuns(appId, filters = {}) {
    const query = String(filters.query || '').trim().toLowerCase();
    const status = String(filters.status || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
    const runs = readDocument(appId, 'runs').runs.filter(run => {
      const matchesStatus = !status || status === 'all' || String(run.status || '').toLowerCase() === status;
      const searchable = [
        run.planName,
        run.planId,
        ...(run.results || []).flatMap(result => [result.scenarioName, result.scenarioId, result.featureName, result.featureId]),
      ].filter(Boolean).join(' ').toLowerCase();
      return matchesStatus && (!query || searchable.includes(query));
    });
    return clone(runs.slice(0, limit));
  }

  function getRun(appId, runId) {
    return clone(readDocument(appId, 'runs').runs.find(run => run.id === runId) || null);
  }

  function recordTestCaseResult(appId, testCaseId, input) {
    const library = readDocument(appId, 'library');
    const testCase = library.testCases.find(item => item.id === testCaseId);
    if (!testCase) return null;
    const passed = ['success', 'pass', 'passed'].includes(String(input.status).toLowerCase());
    testCase.lastResult = passed ? 'passed' : 'failed';
    testCase.lastRunAt = now();
    if (passed && input.healCount > 0) testCase.status = 'review_required';
    else if (passed) testCase.status = 'verified';
    else testCase.status = 'draft';
    testCase.pendingHealedSteps = input.healCount > 0 ? input.healedSteps || null : null;
    testCase.updatedAt = now();
    writeDocument(appId, 'library', library);
    return clone(testCase);
  }

  function approveHealedSteps(appId, testCaseId) {
    const library = readDocument(appId, 'library');
    const testCase = library.testCases.find(item => item.id === testCaseId);
    if (!testCase || testCase.status !== 'review_required') throw new Error('No healed steps are awaiting review for this test case.');
    const approvedHealedSteps = testCase.pendingHealedSteps;
    testCase.status = 'verified';
    testCase.pendingHealedSteps = null;
    testCase.updatedAt = now();
    writeDocument(appId, 'library', library);
    return clone({ ...testCase, approvedHealedSteps });
  }

  function updateTestCaseReadiness(appId, testCaseId, readiness) {
    const library = readDocument(appId, 'library');
    const testCase = library.testCases.find(item => item.id === testCaseId);
    if (!testCase) return null;
    testCase.stepReadiness = readiness;
    testCase.updatedAt = now();
    writeDocument(appId, 'library', library);
    return clone(testCase);
  }

  return {
    approveHealedSteps,
    approveIntake,
    addArtifact,
    addConversation,
    addIntakeConversation,
    appDir,
    createPlan,
    createSessionPlan,
    deleteSession,
    createSession,
    createIntake,
    convertIntake,
    deleteIntake,
    getLibrary,
    getPlan,
    getRun,
    getSession,
    getIntake,
    getTestCase,
    listArtifacts,
    listRuns,
    listSessions,
    migrateApplication,
    promoteDraftCases,
    recordRun,
    recordTestCaseResult,
    removeArtifact,
    reorderPlan,
    setDraftCases,
    supersedeIntake,
    updatePlan,
    updateSession,
    updateIntake,
    assertIntakeMutable,
    updateTestCaseReadiness,
  };
}

export { CASE_STATUSES, SESSION_STATUSES, INTAKE_STATUSES, emptyAnalysis, normalizeDraftCase, safeId };
