import test from 'node:test';
import assert from 'node:assert/strict';
import { routeAssistantMessage } from '../../scripts/assistant/assistant-router.js';

test('general application questions escape an attached plan context', () => {
  const decision = routeAssistantMessage({
    text: 'What does the Projects module do?',
    context: { type: 'plan', entityId: 'plan-1', label: 'Login plan' },
  });
  assert.equal(decision.route, 'general');
});

test('plan and run follow-ups retain their attached evidence context', () => {
  assert.equal(routeAssistantMessage({
    text: 'Why was this dependency included?',
    context: { type: 'plan', entityId: 'plan-1' },
  }).route, 'explanation');
  assert.equal(routeAssistantMessage({
    text: 'Which step failed and what evidence was captured?',
    context: { type: 'run', entityId: 'run-1' },
  }).route, 'explanation');
});

test('incomplete Test Design intake stays scoped while general knowledge remains available', () => {
  const session = { title: 'Untitled feature session', goal: '' };
  assert.equal(routeAssistantMessage({
    text: 'I am testing team invitations and the success message must be visible.',
    context: { type: 'test_design', entityId: 'session-1' },
    session,
  }).route, 'test_design');
  assert.equal(routeAssistantMessage({
    text: 'Tell me about the TestApp application.',
    context: { type: 'test_design', entityId: 'session-1' },
    session,
  }).route, 'general');
});

test('provisional Test Design intake messages remain in the hidden intake workflow', () => {
  assert.equal(routeAssistantMessage({
    text: 'Test team invitations and verify a visible pending invitation.',
    context: { type: 'test_design_intake', entityId: 'intake-1' },
  }).route, 'test_design_intake');
});
