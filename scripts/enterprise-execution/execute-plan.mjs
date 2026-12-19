const { chromium } = await import(
  process.env.AEGIS_PLAYWRIGHT_PATH || "playwright"
);
const actions = new Set([
  "navigate",
  "click",
  "fill",
  "select",
  "press",
  "assertText",
  "assertVisible",
  "assertUrl",
]);
function validate(manifest) {
  if (
    manifest.steps?.[0]?.action !== "navigate" ||
    !manifest.steps?.some((step) => step.action?.startsWith("assert"))
  )
    throw Error("Plan needs navigation and assertions");
  if (
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.steps) ||
    manifest.steps.length < 2 ||
    manifest.steps.length > 200
  )
    throw Error("Unsupported plan schema");
  const target = new URL(manifest.targetUrl);
  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.username ||
    target.password
  )
    throw Error("Invalid target URL");
  const origins = new Set(manifest.allowedOrigins);
  if (!origins.has(target.origin)) throw Error("Target origin not allowed");
  for (const step of manifest.steps) {
    if (!actions.has(step.action) || step.secretReference)
      throw Error("Unsupported action or unresolved secret");
    if (step.action === "press" && (step.value !== "Enter" || !step.selector))
      throw Error("Press supports only Enter on an element");
    if (["navigate", "assertUrl"].includes(step.action)) {
      if (
        !step.value.startsWith("/") ||
        step.value.startsWith("//") ||
        step.value.includes("\\") ||
        new URL(step.value, target).origin !== target.origin
      )
        throw Error("Navigation must stay on the target origin");
    }
  }
  return { target, origins };
}
export async function executePlan(
  manifest,
  { executablePath, timeoutMs = 60000, signal } = {},
) {
  const { target, origins } = validate(manifest);
  const started = Date.now();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  let context;
  let timer;
  const results = [];
  let blocked = false;
  let timedOut = false;
  let infrastructure = false;
  let abort;
  try {
    context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    context.setDefaultTimeout(5000);
    context.setDefaultNavigationTimeout(10000);
    if (!context.routeWebSocket)
      throw Error("Runner requires WebSocket interception support");
    await context.routeWebSocket("**/*", (socket) => {
      blocked = true;
      socket.close();
    });
    abort = () => {
      void browser.close().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) throw Error("Execution cancelled");
    await context.route("**/*", (route) => {
      let allowed = false;
      try {
        allowed = origins.has(new URL(route.request().url()).origin);
      } catch {}
      if (!allowed) {
        blocked = true;
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });
    // A closed context interrupts a stuck action as well as normal navigation.
    timer = setTimeout(
      () => {
        timedOut = true;
        void browser.close().catch(() => {});
      },
      Math.min(timeoutMs, 90000),
    );
    const page = await context.newPage();
    page.on("popup", (popup) => {
      blocked = true;
      void popup.close();
    });
    page.on("download", (download) => {
      blocked = true;
      void download.cancel();
    });
    for (const [index, step] of manifest.steps.entries()) {
      const begin = Date.now();
      let status = "PASSED";
      try {
        const locator = step.selector ? page.locator(step.selector) : null;
        switch (step.action) {
          case "navigate":
            await page.goto(new URL(step.value, target).href);
            break;
          case "click":
            await locator.click();
            break;
          case "fill":
            await locator.fill(step.value || "");
            break;
          case "select":
            await locator.selectOption(step.value);
            break;
          case "press":
            await locator.press("Enter");
            break;
          case "assertVisible":
            await locator.waitFor({ state: "visible" });
            break;
          case "assertUrl":
            await page.waitForURL(new URL(step.value, target).href);
            break;
          case "assertText": {
            // innerText excludes hidden descendants; textContent can falsely pass.
            const until = Date.now() + 5000;
            let matched = false;
            while (Date.now() < until) {
              if (
                (await locator.count()) === 1 &&
                (await locator.isVisible()) &&
                (await locator.evaluate((element) =>
                  element.tagName === "SELECT"
                    ? Array.from(element.selectedOptions)
                        .map((option) => option.label)
                        .join("\n")
                    : element.innerText,
                )) === step.value
              ) {
                matched = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            if (!matched) throw Error("Expected visible text did not match");
            break;
          }
        }
        if (blocked) throw Error("Network or browser policy blocked an action");
      } catch {
        status = "FAILED";
        if (step.action === "navigate" || page.isClosed())
          infrastructure = true;
      }
      results.push({
        step: index + 1,
        action: step.action,
        status,
        durationMs: Date.now() - begin,
      });
      if (status === "FAILED") break;
    }
    return {
      status:
        timedOut || blocked || infrastructure || signal?.aborted
          ? "ERROR"
          : results.length === manifest.steps.length &&
              results.every((x) => x.status === "PASSED") &&
              !blocked
            ? "PASSED"
            : "FAILED",
      durationMs: Date.now() - started,
      steps: results,
    };
  } catch {
    return {status:'ERROR',durationMs:Date.now()-started,steps:results};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await browser.close().catch(() => {});
  }
}
