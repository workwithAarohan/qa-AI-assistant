function renderMarkdown(text) {
  return text
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,'<em style="color:var(--accent-h);font-style:normal">$1</em>')
    .replace(/`(.+?)`/g,'<code style="font-family:var(--mono);background:var(--surface3);padding:1px 5px;border-radius:3px;font-size:11px">$1</code>')
    .replace(/\n/g,'<br>');
}

export { renderMarkdown };
