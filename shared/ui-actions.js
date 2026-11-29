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
const ACTION_LOOKUP = new Map(UI_ACTIONS.map(action => [action.toLowerCase(), action]));

export function canonicalUiAction(action) {
  const raw = String(action || '').trim().toLowerCase();
  return ACTION_LOOKUP.get(raw) || GENERATED_ACTION_ALIASES.get(raw) || null;
}

export function normalizeGeneratedUiAction(action) {
  const raw = String(action || '').trim();
  return canonicalUiAction(raw) || raw;
}

export function uiActionPromptList() {
  return UI_ACTIONS.map(action => `"${action}"`).join(', ');
}
