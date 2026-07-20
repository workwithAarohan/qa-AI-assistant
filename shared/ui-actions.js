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

export function canonicalUiAction(action) {
  return ACTION_LOOKUP.get(String(action || '').trim().toLowerCase()) || null;
}

export function uiActionPromptList() {
  return UI_ACTIONS.map(action => `"${action}"`).join(', ');
}

