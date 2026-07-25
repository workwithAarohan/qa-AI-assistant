import { generate as llm } from '../llm.js';
import { readArtifactText } from './artifact-service.js';

const MAX_CONTEXT_CHARS = 80_000;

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
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('The analysis did not return structured test cases.');
  return JSON.parse(match[0]);
}

function normalizeCases(cases) {
  return (Array.isArray(cases) ? cases : []).slice(0, 20).map((testCase, index) => ({
    id: String(testCase.id || testCase.title || `scenario_${index + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''),
    title: String(testCase.title || `Scenario ${index + 1}`).trim(),
    objective: String(testCase.objective || '').trim(),
    preconditions: Array.isArray(testCase.preconditions) ? testCase.preconditions.map(String).filter(Boolean) : [],
    expectedResults: Array.isArray(testCase.expectedResults) ? testCase.expectedResults.map(String).filter(Boolean) : [],
    priority: ['low', 'medium', 'high', 'critical'].includes(testCase.priority) ? testCase.priority : 'medium',
    selected: true,
  })).filter(testCase => testCase.title && testCase.objective && testCase.expectedResults.length);
}

function sessionContext(repository, appId, session) {
  const sources = repository.listArtifacts(appId, session.id)
    .filter(artifact => artifact.extractionStatus === 'ready')
    .map(artifact => `## Source: ${artifact.name}\n${isolateSourceUrls(readArtifactText(repository, appId, artifact))}`);
  const conversation = session.conversation
    .slice(-20)
    .map(message => `${message.role === 'user' ? 'QA' : 'Assistant'}: ${message.text}`)
    .join('\n');
  return `${sources.join('\n\n')}\n\n## Session conversation\n${conversation}`.slice(0, MAX_CONTEXT_CHARS);
}

export function createFeatureSessionService({ repository, generate = llm } = {}) {
  function getContext(appId, sessionId) {
    const session = repository.getSession(appId, sessionId);
    return session ? sessionContext(repository, appId, session) : '';
  }

  async function analyze(appId, sessionId) {
    const session = repository.getSession(appId, sessionId);
    if (!session) throw new Error('Feature test session not found.');
    if (session.title.trim().length < 4 || /^untitled\b/i.test(session.title)) {
      return repository.updateSession(appId, sessionId, {
        analysisStatus: 'needs_clarification',
        clarificationQuestions: ['Give this test design a meaningful title before analysis.'],
      });
    }
    const context = sessionContext(repository, appId, session);
    if (session.goal.trim().length < 12) {
      return repository.updateSession(appId, sessionId, {
        analysisStatus: 'needs_clarification',
        clarificationQuestions: ['Add a meaningful testing goal describing the user behavior and expected outcome.'],
      });
    }

    repository.updateSession(appId, sessionId, { analysisStatus: 'analyzing', clarificationQuestions: [] });
    const prompt = `You are a senior UI QA analyst. Create focused browser test case definitions from the supplied feature goal and grounded source material.

Feature goal: ${session.goal}
Feature: ${session.featureTarget?.id || session.featureTarget?.name || 'New feature'}

Grounded context:
${context || 'No uploaded documents. Use only the feature goal.'}

Rules:
- Do not invent business rules, credentials, expected messages, or acceptance criteria.
- Keep every proposed case inside the active application environment.
- If required behavior is unclear, return clarificationQuestions and no testCases.
- Cover positive, validation, boundary, and navigation behavior only when supported by the context.
- Return test definitions, not Playwright steps.
- Keep the result to at most 12 high-value cases.

Return only JSON:
{
  "clarificationQuestions": [],
  "testCases": [{
    "id": "stable_snake_case_id",
    "title": "Clear scenario title",
    "objective": "What behavior is verified",
    "preconditions": ["Known setup"],
    "expectedResults": ["Observable expected result"],
    "priority": "low|medium|high|critical"
  }]
}`;

    try {
      const result = await generate(prompt, { maxAttempts: 2 });
      const parsed = extractJson(result.response.text());
      const questions = (parsed.clarificationQuestions || []).map(String).filter(Boolean).slice(0, 5);
      const cases = normalizeCases(parsed.testCases);
      if (questions.length || !cases.length) {
        return repository.updateSession(appId, sessionId, {
          analysisStatus: 'needs_clarification',
          clarificationQuestions: questions.length ? questions : ['What observable result should the QA verify for this feature?'],
          draftCases: [],
        });
      }
      return repository.setDraftCases(appId, sessionId, cases, 'ready');
    } catch (error) {
      repository.updateSession(appId, sessionId, { analysisStatus: 'failed' });
      throw error;
    }
  }

  async function chat(appId, sessionId, text) {
    let session = repository.addConversation(appId, sessionId, 'user', text);
    const context = sessionContext(repository, appId, session);
    const prompt = `You are the QA partner for one feature test session. Answer using only the session goal, documents, conversation, and draft cases below. If the answer is not grounded, ask one precise clarification question. Do not add cases to the permanent library and do not claim a test was run.

Session goal: ${session.goal}
Draft cases: ${JSON.stringify(session.draftCases)}
Context:
${context}

Latest QA message: ${text}

Respond in no more than 120 words.`;
    const result = await generate(prompt, { maxAttempts: 1 });
    const reply = String(result.response.text() || '').trim();
    session = repository.addConversation(appId, sessionId, 'agent', reply);
    return { session, reply };
  }

  return { analyze, chat, getContext };
}
