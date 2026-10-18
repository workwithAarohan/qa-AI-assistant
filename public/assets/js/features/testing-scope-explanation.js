function linkedEvidence(recommendation, intake) {
  const ids = new Set(recommendation?.evidenceIds || []);
  return (intake?.reconnaissance?.browserEvidence || []).filter(item => ids.has(item.id));
}

function observedControlName(item) {
  const text = String(item?.text || '');
  if (!/^(?:input|select|button|textarea|a)\b/i.test(text)) return null;
  const label = text.match(/\blabelled "([^"]+)"/i)?.[1]
    || text.match(/\bcontaining "([^"]+)"/i)?.[1];
  if (label && label.length <= 40) return label;
  if (/^input\b/i.test(text)) return 'an input field';
  if (/^select\b/i.test(text)) return 'a choice menu';
  if (/^button\b/i.test(text)) return 'an action button';
  return null;
}

export function testingScopeExplanation(recommendation, intake) {
  const evidence = linkedEvidence(recommendation, intake);
  const observedRoute = evidence.find(item => item.kind === 'route');
  const observedName = observedRoute?.text?.match(/loaded as "([^"]+)"/i)?.[1] || null;
  const pageName = observedName && !/^https?:\/\//i.test(observedName) ? observedName : 'the feature page';
  const controls = [...new Set(evidence.filter(item => item.kind === 'element')
    .map(observedControlName).filter(Boolean))].slice(0, 3);
  const hasNetwork = evidence.some(item => item.kind === 'network_request');

  switch (recommendation?.type) {
    case 'UI':
      return {
        reason: 'Browser tests can check the steps people take and the result they see.',
        basis: observedRoute
          ? `I opened ${pageName}${controls.length ? ` and found ${controls.join(', ')}` : ''}.`
          : 'Your requirements describe a page or form people use directly.',
      };
    case 'API':
      return {
        reason: 'A separate service check could confirm the information the page relies on.',
        basis: hasNetwork
          ? 'I saw the page exchange information with the application.'
          : 'Your requirements describe behavior handled behind the page.',
      };
    case 'DATA_VALIDATION':
      return {
        reason: 'A data check could confirm that saved information matches what users see.',
        basis: hasNetwork
          ? 'The page requests information and displays records or counts.'
          : 'Your requirements connect saved information with displayed records or counts.',
      };
    case 'PERFORMANCE':
      return {
        reason: 'A speed or load check could measure the target you specified.',
        basis: recommendation.evidenceTier === 'qa_confirmed'
          ? 'You supplied a measurable target for this feature.'
          : 'Your requirements include a measurable speed or load target.',
      };
    default:
      return { reason: 'This check follows the behavior described in your sources.', basis: '' };
  }
}
