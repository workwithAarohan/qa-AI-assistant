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
  assert.match(html, /data-workspace-tab="runs"/);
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
  assert.doesNotMatch(app, /onclick=/);
  assert.doesNotMatch(app, /Object\.assign\(globalThis/);
});
