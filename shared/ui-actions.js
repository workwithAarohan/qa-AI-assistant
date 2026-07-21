export const UI_ACTIONS = Object.freeze([
  'navigate',
  'type',
  'fill',
  'click',
  'expect',
  'expectUrl',
  'assertText',
  'waitForNavigation',
  'wait',
  'select',
]);

const ACTION_LOOKUP = new Map(UI_ACTIONS.map(action => [action.toLowerCase(), action]));
const GENERATED_ACTION_ALIASES = new Map([
  ['goto', 'navigate'],
  ['navigateto', 'navigate'],
  ['page.goto', 'navigate'],
  ['page.click', 'click'],
  ['locator.click', 'click'],
  ['expecttext', 'assertText'],
  ['verifytext', 'assertText'],
  ['checktext', 'assertText'],
  ['verifyurl', 'expectUrl'],
  ['checkurl', 'expectUrl'],
  ['asserturl', 'expectUrl'],
]);

export function canonicalUiAction(action) {
  return ACTION_LOOKUP.get(String(action || '').trim().toLowerCase()) || null;
}

export function normalizeGeneratedUiAction(action) {
  const raw = String(action || '').trim();
  return canonicalUiAction(raw) || GENERATED_ACTION_ALIASES.get(raw.toLowerCase()) || raw;
}

export function uiActionPromptList() {
  return UI_ACTIONS.map(action => `"${action}"`).join(', ');
}
