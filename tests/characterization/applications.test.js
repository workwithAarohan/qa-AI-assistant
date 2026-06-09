import test from 'node:test';
import assert from 'node:assert/strict';
import { getApp, loadApps } from '../../scripts/applications/registry.js';
import { loadModulesForApp, parseScenariosFromDoc } from '../../scripts/applications/module-catalog.js';

test('application registry resolves configured applications', () => {
  const apps = loadApps();
  assert.ok(apps.length >= 2);
  assert.equal(getApp('dataapp', apps).id, 'dataapp');
  assert.equal(getApp('missing', apps).id, apps[0].id);
});

test('module catalog parses documented scenarios and cached previews', () => {
  const app = getApp('testapp');
  const modules = loadModulesForApp(app);
  assert.ok(modules.length > 0);
  assert.ok(modules.every(module => Array.isArray(module.scenarios)));
  assert.ok(modules.every(module => Number.isInteger(module.cachedCount)));
});

test('scenario parser preserves module identity', () => {
  const scenarios = parseScenariosFromDoc({
    name: 'login',
    content: '## Test Scenarios\n- valid_login: Logs in successfully\n',
  });
  assert.deepEqual(scenarios, [{
    id: 'valid_login',
    name: 'valid login',
    description: 'Logs in successfully',
    module: 'login',
  }]);
});

