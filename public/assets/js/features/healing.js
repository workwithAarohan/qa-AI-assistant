const PRESENTATIONS = Object.freeze({
  AUTOMATION: { bg:'rgba(245,158,11,0.08)', border:'rgba(245,158,11,0.2)', text:'var(--amber)', label:'Automation failure — selector may have changed' },
  FUNCTIONAL: { bg:'var(--red-dim)', border:'rgba(239,68,68,0.2)', text:'var(--red)', label:'Application bug detected' },
  ASSERTION: { bg:'var(--red-dim)', border:'rgba(239,68,68,0.2)', text:'var(--red)', label:'Assertion failed — real bug' },
  NAVIGATION: { bg:'var(--red-dim)', border:'rgba(239,68,68,0.2)', text:'var(--red)', label:'Navigation bug' },
  NETWORK: { bg:'var(--sky-dim)', border:'rgba(56,189,248,0.2)', text:'var(--sky)', label:'Network error' },
  UNKNOWN: { bg:'var(--surface3)', border:'var(--border)', text:'var(--t2)', label:'Unknown cause' },
});

export function healingPresentation(type) {
  return PRESENTATIONS[type] || PRESENTATIONS.UNKNOWN;
}

