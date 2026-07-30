import crypto from 'crypto';
import { normalizeDraftCase, safeId } from './repository.js';

const OPERATIONS = new Set([
  'set_priority',
  'add_case',
  'remove_cases',
  'update_expected_results',
  'split_case',
  'add_negative_cases',
]);
const PRIORITIES = new Set(['critical', 'high', 'medium', 'low']);

class CaseInstructionError extends Error {
  constructor(message, question = '') {
    super(message);
    this.question = question;
  }
}

function clone(value) {
  return structuredClone(value);
}

function extractJson(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  if (!cleaned) throw new Error('The model returned an empty response.');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('The model did not return structured JSON.');
  return JSON.parse(match[0]);
}

function uniqueCaseId(value, used, fallback = 'new_case') {
  const root = safeId(value, fallback);
  let candidate = root;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${root}_${suffix++}`;
  used.add(candidate);
  return candidate;
}

function normalizedNewCase(input, used, index = 0) {
  const testCase = normalizeDraftCase({
    ...input,
    id: uniqueCaseId(input.id || input.title, used, `new_case_${index + 1}`),
  }, index);
  if (!testCase.title || !testCase.objective || !testCase.expectedResults.length) {
    throw new CaseInstructionError('A new test case requires a title, objective, and observable expected result.');
  }
  return testCase;
}

function requireCaseIds(cases, ids, label = 'case') {
  const unique = [...new Set((ids || []).map(String))];
  if (!unique.length) throw new CaseInstructionError(`No ${label} was selected.`, `Which test case should I ${label === 'case' ? 'change' : label}?`);
  const known = new Set(cases.map(testCase => testCase.id));
  const unknown = unique.filter(id => !known.has(id));
  if (unknown.length) throw new CaseInstructionError(`Unknown test case: ${unknown.join(', ')}`, 'Which existing test case did you mean?');
  return unique;
}

function confirmText(operation, changed, removed = []) {
  if (operation === 'set_priority') return `Changed the priority for ${changed.length} test case${changed.length === 1 ? '' : 's'}.`;
  if (operation === 'add_case') return `Added ${changed.length} new test case${changed.length === 1 ? '' : 's'}.`;
  if (operation === 'remove_cases') return `Removed ${removed.length} test case${removed.length === 1 ? '' : 's'} from this design.`;
  if (operation === 'update_expected_results') return `Updated the expected result for ${changed.length} test case${changed.length === 1 ? '' : 's'}.`;
  if (operation === 'split_case') return `Split one test case into ${changed.length} more specific cases.`;
  if (operation === 'add_negative_cases') return `Added ${changed.length} negative test case${changed.length === 1 ? '' : 's'} for the selected critical coverage.`;
  return 'Updated the test cases.';
}

export function applyCaseOperation(currentCases, instruction) {
  const operation = String(instruction.operation || '');
  if (!OPERATIONS.has(operation)) throw new CaseInstructionError('Unsupported test-case operation.');
  const cases = currentCases.map((testCase, index) => normalizeDraftCase(testCase, index));
  const used = new Set(cases.map(testCase => testCase.id));
  let nextCases = clone(cases);
  let changedCaseIds = [];
  let removedCaseIds = [];
  let inversePatch = null;

  if (operation === 'set_priority') {
    const ids = requireCaseIds(cases, instruction.caseIds);
    const priority = String(instruction.priority || '').toLowerCase();
    if (!PRIORITIES.has(priority)) throw new CaseInstructionError('Priority must be Critical, High, Medium, or Low.');
    nextCases = cases.map(testCase => ids.includes(testCase.id) ? { ...testCase, priority } : testCase);
    changedCaseIds = ids;
  } else if (operation === 'add_case') {
    const additions = Array.isArray(instruction.cases) ? instruction.cases : instruction.testCase ? [instruction.testCase] : [];
    if (!additions.length) throw new CaseInstructionError('No complete test case was supplied.', 'What behavior and expected result should the new case verify?');
    const normalized = additions.map((testCase, index) => normalizedNewCase(testCase, used, index));
    nextCases = [...cases, ...normalized];
    changedCaseIds = normalized.map(testCase => testCase.id);
  } else if (operation === 'remove_cases') {
    const ids = requireCaseIds(cases, instruction.caseIds, 'remove');
    const entries = cases.map((testCase, index) => ({ testCase, index })).filter(entry => ids.includes(entry.testCase.id));
    nextCases = cases.filter(testCase => !ids.includes(testCase.id));
    removedCaseIds = ids;
    inversePatch = { type: 'restore_removed', entries };
  } else if (operation === 'update_expected_results') {
    const ids = requireCaseIds(cases, instruction.caseIds);
    const expectedResults = Array.isArray(instruction.expectedResults)
      ? instruction.expectedResults.map(String).map(value => value.trim()).filter(Boolean)
      : [];
    if (!expectedResults.length) throw new CaseInstructionError('Expected results cannot be empty.', 'What observable result should replace the current expectation?');
    nextCases = cases.map(testCase => ids.includes(testCase.id) ? { ...testCase, expectedResults } : testCase);
    changedCaseIds = ids;
  } else if (operation === 'split_case') {
    const [id, ...extra] = requireCaseIds(cases, instruction.caseIds);
    if (extra.length) throw new CaseInstructionError('Split can target only one test case at a time.', 'Which single test case should I split?');
    const sourceIndex = cases.findIndex(testCase => testCase.id === id);
    const parts = Array.isArray(instruction.cases) ? instruction.cases : [];
    if (parts.length < 2) throw new CaseInstructionError('A split requires at least two complete replacement cases.', 'What two distinct behaviors should replace this case?');
    used.delete(id);
    const normalized = parts.map((testCase, index) => normalizedNewCase(testCase, used, index));
    nextCases = [...cases];
    nextCases.splice(sourceIndex, 1, ...normalized);
    changedCaseIds = normalized.map(testCase => testCase.id);
    removedCaseIds = [id];
    inversePatch = {
      type: 'restore_split',
      source: { index: sourceIndex, testCase: cases[sourceIndex] },
      addedIds: changedCaseIds,
    };
  } else if (operation === 'add_negative_cases') {
    const sourceIds = requireCaseIds(cases, instruction.sourceCaseIds || instruction.caseIds);
    const invalidSources = cases.filter(testCase => sourceIds.includes(testCase.id) && testCase.priority !== 'critical');
    if (invalidSources.length) throw new CaseInstructionError('Negative-case expansion can only target Critical cases.', 'Should I change those cases to Critical first, or target only the existing Critical cases?');
    const additions = Array.isArray(instruction.cases) ? instruction.cases : [];
    if (additions.length !== sourceIds.length) {
      throw new CaseInstructionError('Provide exactly one negative case for each selected Critical case.');
    }
    const sourceSet = new Set(sourceIds);
    if (additions.some(testCase => !sourceSet.has(String(testCase.sourceCaseId || '')))) {
      throw new CaseInstructionError('Each negative case must reference its Critical source case.');
    }
    const normalized = additions.map((testCase, index) => normalizedNewCase(testCase, used, index));
    nextCases = [...cases, ...normalized];
    changedCaseIds = normalized.map(testCase => testCase.id);
  }

  return {
    operation,
    cases: nextCases,
    changedCaseIds,
    removedCaseIds,
    inversePatch,
    confirmation: confirmText(operation, changedCaseIds, removedCaseIds),
  };
}

export function applyCaseUndo(currentCases, change) {
  const cases = clone(currentCases);
  const inverse = change?.inversePatch;
  if (!inverse) throw new Error('This case change cannot be undone.');
  if (inverse.type === 'restore_removed') {
    const restored = [...cases];
    for (const entry of [...inverse.entries].sort((a, b) => a.index - b.index)) {
      if (!restored.some(testCase => testCase.id === entry.testCase.id)) {
        restored.splice(Math.min(entry.index, restored.length), 0, entry.testCase);
      }
    }
    return restored;
  }
  if (inverse.type === 'restore_split') {
    const restored = cases.filter(testCase => !inverse.addedIds.includes(testCase.id));
    if (!restored.some(testCase => testCase.id === inverse.source.testCase.id)) {
      restored.splice(Math.min(inverse.source.index, restored.length), 0, inverse.source.testCase);
    }
    return restored;
  }
  throw new Error('Unsupported undo operation.');
}

async function interpret(generate, session, text) {
  const pending = session.pendingCaseInstruction;
  const prompt = `You convert one QA instruction into a narrow test-case edit. Return JSON only.

Existing cases:
${JSON.stringify(session.draftCases.map(testCase => ({
  id: testCase.id,
  title: testCase.title,
  objective: testCase.objective,
  expectedResults: testCase.expectedResults,
  priority: testCase.priority,
})))}

${pending ? `Pending instruction: ${pending.instruction}\nPrevious clarification: ${pending.question}\nQA answer: ${text}` : `QA instruction: ${text}`}

Allowed operations:
- set_priority: caseIds, priority
- add_case: cases
- remove_cases: caseIds
- update_expected_results: caseIds, expectedResults
- split_case: one caseId in caseIds, plus at least two replacement cases
- add_negative_cases: sourceCaseIds and exactly one new case per source, each with sourceCaseId

Rules:
- Reference existing cases by their exact IDs.
- Apply only what the QA requested.
- New cases require id, title, objective, expectedResults, and priority.
- Do not rewrite unaffected cases.
- If the target or requested result is genuinely ambiguous, return intent "clarify" and exactly one question.

Return:
{"intent":"modify","operation":"...","caseIds":[],"sourceCaseIds":[],"priority":"","expectedResults":[],"cases":[]}
or
{"intent":"clarify","question":"One precise question"}`;
  let currentPrompt = prompt;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await generate(currentPrompt, { maxAttempts: 1 });
      const parsed = extractJson(result?.response?.text?.());
      if (parsed.intent === 'clarify') {
        const question = String(parsed.question || '').trim();
        if (!question) throw new Error('A clarification response requires one question.');
        return { intent: 'clarify', question: question.replace(/\?+.*$/s, '?') };
      }
      if (parsed.intent !== 'modify' || !OPERATIONS.has(parsed.operation)) throw new Error('The response did not contain a supported case operation.');
      return parsed;
    } catch (error) {
      lastError = error;
      currentPrompt = `${prompt}\n\nThe previous response was invalid: ${error.message}\nReturn only one valid JSON object.`;
    }
  }
  throw lastError || new Error('The instruction could not be interpreted.');
}

function changeMessage(change, undoAction = 'undo_feature_session_change') {
  return {
    kind: 'case_change',
    text: change.confirmation,
    structured: {
      operation: change.operation,
      changedCaseIds: change.changedCaseIds,
      removedCaseIds: change.removedCaseIds,
      changeId: change.changeId || null,
      canUndo: !!change.changeId,
    },
    actions: change.changeId ? [{
      id: undoAction,
      label: 'Undo',
      payload: { changeId: change.changeId },
    }] : [],
  };
}

export function looksLikeCaseModification(text) {
  return /\b(?:add|remove|delete|split|change|update|set|priority|expected result|negative case|edge case)\b/i.test(String(text || ''));
}

export function createCaseModificationService({ repository, generate }) {
  function ownerAdapter(kind, appId, ownerId) {
    if (kind === 'intake') {
      const intake = repository.assertIntakeMutable(appId, ownerId);
      return {
        value: {
          ...intake,
          draftCases: intake.proposedCases,
          caseRevision: intake.proposalRevision,
        },
        update(changes) {
          const mapped = { ...changes };
          if (mapped.draftCases !== undefined) {
            mapped.proposedCases = mapped.draftCases;
            mapped.contracts = mapped.draftCases;
            mapped.selectedCaseIds = mapped.draftCases.filter(testCase => testCase.selected !== false).map(testCase => testCase.id);
            mapped.analysis = {
              ...intake.analysis,
              proposedCases: mapped.draftCases,
              proposalStatus: 'pending',
              approvedAt: null,
              riskCounts: Object.fromEntries(['critical', 'high', 'medium', 'low'].map(priority => [
                priority,
                mapped.draftCases.filter(testCase => testCase.priority === priority).length,
              ])),
            };
            delete mapped.draftCases;
            mapped.status = 'waiting_for_confirmation';
            mapped.preflight = null;
            mapped.certification = null;
          }
          if (mapped.caseRevision !== undefined) {
            mapped.proposalRevision = mapped.caseRevision;
            delete mapped.caseRevision;
          }
          delete mapped.planId;
          return repository.updateIntake(appId, ownerId, mapped);
        },
        addConversation(role, message) {
          return repository.addIntakeConversation(appId, ownerId, role, message);
        },
        undoAction: 'undo_design_intake_change',
        resultKey: 'intake',
      };
    }
    const session = repository.getSession(appId, ownerId);
    if (!session) throw new Error('Feature test session not found.');
    return {
      value: session,
      update(changes) {
        return repository.updateSession(appId, ownerId, changes);
      },
      addConversation(role, message) {
        return repository.addConversation(appId, ownerId, role, message);
      },
      undoAction: 'undo_feature_session_change',
      resultKey: 'session',
    };
  }

  async function modifyOwner(kind, appId, ownerId, text) {
    const adapter = ownerAdapter(kind, appId, ownerId);
    const session = adapter.value;
    try {
      const instruction = await interpret(generate, session, text);
      if (instruction.intent === 'clarify') {
        adapter.update({
          pendingCaseInstruction: {
            instruction: session.pendingCaseInstruction?.instruction || text,
            question: instruction.question,
            createdAt: session.pendingCaseInstruction?.createdAt || new Date().toISOString(),
          },
        });
        const withReply = adapter.addConversation('agent', instruction.question);
        return { [adapter.resultKey]: withReply, reply: instruction.question, change: null };
      }

      const applied = applyCaseOperation(session.draftCases, instruction);
      const changeId = applied.inversePatch ? crypto.randomUUID() : null;
      const history = changeId ? [...session.caseChangeHistory, {
        id: changeId,
        operation: applied.operation,
        affectedCaseIds: [...applied.changedCaseIds, ...applied.removedCaseIds],
        inversePatch: applied.inversePatch,
        createdAt: new Date().toISOString(),
        undoneAt: null,
      }].slice(-10) : session.caseChangeHistory;
      adapter.update({
        draftCases: applied.cases,
        caseRevision: session.caseRevision + 1,
        pendingCaseInstruction: null,
        caseChangeHistory: history,
        planId: null,
      });
      const message = changeMessage({ ...applied, changeId }, adapter.undoAction);
      const updated = adapter.addConversation('agent', message);
      return { [adapter.resultKey]: updated, reply: applied.confirmation, change: message.structured };
    } catch (error) {
      const question = error instanceof CaseInstructionError && error.question
        ? error.question
        : 'I could not safely apply that case change. Name the case and the exact change you want.';
      adapter.update({
        pendingCaseInstruction: {
          instruction: session.pendingCaseInstruction?.instruction || text,
          question,
          createdAt: session.pendingCaseInstruction?.createdAt || new Date().toISOString(),
        },
      });
      const withReply = adapter.addConversation('agent', question);
      return { [adapter.resultKey]: withReply, reply: question, change: null };
    }
  }

  function undoOwner(kind, appId, ownerId, changeId) {
    const adapter = ownerAdapter(kind, appId, ownerId);
    const session = adapter.value;
    const change = session.caseChangeHistory.find(candidate => candidate.id === changeId);
    if (!change) throw new Error('Case change not found.');
    if (change.undoneAt) throw new Error('This case change has already been undone.');
    const draftCases = applyCaseUndo(session.draftCases, change);
    const caseChangeHistory = session.caseChangeHistory.map(candidate => candidate.id === changeId
      ? { ...candidate, undoneAt: new Date().toISOString() }
      : candidate);
    adapter.update({
      draftCases,
      caseRevision: session.caseRevision + 1,
      caseChangeHistory,
      planId: null,
    });
    const confirmation = change.operation === 'split_case'
      ? 'Restored the original test case and removed its split replacements.'
      : 'Restored the removed test case selection.';
    const updated = adapter.addConversation('agent', {
      kind: 'case_change',
      text: confirmation,
      structured: { operation: 'undo', changedCaseIds: change.affectedCaseIds, removedCaseIds: [], changeId, canUndo: false },
    });
    return {
      [adapter.resultKey]: updated,
      reply: confirmation,
      change: {
        operation: 'undo',
        changedCaseIds: change.affectedCaseIds,
        removedCaseIds: [],
        confirmation,
        undoChangeId: null,
      },
    };
  }

  return {
    modify: (appId, sessionId, text) => modifyOwner('session', appId, sessionId, text),
    modifyIntake: (appId, intakeId, text) => modifyOwner('intake', appId, intakeId, text),
    undo: (appId, sessionId, changeId) => undoOwner('session', appId, sessionId, changeId),
    undoIntake: (appId, intakeId, changeId) => undoOwner('intake', appId, intakeId, changeId),
  };
}
