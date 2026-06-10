export function now() {
  const date = new Date();
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function actionAttrs(action, args = [], { event = false, stop = false } = {}) {
  const encodedArgs = encodeURIComponent(JSON.stringify(args));
  return `data-action="${action}" data-args="${encodedArgs}"${event ? ' data-pass-event="true"' : ''}${stop ? ' data-stop-propagation="true"' : ''}`;
}

export function bindActions(actions) {
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    if (target.dataset.stopPropagation === 'true') event.stopPropagation();
    const action = actions[target.dataset.action];
    if (!action) return;
    const args = JSON.parse(decodeURIComponent(target.dataset.args || '%5B%5D'));
    if (target.dataset.passEvent === 'true') args.unshift(event);
    action(...args);
  });
}

export function toast(message) {
  const element = document.createElement('div');
  element.className = 'toast';
  element.textContent = message;
  document.body.appendChild(element);
  setTimeout(() => element.remove(), 2200);
}
