import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  GENERAL_ASSISTANT_KEY,
  isUntouchedDesignIntake,
  orderedAssistantConversations,
} from '../../public/assets/js/features/assistant-conversations.js';

const APP_SOURCE = fs.readFileSync(new URL('../../public/assets/js/app.js', import.meta.url), 'utf8');
const UI_TESTING_SOURCE = fs.readFileSync(new URL('../../public/assets/js/features/ui-testing.js', import.meta.url), 'utf8');
const HTML = fs.readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');

test('untouched Test Design intakes are reusable but meaningful work is not', () => {
  const empty = {
    status: 'collecting_context',
    title: '',
    goal: '',
    artifactIds: [],
    conversation: [],
    proposedCases: [],
    analysis: { status: 'not_started' },
  };
  assert.equal(isUntouchedDesignIntake(empty), true);
  assert.equal(isUntouchedDesignIntake({ ...empty, conversation: [{ role: 'user', text: 'Invite teammates' }] }), false);
  assert.equal(isUntouchedDesignIntake({ ...empty, artifacts: [{ id: 'requirements' }] }), false);
  assert.equal(isUntouchedDesignIntake({ ...empty, analysis: { id: 'analysis-1', status: 'analyzing' } }), false);
  assert.equal(isUntouchedDesignIntake({ ...empty, status: 'superseded' }), false);
});

test('conversation ordering keeps General QA available and prioritizes the active scoped thread', () => {
  const conversations = orderedAssistantConversations({
    'run:one': { label: 'Older run', updatedAt: '2026-01-01T00:00:00.000Z' },
    'session:two': { label: 'Invitation design', updatedAt: '2026-01-02T00:00:00.000Z' },
  }, 'run:one');
  assert.equal(conversations[0].key, GENERAL_ASSISTANT_KEY);
  assert.equal(conversations[1].key, 'run:one');
  assert.equal(conversations[2].key, 'session:two');
});

test('assistant shell exposes explicit thread selection and New chat without creating on panel open', () => {
  assert.match(HTML, /id="assistant-conversation-select"/);
  assert.match(HTML, /data-action="startNewGeneralConversation"/);
  assert.match(APP_SOURCE, /function toggleAssistant\(\)[\s\S]*prepareAssistantForCurrentContext\(\)[\s\S]*setAssistantOpen\(true\)/);
  assert.doesNotMatch(APP_SOURCE.slice(APP_SOURCE.indexOf('function toggleAssistant()'), APP_SOURCE.indexOf('function closeAssistant()')), /createDesignIntake/);
  assert.match(APP_SOURCE, /function prepareAssistantCanvas\(key/);
});

test('New Test Design creation reuses an untouched intake and serializes concurrent requests', () => {
  const createStart = UI_TESTING_SOURCE.indexOf('async function createDesignIntake()');
  const createEnd = UI_TESTING_SOURCE.indexOf('async function uploadIntakeFiles', createStart);
  const source = UI_TESTING_SOURCE.slice(createStart, createEnd);
  assert.match(source, /isUntouchedDesignIntake\(state\.designIntake\)/);
  assert.match(source, /if \(intakeCreationPromise\) return intakeCreationPromise/);
  assert.match(source, /Start another design and close the current intake/);
});

test('the Test Design welcome is empty-state UI rather than a persisted chat message', () => {
  assert.match(APP_SOURCE, /dataset\.assistantIntakeEmpty = intake\.id/);
  assert.match(APP_SOURCE, /assistant-thread-empty assistant-intake-start/);
  assert.doesNotMatch(APP_SOURCE, /intake-intro:/);
});
