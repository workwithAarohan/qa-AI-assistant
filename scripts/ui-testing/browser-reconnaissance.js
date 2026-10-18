import crypto from 'crypto';

export const RECONNAISSANCE_VERSION = 1;

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function sameOriginRoute(candidate, baseUrl) {
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(candidate, base);
    if (resolved.origin !== base.origin) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function documentedRoutes(sourceSummaries, baseUrl) {
  const candidates = sourceSummaries.flatMap(summary => summary.routes || []);
  const routes = unique(candidates.map(candidate => sameOriginRoute(candidate, baseUrl)));
  return routes.length ? routes : [baseUrl];
}

function documentedSelectors(sourceSummaries) {
  const definitions = sourceSummaries.flatMap(summary => summary.selectorDefinitions || []);
  const selectors = sourceSummaries.flatMap(summary => summary.selectors || []);
  const bySelector = new Map();
  for (const definition of definitions) {
    if (!definition?.selector) continue;
    bySelector.set(definition.selector, definition);
  }
  for (const selector of selectors) {
    if (!bySelector.has(selector)) {
      bySelector.set(selector, { selector, label: selector, evidenceId: null });
    }
  }
  return [...bySelector.values()];
}

function normalizedWords(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function selectorForFact(fact, definitions) {
  const text = normalizedWords(fact?.text);
  const candidates = definitions
    .map(definition => ({
      definition,
      label: normalizedWords(definition.label),
    }))
    .filter(candidate => candidate.label && text.includes(candidate.label))
    .sort((left, right) => right.label.length - left.label.length);
  return candidates[0]?.definition || null;
}

function parseListedOptions(text) {
  const match = String(text || '').match(/^(.+?)\s+are available (?:role choices|options)\b/i);
  if (!match) return [];
  return unique(match[1]
    .replace(/\b(?:and|or)\b/gi, ',')
    .split(',')
    .map(value => value.replace(/^[-*]\s*/, '').trim())
    .filter(value => /^[a-z][a-z0-9 _-]{0,30}$/i.test(value)));
}

function requirementExpectations(sourceAnalysis, definitions) {
  const expectations = [];
  for (const fact of sourceAnalysis.facts || []) {
    if (fact.kind !== 'requirement') continue;
    const definition = selectorForFact(fact, definitions);
    const options = parseListedOptions(fact.text);
    if (options.length) {
      const roleDefinition = definition
        || definitions.find(candidate => /\brole\b/i.test(candidate.label || ''));
      if (roleDefinition) {
        expectations.push({
          type: 'options',
          selector: roleDefinition.selector,
          expected: options,
          sourceEvidenceIds: [fact.id],
          requirement: fact.text,
        });
      }
    }

    const selected = String(fact.text || '').match(/\b([a-z][a-z0-9 _-]{0,30}) selected as (?:the )?default\b/i)?.[1];
    if (selected) {
      const roleDefinition = definition
        || definitions.find(candidate => /\brole\b/i.test(candidate.label || ''));
      if (roleDefinition) {
        expectations.push({
          type: 'selected_option',
          selector: roleDefinition.selector,
          expected: selected.trim(),
          sourceEvidenceIds: [fact.id],
          requirement: fact.text,
        });
      }
    }

    if (definition && /\ban empty\b.+\bfield\b/i.test(fact.text || '')) {
      expectations.push({
        type: 'empty_value',
        selector: definition.selector,
        expected: '',
        sourceEvidenceIds: [fact.id],
        requirement: fact.text,
      });
    }

    if (definition
      && /\b(?:is|are|must be)\s+visible\b/i.test(fact.text || '')
      && !/\b(?:not|no)\s+(?:be\s+)?visible\b/i.test(fact.text || '')) {
      expectations.push({
        type: 'visible',
        selector: definition.selector,
        expected: true,
        sourceEvidenceIds: [fact.id],
        requirement: fact.text,
      });
    }
  }
  return expectations;
}

export async function captureRouteEvidence(url, { launchBrowser } = {}) {
  const launch = launchBrowser || (async () => {
    const { chromium } = await import('playwright');
    return chromium.launch({ headless: true });
  });
  const browser = await launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  const networkFailures = [];
  const networkRequests = [];
  const observedRequests = new Map();
  const routeOrigin = new URL(url).origin;
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500));
  });
  page.on('requestfailed', request => {
    networkFailures.push({
      url: request.url(),
      error: request.failure()?.errorText || 'Request failed',
    });
  });
  page.on('request', request => {
    if (!['xhr', 'fetch'].includes(request.resourceType())) return;
    let requestUrl;
    try {
      const parsed = new URL(request.url());
      requestUrl = `${parsed.origin}${parsed.pathname}`;
    } catch {
      return;
    }
    const record = {
      url: requestUrl,
      method: request.method(),
      resourceType: request.resourceType(),
      sameOrigin: new URL(request.url()).origin === routeOrigin,
      status: null,
      trigger: 'documented_route_load',
    };
    observedRequests.set(request, record);
    networkRequests.push(record);
  });
  page.on('response', response => {
    const record = observedRequests.get(response.request());
    if (record) record.status = response.status();
  });

  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 8000 });
    const snapshot = await page.evaluate(() => {
      const candidates = document.querySelectorAll([
        '[id]',
        'input',
        'select',
        'textarea',
        'button',
        'a[href]',
        '[role]',
        'h1',
        'h2',
      ].join(','));
      const seen = new Set();
      const elements = [];
      for (const element of candidates) {
        const selector = element.id ? `#${element.id}` : null;
        const key = selector || `${element.tagName}:${element.getAttribute('name') || ''}:${element.textContent?.trim().slice(0, 40) || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const label = element.id
          ? document.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent?.trim()
          : null;
        const options = element instanceof HTMLSelectElement
          ? [...element.options].map(option => ({
              value: option.value,
              label: option.textContent?.trim() || option.value,
              selected: option.selected,
            }))
          : [];
        elements.push({
          selector,
          tag: element.tagName.toLowerCase(),
          type: element.getAttribute('type') || null,
          role: element.getAttribute('role') || null,
          name: element.getAttribute('name') || null,
          label: label || element.getAttribute('aria-label') || null,
          text: element.textContent?.trim().slice(0, 160) || null,
          placeholder: element.getAttribute('placeholder') || null,
          value: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
            ? (element.type === 'password' ? null : element.value.slice(0, 160))
            : null,
          checked: element instanceof HTMLInputElement && ['checkbox', 'radio'].includes(element.type)
            ? element.checked
            : null,
          href: element.getAttribute('href') || null,
          visible: style.display !== 'none'
            && style.visibility !== 'hidden'
            && Number(style.opacity || 1) !== 0
            && rect.width > 0
            && rect.height > 0,
          enabled: !element.disabled,
          options,
        });
        if (elements.length >= 200) break;
      }
      return {
        url: window.location.href,
        title: document.title,
        heading: document.querySelector('h1')?.textContent?.trim() || null,
        domSnapshot: document.documentElement.outerHTML,
        elements,
      };
    });
    return {
      ...snapshot,
      requestedUrl: url,
      status: response?.status() || null,
      ok: response ? response.ok() : true,
      consoleErrors,
      networkFailures,
      networkRequests,
      error: null,
    };
  } catch (error) {
    return {
      requestedUrl: url,
      url: page.url() || url,
      title: null,
      heading: null,
      domSnapshot: null,
      elements: [],
      status: null,
      ok: false,
      consoleErrors,
      networkFailures,
      networkRequests,
      error: error.message,
    };
  } finally {
    await browser.close();
  }
}

export function createBrowserReconnaissanceService({
  adapterRegistry,
  getApplication,
  captureRoute = captureRouteEvidence,
} = {}) {
  if (!adapterRegistry) throw new Error('A test-environment adapter registry is required.');
  if (typeof getApplication !== 'function') throw new Error('An application resolver is required.');

  async function inspect(appId, sourceAnalysis) {
    const app = getApplication(appId);
    const adapter = adapterRegistry.resolve(app);
    const base = {
      version: RECONNAISSANCE_VERSION,
      status: 'inspecting',
      inputHash: sourceAnalysis.inputHash,
      adapterId: adapter?.id || null,
      adapterVersion: adapter?.version || null,
      routes: [],
      browserEvidence: [],
      mismatches: [],
      environmentStatus: 'checking',
      browserContextAvailable: false,
      fallbackReason: null,
      inspectedAt: null,
    };
    if (!adapter) {
      return {
        ...base,
        status: 'blocked',
        environmentStatus: 'not_configured',
        fallbackReason: 'No test-environment adapter is configured for this application.',
        mismatches: [{
          id: 'environment_adapter_missing',
          type: 'environment',
          blocking: true,
          requirement: 'State-changing validation requires an application reset adapter.',
          application: 'No test-environment adapter is configured for this application.',
          action: 'Configure a reset and seed adapter before generating executable UI tests.',
        }],
        inspectedAt: new Date().toISOString(),
      };
    }

    try {
      await adapter.healthCheck();
    } catch (error) {
      return {
        ...base,
        status: 'blocked',
        environmentStatus: 'unavailable',
        fallbackReason: error.message,
        mismatches: [{
          id: 'environment_unavailable',
          type: 'environment',
          blocking: true,
          requirement: 'The documented application must be available for browser reconnaissance.',
          application: error.message,
          action: 'Start or repair the application environment, then recheck it.',
        }],
        inspectedAt: new Date().toISOString(),
      };
    }

    const routeUrls = documentedRoutes(sourceAnalysis.sourceSummaries, app.baseUrl);
    const routes = [];
    for (const routeUrl of routeUrls) {
      try {
        routes.push(await captureRoute(routeUrl));
      } catch (error) {
        routes.push({
          requestedUrl: routeUrl,
          url: routeUrl,
          title: null,
          heading: null,
          domSnapshot: null,
          elements: [],
          status: null,
          ok: false,
          consoleErrors: [],
          networkFailures: [],
          error: error.message,
        });
      }
    }
    const browserEvidence = [];
    routes.forEach((route, routeIndex) => {
      route.evidenceId = `browser:route:${routeIndex + 1}`;
      browserEvidence.push({
        id: route.evidenceId,
        kind: 'route',
        route: route.requestedUrl,
        text: route.ok
          ? `${route.requestedUrl} loaded as "${route.heading || route.title || route.url}".`
          : `${route.requestedUrl} could not be loaded: ${route.error || `HTTP ${route.status}`}.`,
      });
      route.elements = route.elements.map((element, elementIndex) => {
        const evidenceId = `browser:element:${routeIndex + 1}:${elementIndex + 1}`;
        browserEvidence.push({
          id: evidenceId,
          kind: 'element',
          route: route.requestedUrl,
          selector: element.selector,
          text: `${element.tag}${element.selector ? ` ${element.selector}` : ''}${element.label ? ` labelled "${element.label}"` : ''}${element.text ? ` containing "${element.text}"` : ''}${element.options?.length ? ` with options ${element.options.map(option => option.label).join(', ')}` : ''}.`,
        });
        return { ...element, evidenceId };
      });
      route.networkRequests = (route.networkRequests || []).map((request, requestIndex) => {
        const evidenceId = `browser:request:${routeIndex + 1}:${requestIndex + 1}`;
        browserEvidence.push({
          id: evidenceId,
          kind: 'network_request',
          route: route.requestedUrl,
          ...request,
          text: `${request.method} ${request.url} (${request.resourceType}, ${request.status ?? 'no response'}), observed during documented route load.`,
        });
        return { ...request, evidenceId };
      });
    });

    const captureFailures = routes.filter(route => !!route.error);
    if (captureFailures.length) {
      const snapshotHash = crypto.createHash('sha256').update(JSON.stringify(routes.map(route => ({
        requestedUrl: route.requestedUrl,
        url: route.url,
        status: route.status,
        error: route.error,
      })))).digest('hex');
      return {
        ...base,
        status: 'documents_only',
        environmentStatus: 'browser_context_unavailable',
        browserContextAvailable: false,
        fallbackReason: captureFailures.map(route => route.error).join('; ').slice(0, 1000),
        routes,
        browserEvidence,
        mismatches: captureFailures.map((route, index) => ({
          id: `browser_context_unavailable_${index + 1}`,
          type: 'browser_context_unavailable',
          blocking: false,
          requirement: `Browser context was requested for ${route.requestedUrl}.`,
          application: route.error,
          action: 'Continue from documents and recheck browser context before preflight.',
          browserEvidenceIds: [route.evidenceId],
        })),
        snapshotHash,
        inspectedAt: new Date().toISOString(),
      };
    }

    const mismatches = [];
    routes.forEach((route, routeIndex) => {
      if (!route.ok || (route.status && route.status >= 400)) {
        mismatches.push({
          id: `route_unavailable_${routeIndex + 1}`,
          type: 'route_missing',
          blocking: true,
          requirement: `The supplied sources require ${route.requestedUrl}.`,
          application: route.error || `The route returned HTTP ${route.status}.`,
          action: 'Make the documented route available before generating executable tests.',
          sourceEvidenceIds: sourceAnalysis.facts
            .filter(fact => fact.kind === 'route' && route.requestedUrl.endsWith(fact.route || ''))
            .map(fact => fact.id),
          browserEvidenceIds: [route.evidenceId],
        });
      }
    });
    const allElements = routes.flatMap(route => route.elements || []);
    const selectorDefinitions = documentedSelectors(sourceAnalysis.sourceSummaries);
    for (const definition of selectorDefinitions) {
      if (allElements.some(element => element.selector === definition.selector)) continue;
      mismatches.push({
        id: `selector_missing_${crypto.createHash('sha1').update(definition.selector).digest('hex').slice(0, 8)}`,
        type: 'selector_missing',
        blocking: true,
        requirement: `${definition.label || 'The documented control'} uses ${definition.selector}.`,
        application: `The selector ${definition.selector} was not found on any documented route.`,
        action: 'Update the application or correct the supplied selector before generating tests.',
        sourceEvidenceIds: definition.evidenceId ? [definition.evidenceId] : [],
        browserEvidenceIds: routes.map(route => route.evidenceId),
      });
    }
    for (const expectation of requirementExpectations(sourceAnalysis, selectorDefinitions)) {
      const element = allElements.find(candidate => candidate.selector === expectation.selector);
      if (!element) continue;
      let satisfied = true;
      let application = '';
      if (expectation.type === 'options') {
        const actual = (element.options || []).map(option => option.label);
        const normalizedActual = new Set(actual.map(normalizedWords));
        const missing = expectation.expected.filter(option => !normalizedActual.has(normalizedWords(option)));
        satisfied = !missing.length && element.enabled !== false;
        application = satisfied
          ? `${expectation.selector} is enabled with ${actual.join(', ')}.`
          : `${expectation.selector} exposes ${actual.join(', ') || 'no options'}${element.enabled === false ? ' and is disabled' : ''}.`;
      } else if (expectation.type === 'selected_option') {
        const selected = (element.options || []).find(option => option.selected)?.label || null;
        satisfied = normalizedWords(selected) === normalizedWords(expectation.expected);
        application = `${expectation.selector} currently selects ${selected || 'nothing'}.`;
      } else if (expectation.type === 'empty_value') {
        satisfied = String(element.value || '') === '';
        application = `${expectation.selector} currently contains ${element.value ? `"${element.value}"` : 'an empty value'}.`;
      } else if (expectation.type === 'visible') {
        satisfied = element.visible === true;
        application = `${expectation.selector} is ${element.visible ? 'visible' : 'hidden'}.`;
      }
      if (satisfied) continue;
      mismatches.push({
        id: `state_mismatch_${crypto.createHash('sha1').update(`${expectation.type}:${expectation.selector}`).digest('hex').slice(0, 8)}`,
        type: 'state_mismatch',
        blocking: true,
        requirement: expectation.requirement,
        application,
        action: 'Align the application state with the confirmed requirement before generating executable tests.',
        sourceEvidenceIds: expectation.sourceEvidenceIds,
        browserEvidenceIds: element.evidenceId ? [element.evidenceId] : [],
      });
    }

    const snapshotHash = crypto.createHash('sha256').update(JSON.stringify(routes.map(route => ({
      url: route.url,
      status: route.status,
      domSnapshot: route.domSnapshot,
      elements: route.elements.map(element => ({
        selector: element.selector,
        tag: element.tag,
        visible: element.visible,
        enabled: element.enabled,
        value: element.value,
        checked: element.checked,
        options: element.options,
      })),
    })))).digest('hex');
    return {
      ...base,
      status: mismatches.some(mismatch => mismatch.blocking) ? 'blocked' : 'ready',
      environmentStatus: 'ready',
      browserContextAvailable: true,
      fallbackReason: null,
      routes,
      browserEvidence,
      mismatches,
      snapshotHash,
      inspectedAt: new Date().toISOString(),
    };
  }

  return { inspect };
}
