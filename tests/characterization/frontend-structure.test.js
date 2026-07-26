import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

test('frontend shell loads extracted native modules and stylesheet', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.match(html, /assets\/styles\/app\.css/);
  assert.match(html, /type="module" src="\/assets\/js\/app\.js"/);
  assert.match(html, /id="sidebar"/);
  assert.match(html, /id="main-workspace"/);
  assert.match(html, /id="assistant-panel"/);
  assert.match(html, /id="ask-context-btn"[^>]+data-action="toggleAssistant"/);
  assert.match(html, /id="assistant-header-ready"/);
  assert.doesNotMatch(html, /id="assistant-bubble"/);
  assert.doesNotMatch(html, /id="assistant-ready-callout"/);
  assert.doesNotMatch(html, /data-action="closeAssistant"/);
  assert.match(html, /id="session-chat-actions"/);
  assert.match(html, /data-action="explainCurrentPlan"/);
  assert.match(html, /data-action="explainLatestResult"/);
  assert.match(html, /data-workspace-tab="overview"/);
  assert.match(html, /data-workspace-tab="test_assets"/);
  assert.match(html, /data-workspace-tab="test_design"/);
  assert.match(html, /data-workspace-tab="executions"/);
  assert.match(html, /data-workspace-tab="quality_insights"/);
  assert.match(html, /data-journey-stage="select"/);
  assert.match(html, /data-journey-stage="plan"/);
  assert.match(html, /data-journey-stage="run"/);
  assert.match(html, /id="active-run-bar"/);
  assert.match(html, /id="test-preview-drawer"/);
  assert.match(html, /id="run-history-panel"/);
  assert.match(html, /id="overview-panel"/);
  assert.match(html, /id="quality-insights-panel"/);
  assert.match(html, /id="execution-tabs"/);
  assert.match(html, /id="ui-library-groups"/);
  assert.match(html, /data-ui-action="run-all-cases"/);
  assert.match(html, /Review &amp; run/);
  assert.match(html, /data-ui-action="run-all-cases"/);
  assert.match(html, /id="preview-drawer-run"/);
  assert.match(html, /data-ui-action="modify-plan-selection"/);
  assert.match(html, /id="session-detail"/);
  assert.doesNotMatch(html, /id="new-session-dialog"/);
  assert.doesNotMatch(html, /<style>/);
  assert.doesNotMatch(html, /<script>\s/);
  assert.doesNotMatch(html, /onclick=/);
});

test('root prototype entrypoint no longer owns frontend logic', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(html.length < 30_000);
  assert.ok(fs.statSync('public/assets/js/app.js').size > 1_000);
});

test('frontend modules do not generate inline click handlers or global exports', () => {
  const app = fs.readFileSync('public/assets/js/app.js', 'utf8');
  const uiTesting = fs.readFileSync('public/assets/js/features/ui-testing.js', 'utf8');
  assert.doesNotMatch(app, /onclick=/);
  assert.doesNotMatch(app, /Object\.assign\(globalThis/);
  assert.match(app, /activeWorkspace === 'test_design' && !featureSessionId[\s\S]+createChatDraft/);
  assert.match(app, /function discussFeatureSession\(session\)[\s\S]+showFeatureSessionConversation\(session\)[\s\S]+setAssistantBadge/);
  assert.doesNotMatch(uiTesting, /name="targetUrl"/);
  assert.match(uiTesting, /data-session-content="context"/);
  assert.match(uiTesting, /data-session-content="cases"/);
  assert.match(uiTesting, /data-session-content="plan"/);
  assert.match(uiTesting, /data-session-content="run"/);
  assert.match(uiTesting, /data-session-content="promote"/);
  assert.match(uiTesting, /data-ui-action="delete-session-artifact"/);
  assert.doesNotMatch(uiTesting, /<label class="session-promotion-row[^>]*"><input type="checkbox"/);
});
