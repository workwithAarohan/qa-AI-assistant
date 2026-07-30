import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure } from '../../scripts/failure-classifier.js';

test('unverified generated assertion is an automation issue when expected text exists elsewhere', () => {
  const result = classifyFailure(
    { action: 'assertText', selector: '#member-list', value: 'This person already has access' },
    'Text validation failed. Expected "This person already has access" but found "members"',
    [],
    { unverifiedPlan: true, liveDom: 'div #invite-error "This person already has access"' },
  );

  assert.equal(result.type, 'AUTOMATION');
  assert.equal(result.decision, 'HEAL');
});

test('unverified generated assertion is a possible defect when the expected outcome is absent', () => {
  const result = classifyFailure(
    { action: 'assertText', selector: '#invite-success', value: 'Invitation sent' },
    'Text validation failed. Expected "Invitation sent" but found ""',
    [],
    { unverifiedPlan: true, liveDom: 'button #send-invite-btn "Send invitation"' },
  );

  assert.equal(result.type, 'ASSERTION');
  assert.equal(result.decision, 'BUG_REPORT');
});
