import crypto from 'crypto';
import { generate as llm } from '../llm.js';
import { readArtifactText } from './artifact-service.js';
import { buildSourceAnalysis, sourceSummaryForPrompt } from './artifact-analysis.js';
import { createCaseModificationService, looksLikeCaseModification } from './case-modification-service.js';

const MAX_CONTEXT_CHARS = 80_000;
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const GAP_CLASSIFICATIONS = new Set([
  'expected_outcome',
  'business_rule',
  'validation_rule',
  'precondition',
  'test_data',
  'scope',
  'other',
]);

function isolateSourceUrls(text) {
  return String(text || '').replace(/https?:\/\/[^\s`]+/gi, value => {
    try {
      const parsed = new URL(value);
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    } catch {
      return value;
    }
  });
}

function extractJson(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  if (!cleaned) throw new Error('The model returned an empty response.');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('The model did not return structured JSON.');
  return JSON.parse(match[0]);
}

function safeId(value, fallback) {
  return String(value || fallback).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

function normalizeCases(cases) {
  if (!Array.isArray(cases) || !cases.length) throw new Error('At least one test case is required.');
  const ids = new Set();
  return cases.slice(0, 20).map((testCase, index) => {
    const title = String(testCase.title || '').trim();
    const objective = String(testCase.objective || '').trim();
    const expectedResults = Array.isArray(testCase.expectedResults)
      ? testCase.expectedResults.map(String).map(value => value.trim()).filter(Boolean)
      : [];
    const priority = String(testCase.priority || '').toLowerCase();
    if (!title || !objective || !expectedResults.length) {
      throw new Error(`Test case ${index + 1} requires a title, objective, and observable expected result.`);
    }
    if (!PRIORITIES.includes(priority)) {
      throw new Error(`Test case ${index + 1} has invalid risk "${testCase.priority || ''}".`);
    }
    let id = safeId(testCase.id || testCase.title, `scenario_${index + 1}`);
    const base = id;
    let suffix = 2;
    while (ids.has(id)) id = `${base}_${suffix++}`;
    ids.add(id);
    return {
      id,
      title,
      objective,
      preconditions: Array.isArray(testCase.preconditions) ? testCase.preconditions.map(String).map(value => value.trim()).filter(Boolean) : [],
      expectedResults,
      dependencies: Array.isArray(testCase.dependencies) ? testCase.dependencies.map(String).filter(Boolean) : [],
      priority,
      selected: true,
    };
  });
}

function normalizeGapOptions(options, gapIndex) {
  const normalized = (Array.isArray(options) ? options : []).slice(0, 4).map((option, optionIndex) => ({
    id: safeId(option.id || option.label, `option_${gapIndex + 1}_${optionIndex + 1}`),
    label: String(option.label || '').trim(),
    resolution: String(option.resolution || option.value || '').trim(),
  })).filter(option => option.label && option.resolution);
  const unique = new Map(normalized.map(option => [option.id, option]));
  if (unique.size < 2) throw new Error(`Gap ${gapIndex + 1} must provide at least two concrete resolution options.`);
  return [...unique.values()];
}

function normalizeGaps(parsed) {
  const supplied = Array.isArray(parsed.gaps) ? parsed.gaps : [];
  const legacyQuestions = Array.isArray(parsed.clarificationQuestions) ? parsed.clarificationQuestions : [];
  const candidates = supplied.length ? supplied : legacyQuestions.map((question, index) => ({
    id: `clarification_${index + 1}`,
    statement: question,
    impact: 'The expected behavior is not explicit enough to create a reliable test case.',
    classification: 'other',
    blocking: true,
    options: [
      {
        id: 'exclude',
        label: 'Exclude this behavior',
        resolution: 'Exclude this uncertain behavior from the current test design.',
      },
      {
        id: 'documented_only',
        label: 'Use documented behavior only',
        resolution: 'Cover only the behavior explicitly stated in the supplied sources.',
      },
    ],
  }));
  const ids = new Set();
  return candidates.slice(0, 8).map((gap, index) => {
    const id = safeId(gap.id || gap.statement, `gap_${index + 1}`);
    const statement = String(gap.statement || gap.question || '').trim();
    const impact = String(gap.impact || '').trim();
    const classification = String(gap.classification || '').toLowerCase();
    if (!statement || !impact) throw new Error(`Gap ${index + 1} requires a statement and impact.`);
    if (!GAP_CLASSIFICATIONS.has(classification)) {
      throw new Error(`Gap ${index + 1} requires a supported classification.`);
    }
    if (ids.has(id)) throw new Error(`Gap IDs must be unique; "${id}" was repeated.`);
    ids.add(id);
    return {
      id,
      statement,
      impact,
      classification,
      blocking: gap.blocking !== false,
      options: normalizeGapOptions(gap.options, index),
      selectedOptionId: null,
    };
  });
}

function riskCounts(cases) {
  return Object.fromEntries(PRIORITIES.map(priority => [
    priority,
    cases.filter(testCase => testCase.priority === priority).length,
  ]));
}

function compactStructuredAnalysis(analysis, includeCases = false, cases = []) {
  return {
    analysisId: analysis.id,
    sourceSummaries: analysis.sourceSummaries,
    gaps: analysis.gaps,
    riskCounts: analysis.riskCounts,
    proposalStatus: analysis.proposalStatus,
    cases: includeCases ? cases.map(testCase => ({
      id: testCase.id,
      title: testCase.title,
      priority: testCase.priority,
    })) : [],
  };
}

function analysisStatus(status) {
  if (status === 'ready') return 'ready';
  if (status === 'awaiting_gap_resolution') return 'needs_clarification';
  if (status === 'analyzing' || status === 'generating_cases') return 'analyzing';
  return status === 'failed' ? 'failed' : 'not_started';
}

function needsSessionContext(session) {
  return session.title.trim().length < 4
    || /^untitled\b/i.test(session.title)
    || session.goal.trim().length < 12;
}

function looksLikeRequirementContext(text) {
  return /\b(?:must|shall|should|required|expected|acceptance|business rule|validation rule|cannot|can not|user can|outcome)\b/i.test(String(text || ''));
}

function meaningfulTokens(value) {
  return new Set(String(value || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []);
}

function isGroundedInMessage(value, message, minimumMatches = 1) {
  const valueTokens = meaningfulTokens(value);
  const messageTokens = meaningfulTokens(message);
  if (!valueTokens.size) return false;
  let matches = 0;
  for (const token of valueTokens) if (messageTokens.has(token)) matches += 1;
  return matches >= Math.min(minimumMatches, valueTokens.size);
}

async function generatedJson(generate, prompt, validate) {
  let lastError = null;
  let currentPrompt = prompt;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await generate(currentPrompt, { maxAttempts: 2 });
      const parsed = extractJson(result?.response?.text?.());
      return validate(parsed);
    } catch (error) {
      lastError = error;
      currentPrompt = `${prompt}\n\nYour previous response was empty or invalid: ${error.message}\nReturn only valid JSON matching the requested schema.`;
    }
  }
  throw new Error(lastError?.message || 'The model did not return usable structured content.');
}

function sessionContext(repository, appId, session) {
  const sources = repository.listArtifacts(appId, session.id)
    .filter(artifact => artifact.extractionStatus === 'ready')
    .map(artifact => `## Source: ${artifact.name}\n${isolateSourceUrls(readArtifactText(repository, appId, artifact))}`);
  const conversation = session.conversation
    .filter(message => message.kind === 'text' || !message.kind)
    .slice(-20)
    .map(message => `${message.role === 'user' ? 'QA' : 'Assistant'}: ${message.text}`)
    .join('\n');
  return `${sources.join('\n\n')}\n\n## Session conversation\n${conversation}`.slice(0, MAX_CONTEXT_CHARS);
}

export function createFeatureSessionService({ repository, generate = llm } = {}) {
  const caseModificationService = createCaseModificationService({ repository, generate });
  function getContext(appId, sessionId) {
    const session = repository.getSession(appId, sessionId);
    return session ? sessionContext(repository, appId, session) : '';
  }

  function storeAnalysis(appId, ownerId, analysis, changes = {}, kind = 'session') {
    if (kind === 'intake') {
      return repository.updateIntake(appId, ownerId, {
        analysis,
        activeQuestionGapId: analysis.gaps.find(gap => gap.blocking && !gap.selectedOptionId)?.id || null,
        ...changes,
      });
    }
    return repository.updateSession(appId, ownerId, {
      analysis,
      analysisStatus: analysisStatus(analysis.status),
      clarificationQuestions: analysis.gaps
        .filter(gap => gap.blocking && !gap.selectedOptionId)
        .map(gap => gap.statement),
      ...changes,
    });
  }

  function appendAnalysisMessage(appId, ownerId, analysis, cases = [], kind = 'session') {
    const sourceCount = analysis.sourceSummaries.length;
    const unresolved = analysis.gaps.filter(gap => gap.blocking && !gap.selectedOptionId).length;
    const text = unresolved
      ? `I analyzed ${sourceCount} source${sourceCount === 1 ? '' : 's'} and found ${unresolved} blocking requirement decision${unresolved === 1 ? '' : 's'} before test cases can be generated.`
      : `I analyzed ${sourceCount} source${sourceCount === 1 ? '' : 's'} and prepared ${cases.length} risk-ranked test case${cases.length === 1 ? '' : 's'}.`;
    const message = {
      kind: 'analysis',
      text,
      structured: compactStructuredAnalysis(analysis, cases.length > 0, cases),
    };
    return kind === 'intake'
      ? repository.addIntakeConversation(appId, ownerId, 'agent', message)
      : repository.addConversation(appId, ownerId, 'agent', message);
  }

  async function generateCases(appId, session, analysis, kind = 'session') {
    const selectedResolutions = analysis.gaps
      .filter(gap => gap.selectedOptionId)
      .map(gap => {
        const option = gap.options.find(candidate => candidate.id === gap.selectedOptionId);
        return `${gap.statement}: ${option?.resolution || option?.label}`;
      });
    const advisoryExclusions = analysis.gaps
      .filter(gap => !gap.blocking && !gap.selectedOptionId)
      .map(gap => gap.statement);
    const context = sessionContext(repository, appId, session);
    const prompt = `You are a senior UI QA analyst. Generate focused test case definitions from confirmed source facts.

Feature goal: ${session.goal}
Feature: ${session.featureTarget?.id || session.featureTarget?.name || 'New feature'}

Structured source summary:
${analysis.sourceSummaries.map(sourceSummaryForPrompt).join('\n\n')}

Selected requirement resolutions:
${selectedResolutions.join('\n') || 'None were required.'}

Do not cover these unresolved advisory topics:
${advisoryExclusions.join('\n') || 'None.'}

Grounded source context:
${context || 'Use only the session title and goal.'}

Rules:
- Do not invent business rules, credentials, messages, selectors, URLs, or acceptance criteria.
- Keep every case inside the active application environment.
- Return test definitions, not browser steps.
- Every case must have observable expected results.
- Assign risk as critical, high, medium, or low.
- Keep at most 12 high-value cases.

Return only JSON:
{
  "testCases": [{
    "id": "stable_snake_case_id",
    "title": "Clear scenario title",
    "objective": "What behavior is verified",
    "preconditions": ["Known setup"],
    "expectedResults": ["Observable expected result"],
    "priority": "critical|high|medium|low"
  }]
}`;

    const cases = await generatedJson(generate, prompt, parsed => {
      const normalized = normalizeCases(parsed.testCases);
      if (!normalized.length) throw new Error('No complete grounded test cases were returned.');
      return normalized;
    });
    const readyAnalysis = {
      ...analysis,
      status: 'ready',
      analyzedAt: new Date().toISOString(),
      riskCounts: riskCounts(cases),
      proposedCases: cases,
      proposalStatus: 'pending',
      approvedAt: null,
      error: null,
    };
    const changes = kind === 'intake'
      ? {
          status: 'reviewing_cases',
          proposedCases: cases,
          selectedCaseIds: cases.map(testCase => testCase.id),
          proposalRevision: (session.proposalRevision || 0) + 1,
          pendingCaseInstruction: null,
        }
      : { planId: null };
    storeAnalysis(appId, session.id, readyAnalysis, changes, kind);
    return appendAnalysisMessage(appId, session.id, readyAnalysis, cases, kind);
  }

  function approveProposedCases(appId, sessionId, input = {}) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const analysis = session.analysis;
    if (analysis?.status !== 'ready' || !analysis.proposedCases?.length) {
      throw new Error('Analyze the current context before approving test cases.');
    }
    if (input.analysisId && input.analysisId !== analysis.id) {
      throw new Error('These proposals are no longer current. Review the latest analysis.');
    }
    const selectedIds = new Set((input.caseIds?.length ? input.caseIds : analysis.proposedCases.map(testCase => testCase.id)).map(String));
    const approvedCases = analysis.proposedCases.filter(testCase => selectedIds.has(testCase.id));
    if (!approvedCases.length) throw new Error('Approve at least one proposed test case.');
    const unknownIds = [...selectedIds].filter(id => !analysis.proposedCases.some(testCase => testCase.id === id));
    if (unknownIds.length) throw new Error(`Unknown proposed test case: ${unknownIds.join(', ')}`);

    const approvedAt = new Date().toISOString();
    const approvedAnalysis = {
      ...analysis,
      proposalStatus: 'approved',
      approvedAt,
    };
    repository.updateSession(appId, sessionId, {
      analysis: approvedAnalysis,
      analysisStatus: 'ready',
      draftCases: approvedCases,
      caseRevision: session.caseRevision + 1,
      planId: null,
    });
    const confirmation = `Approved ${approvedCases.length} proposed test case${approvedCases.length === 1 ? '' : 's'} for form and chat editing.`;
    const updated = repository.addConversation(appId, sessionId, 'agent', {
      kind: 'case_approval',
      text: confirmation,
      structured: {
        analysisId: analysis.id,
        approvedCaseIds: approvedCases.map(testCase => testCase.id),
      },
    });
    return { session: updated, reply: confirmation };
  }

  async function analyzeOwner(appId, owner, kind = 'session') {
    if (owner.title.trim().length < 4 || /^untitled\b/i.test(owner.title)) {
      if (kind === 'intake') return repository.updateIntake(appId, owner.id, { status: 'collecting_context' });
      return repository.updateSession(appId, owner.id, {
        analysisStatus: 'needs_clarification',
        clarificationQuestions: ['Give this test design a meaningful title before analysis.'],
      });
    }
    if (owner.goal.trim().length < 12) {
      if (kind === 'intake') return repository.updateIntake(appId, owner.id, { status: 'collecting_context' });
      return repository.updateSession(appId, owner.id, {
        analysisStatus: 'needs_clarification',
        clarificationQuestions: ['Add a meaningful testing goal describing the user behavior and expected outcome.'],
      });
    }

    const { sourceSummaries, inputHash } = buildSourceAnalysis(repository, appId, owner);
    const baseAnalysis = {
      id: crypto.randomUUID(),
      status: 'analyzing',
      inputHash,
      analyzedAt: null,
      sourceSummaries,
      gaps: [],
      riskCounts: riskCounts([]),
      error: null,
    };
    storeAnalysis(appId, owner.id, baseAnalysis, kind === 'intake' ? { status: 'analyzing' } : {}, kind);

    const prompt = `You are a senior QA requirement analyst. Identify only ambiguities or missing decisions that could make UI test expectations unreliable.

Feature goal: ${owner.goal}
Feature: ${owner.featureTarget?.id || owner.featureTarget?.name || 'New feature'}

Structured sources:
${sourceSummaries.map(sourceSummaryForPrompt).join('\n\n')}

Rules:
- Do not generate test cases.
- Do not invent expected behavior.
- A blocking gap prevents reliable expected results.
- An advisory gap may be excluded while confirmed behavior is tested.
- Each gap must offer at least two concrete, mutually distinct resolutions.
- Option labels must describe the actual resolution, not yes/no and not "tell us more".
- Return no gaps when the supplied behavior is sufficiently explicit.

Return only JSON:
{
  "gaps": [{
    "id": "stable_gap_id",
    "statement": "What is ambiguous or missing",
    "impact": "Why this affects testing",
    "classification": "expected_outcome|business_rule|validation_rule|precondition|test_data|scope|other",
    "blocking": true,
    "options": [{
      "id": "stable_option_id",
      "label": "Specific resolution",
      "resolution": "Exact behavior to use when generating cases"
    }]
  }]
}`;

    try {
      const gaps = await generatedJson(generate, prompt, parsed => normalizeGaps(parsed));
      const awaiting = gaps.some(gap => gap.blocking);
      const analysis = {
        ...baseAnalysis,
        status: awaiting ? 'awaiting_gap_resolution' : 'generating_cases',
        gaps,
        analyzedAt: new Date().toISOString(),
      };
      storeAnalysis(appId, owner.id, analysis, kind === 'intake'
        ? { status: awaiting ? 'awaiting_answers' : 'generating_cases' }
        : {}, kind);
      if (awaiting) return appendAnalysisMessage(appId, owner.id, analysis, [], kind);
      const currentOwner = kind === 'intake'
        ? repository.getIntake(appId, owner.id)
        : repository.getSession(appId, owner.id);
      return await generateCases(appId, currentOwner, analysis, kind);
    } catch (error) {
      const failed = { ...baseAnalysis, status: 'failed', analyzedAt: new Date().toISOString(), error: error.message };
      return storeAnalysis(appId, owner.id, failed, kind === 'intake' ? { status: 'failed' } : {}, kind);
    }
  }

  async function analyze(appId, sessionId) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    return analyzeOwner(appId, session, 'session');
  }

  async function analyzeIntake(appId, intakeId) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    return analyzeOwner(appId, intake, 'intake');
  }

  async function resolveGap(appId, sessionId, input = {}) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    const analysis = session.analysis;
    if (!analysis?.id || analysis.id !== input.analysisId) throw new Error('This analysis is no longer current. Analyze the latest context again.');
    const gap = analysis.gaps.find(candidate => candidate.id === input.gapId);
    if (!gap) throw new Error('Requirement gap not found.');
    if (!gap.options.some(option => option.id === input.optionId)) throw new Error('Select one of the provided requirement resolutions.');
    const gaps = analysis.gaps.map(candidate => candidate.id === gap.id
      ? { ...candidate, selectedOptionId: input.optionId }
      : candidate);
    const unresolvedBlocking = gaps.some(candidate => candidate.blocking && !candidate.selectedOptionId);
    const updatedAnalysis = {
      ...analysis,
      gaps,
      status: unresolvedBlocking ? 'awaiting_gap_resolution' : 'generating_cases',
      error: null,
    };
    const updated = storeAnalysis(appId, sessionId, updatedAnalysis);
    if (unresolvedBlocking) return updated;
    try {
      return await generateCases(appId, updated, updatedAnalysis);
    } catch (error) {
      return storeAnalysis(appId, sessionId, {
        ...updatedAnalysis,
        status: 'failed',
        analyzedAt: new Date().toISOString(),
        error: error.message,
      });
    }
  }

  async function resolveIntakeGap(appId, intakeId, input = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    const analysis = intake.analysis;
    if (intake.status !== 'awaiting_answers' || !analysis?.id || analysis.id !== input.analysisId) {
      throw new Error('This intake question is no longer current.');
    }
    const gap = analysis.gaps.find(candidate => candidate.id === input.gapId);
    if (!gap || gap.id !== intake.activeQuestionGapId) throw new Error('Answer the active requirement question first.');
    if (gap.selectedOptionId) throw new Error('This requirement question has already been answered.');

    let optionId = String(input.optionId || '').trim();
    let options = gap.options;
    if (optionId) {
      if (!options.some(option => option.id === optionId)) throw new Error('Select one of the provided requirement resolutions.');
    } else {
      const customResolution = String(input.customResolution || '').trim().slice(0, 1000);
      if (customResolution.length < 4) throw new Error('Provide a specific custom resolution.');
      optionId = `custom_${crypto.createHash('sha256').update(customResolution).digest('hex').slice(0, 10)}`;
      options = [...options, {
        id: optionId,
        label: 'QA supplied resolution',
        resolution: customResolution,
        custom: true,
      }];
    }

    const selectedOption = options.find(option => option.id === optionId);
    const gaps = analysis.gaps.map(candidate => candidate.id === gap.id
      ? { ...candidate, options, selectedOptionId: optionId }
      : candidate);
    const unresolved = gaps.find(candidate => candidate.blocking && !candidate.selectedOptionId);
    const updatedAnalysis = {
      ...analysis,
      gaps,
      status: unresolved ? 'awaiting_gap_resolution' : 'generating_cases',
      error: null,
    };
    repository.updateIntake(appId, intakeId, {
      analysis: updatedAnalysis,
      status: unresolved ? 'awaiting_answers' : 'generating_cases',
      activeQuestionGapId: unresolved?.id || null,
    });
    intake = repository.addIntakeConversation(appId, intakeId, 'user', {
      kind: 'gap_answer',
      text: selectedOption.resolution,
      structured: {
        analysisId: analysis.id,
        gapId: gap.id,
        optionId,
        label: selectedOption.label,
      },
    });
    if (unresolved) return intake;
    try {
      return await generateCases(appId, intake, updatedAnalysis, 'intake');
    } catch (error) {
      return storeAnalysis(appId, intakeId, {
        ...updatedAnalysis,
        status: 'failed',
        analyzedAt: new Date().toISOString(),
        error: error.message,
      }, { status: 'failed' }, 'intake');
    }
  }

  function updateIntakeCases(appId, intakeId, input = {}) {
    const intake = repository.assertIntakeMutable(appId, intakeId);
    if (intake.status !== 'reviewing_cases' || intake.analysis?.status !== 'ready') {
      throw new Error('Proposed cases are not ready for editing.');
    }
    if (input.analysisId !== intake.analysis.id || Number(input.proposalRevision) !== intake.proposalRevision) {
      throw new Error('The proposed cases changed. Review the latest revision.');
    }
    const normalized = normalizeCases(input.cases).map((testCase, index) => ({
      ...testCase,
      selected: input.cases[index]?.selected !== false,
    }));
    const proposalRevision = intake.proposalRevision + 1;
    const analysis = {
      ...intake.analysis,
      proposedCases: normalized,
      riskCounts: riskCounts(normalized),
      proposalStatus: 'pending',
      approvedAt: null,
    };
    return repository.updateIntake(appId, intakeId, {
      analysis,
      proposedCases: normalized,
      selectedCaseIds: normalized.filter(testCase => testCase.selected).map(testCase => testCase.id),
      proposalRevision,
    });
  }

  async function collectSessionContext(appId, session, text) {
    const features = repository.getLibrary(appId).features || [];
    const prompt = `Extract only Test Design context explicitly stated by the QA. Return JSON only.

Current session:
${JSON.stringify({
  title: session.title,
  goal: session.goal,
  featureTarget: session.featureTarget,
})}

Known application features:
${JSON.stringify(features.map(feature => ({ id: feature.id, name: feature.name })))}

Latest QA message:
${text}

Rules:
- Do not invent expected behavior, business rules, or outcomes.
- Include only fields supported by the QA message.
- title is a concise name for the change being tested.
- goal must preserve the stated behavior and observable outcome.
- Use featureId only when the QA clearly refers to a known feature.
- Otherwise use featureName for a new feature.

Return only:
{"contextPatch":{"title":"optional","goal":"optional","featureId":"optional","featureName":"optional"}}`;
    let patch = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await generate(attempt ? `${prompt}\nThe previous response was invalid. Return one valid JSON object.` : prompt, { maxAttempts: 1 });
        const parsed = extractJson(result?.response?.text?.());
        const candidate = parsed.contextPatch && typeof parsed.contextPatch === 'object' ? parsed.contextPatch : null;
        if (!candidate || !Object.values(candidate).some(value => String(value || '').trim())) throw new Error('No explicit context fields were returned.');
        patch = {};
        const title = String(candidate.title || '').trim();
        const goal = String(candidate.goal || '').trim();
        const featureId = String(candidate.featureId || '').trim();
        const featureName = String(candidate.featureName || '').trim();
        if (title.length >= 4 && !/^untitled\b/i.test(title) && isGroundedInMessage(title, text)) patch.title = title.slice(0, 100);
        if (goal.length >= 12 && isGroundedInMessage(goal, text, 2)) patch.goal = goal.slice(0, 2000);
        const knownFeature = features.find(feature => feature.id === featureId);
        if (knownFeature && (isGroundedInMessage(knownFeature.id, text) || isGroundedInMessage(knownFeature.name, text))) patch.featureId = featureId;
        else if (featureName.length >= 2 && isGroundedInMessage(featureName, text)) patch.featureName = featureName.slice(0, 80);
        if (!Object.keys(patch).length) throw new Error('No valid explicit context fields were returned.');
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (!patch) {
      const question = session.title.trim().length < 4 || /^untitled\b/i.test(session.title)
        ? 'What feature or product change are you testing?'
        : 'What user behavior and observable outcome should QA verify?';
      const updated = repository.addConversation(appId, session.id, 'agent', question);
      return { session: updated, reply: question, contextPatch: null, fallback: lastError?.message || null };
    }

    let updated = repository.updateSession(appId, session.id, patch);
    const applied = [];
    if (patch.title) applied.push(`named this design "${patch.title}"`);
    if (patch.goal) applied.push('saved the testing goal');
    if (patch.featureId) applied.push(`linked it to ${features.find(feature => feature.id === patch.featureId)?.name || patch.featureId}`);
    if (patch.featureName) applied.push(`set ${patch.featureName} as a new feature`);
    const nextQuestion = updated.title.trim().length < 4 || /^untitled\b/i.test(updated.title)
      ? ' What feature or product change are you testing?'
      : updated.goal.trim().length < 12
        ? ' What user behavior and observable outcome should QA verify?'
        : ' Attach requirements or test data when available, then analyze the context.';
    const reply = `I ${applied.join(' and ')}.${nextQuestion}`;
    updated = repository.addConversation(appId, session.id, 'agent', {
      kind: 'context_update',
      text: reply,
      structured: { contextPatch: patch },
    });
    return { session: updated, reply, contextPatch: patch };
  }

  async function chatIntake(appId, intakeId, text, options = {}) {
    let intake = repository.assertIntakeMutable(appId, intakeId);
    if (intake.status === 'awaiting_answers') {
      throw new Error('Answer the active requirement question before continuing the conversation.');
    }
    intake = repository.addIntakeConversation(appId, intakeId, 'user', {
      id: options.messageId,
      text,
    });
    if (intake.status === 'reviewing_cases' && looksLikeCaseModification(text)) {
      return caseModificationService.modifyIntake(appId, intakeId, text);
    }
    if (intake.status === 'reviewing_cases' && !looksLikeRequirementContext(text)) {
      const reply = 'Review or refine the proposed cases, then use “Approve & create Test Design” when the selected coverage is final.';
      intake = repository.addIntakeConversation(appId, intakeId, 'agent', reply);
      return { intake, reply, contextPatch: null, readyForCreation: false };
    }
    const features = repository.getLibrary(appId).features || [];
    const prompt = `Extract only Test Design context explicitly stated by the QA. Return JSON only.

Current intake:
${JSON.stringify({
  title: intake.title,
  goal: intake.goal,
  featureTarget: intake.featureTarget,
})}

Known application features:
${JSON.stringify(features.map(feature => ({ id: feature.id, name: feature.name })))}

Latest QA message:
${text}

Rules:
- Do not invent expected behavior, business rules, or outcomes.
- Include only fields supported by the latest QA message.
- title is a concise name for the change being tested.
- goal must preserve the stated behavior and observable outcome.
- Use featureId only when the QA clearly refers to a known feature.
- Otherwise use featureName for a new feature.

Return only:
{"contextPatch":{"title":"optional","goal":"optional","featureId":"optional","featureName":"optional"}}`;
    let patch = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await generate(attempt ? `${prompt}\nThe previous response was invalid. Return one valid JSON object.` : prompt, { maxAttempts: 1 });
        const parsed = extractJson(result?.response?.text?.());
        const candidate = parsed.contextPatch && typeof parsed.contextPatch === 'object' ? parsed.contextPatch : null;
        if (!candidate || !Object.values(candidate).some(value => String(value || '').trim())) throw new Error('No explicit context fields were returned.');
        patch = {};
        const title = String(candidate.title || '').trim();
        const goal = String(candidate.goal || '').trim();
        const featureId = String(candidate.featureId || '').trim();
        const featureName = String(candidate.featureName || '').trim();
        if (title.length >= 4 && isGroundedInMessage(title, text)) patch.title = title.slice(0, 100);
        if (goal.length >= 12 && isGroundedInMessage(goal, text, 2)) patch.goal = goal.slice(0, 2000);
        const knownFeature = features.find(feature => feature.id === featureId);
        if (knownFeature && (isGroundedInMessage(knownFeature.id, text) || isGroundedInMessage(knownFeature.name, text))) patch.featureId = featureId;
        else if (featureName.length >= 2 && isGroundedInMessage(featureName, text)) patch.featureName = featureName.slice(0, 80);
        if (!Object.keys(patch).length) throw new Error('No valid explicit context fields were returned.');
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (patch) {
      intake = repository.updateIntake(appId, intakeId, {
        ...patch,
        status: 'collecting_context',
        analysis: {
          id: null,
          status: 'not_started',
          inputHash: null,
          analyzedAt: null,
          sourceSummaries: [],
          gaps: [],
          riskCounts: riskCounts([]),
          proposedCases: [],
          proposalStatus: null,
          approvedAt: null,
          error: null,
        },
        proposedCases: [],
        selectedCaseIds: [],
        activeQuestionGapId: null,
      });
    }
    const contextReady = intake.title.length >= 4 && intake.goal.length >= 12;
    if (contextReady) {
      const analyzed = await analyzeIntake(appId, intakeId);
      const latestAgent = [...(analyzed.conversation || [])].reverse().find(message => message.role === 'agent');
      return {
        intake: analyzed,
        reply: latestAgent?.text || (analyzed.status === 'failed'
          ? 'I could not complete grounded source analysis. Review the error and retry.'
          : 'I analyzed the supplied context.'),
        contextPatch: patch,
        readyForCreation: false,
      };
    }
    const sourceCount = repository.listArtifacts(appId, intakeId).length;
    let reply;
    if (!patch) {
      reply = intake.title.length < 4
        ? 'What feature or product change are you testing?'
        : 'What user behavior and observable outcome should QA verify?';
    } else {
      reply = intake.title.length < 4
        ? 'I saved the testing goal. What concise name should identify this test design?'
        : 'I saved the feature context. What user behavior and observable outcome should QA verify?';
    }
    intake = repository.addIntakeConversation(appId, intakeId, 'agent', {
      kind: 'intake_update',
      text: reply,
      structured: {
        contextPatch: patch,
        readyForCreation: false,
        sourceCount,
        fallback: patch ? null : lastError?.message || null,
      },
    });
    return { intake, reply, contextPatch: patch, readyForCreation: false };
  }

  async function chat(appId, sessionId, text, options = {}) {
    const existing = repository.getSession(appId, sessionId);
    if (!existing) throw new Error('Feature test session not found.');
    const caseInstruction = existing.draftCases.length
      && (existing.pendingCaseInstruction || looksLikeCaseModification(text));
    const invalidateAnalysis = !caseInstruction
      && existing.analysis?.status !== 'not_started'
      && looksLikeRequirementContext(text);
    let session = repository.addConversation(appId, sessionId, 'user', {
      id: options.messageId,
      text,
      invalidateAnalysis,
    });
    if (needsSessionContext(session)) return collectSessionContext(appId, session, text);
    if (session.analysis?.proposalStatus === 'pending'
      && /\b(?:approve|accept|create)\b[\s\S]*\b(?:case|cases|proposal|proposals)\b/i.test(text)) {
      return approveProposedCases(appId, sessionId, { analysisId: session.analysis.id });
    }
    if (caseInstruction) {
      return caseModificationService.modify(appId, sessionId, text);
    }
    const context = sessionContext(repository, appId, session);
    const prompt = `You are the QA partner for one feature test session. Answer using only the session goal, documents, conversation, and draft cases below. If the answer is not grounded, ask one precise clarification question. Do not add cases to the permanent library and do not claim a test was run.

Session goal: ${session.goal}
Draft cases: ${JSON.stringify(session.draftCases)}
Context:
${context}

Latest QA message: ${text}

Respond in no more than 120 words.`;
    let reply = '';
    try {
      const result = await generate(prompt, { maxAttempts: 1 });
      reply = String(result?.response?.text?.() || '').trim();
    } catch {}
    if (!reply) reply = 'I could not produce a grounded answer from this session context. Rephrase the request or add the missing requirement detail.';
    session = repository.addConversation(appId, sessionId, 'agent', reply);
    return { session, reply };
  }

  function undoIntakeChange(appId, intakeId, changeId) {
    return caseModificationService.undoIntake(appId, intakeId, changeId);
  }

  function approveIntake(appId, intakeId, input = {}) {
    return repository.approveIntake(appId, intakeId, input);
  }

  function supersedeIntake(appId, intakeId, reason = 'context_changed') {
    return repository.supersedeIntake(appId, intakeId, reason);
  }

  return {
    analyze,
    analyzeIntake,
    approveIntake,
    approveProposedCases,
    chat,
    chatIntake,
    getContext,
    resolveGap,
    resolveIntakeGap,
    supersedeIntake,
    undoIntakeChange,
    undoCaseChange: caseModificationService.undo,
    updateIntakeCases,
  };
}
