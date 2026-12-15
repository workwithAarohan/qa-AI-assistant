import { readFile, writeFile, mkdir } from "node:fs/promises";
const { chromium } = await import(
  process.env.AEGIS_PLAYWRIGHT_PATH || "playwright"
);
const base = "http://localhost:4200",
  org = "00000000-0000-0000-0000-000000000011",
  project = "00000000-0000-0000-0000-000000000021";
const directory = "control-plane/.local-run";
await mkdir(directory, { recursive: true });
try {
  const existing = JSON.parse(
    await readFile(directory + "/demo-execution.json", "utf8"),
  );
  console.log(
    "Existing checkout execution demo preserved:",
    existing.applicationName,
  );
  process.exit(0);
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
if (!process.env.AEGIS_DEV_SSO_PASSWORD)
  throw Error("Set AEGIS_DEV_SSO_PASSWORD locally");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.AEGIS_CHROMIUM_PATH
    ? { executablePath: process.env.AEGIS_CHROMIUM_PATH }
    : {}),
});
async function login(username) {
  const page = await browser.newPage();
  await page.goto(base + "/oauth2/authorization/aegis");
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(process.env.AEGIS_DEV_SSO_PASSWORD);
  await page.locator("#kc-login").click();
  await page.locator("h1").filter({ hasText: "Test Library" }).waitFor();
  return page;
}
async function get(page, path) {
  const response = await page.request.get(base + path);
  if (!response.ok()) throw Error(`Read failed: ${response.status()}`);
  return response.json();
}
async function post(page, path, data) {
  const session = await get(page, "/api/session");
  const response = await page.request.post(base + path, {
    data,
    headers: { [session.csrfHeaderName]: session.csrfToken },
  });
  if (!response.ok())
    throw Error(`Demo setup failed (${response.status()}): ${path}`);
  return response.json();
}
try {
  const alice = await login("alice"),
    bob = await login("bob");
  const root = `/api/organizations/${org}/projects/${project}`;
  const apps = await get(bob, root + "/applications");
  const applicationName = "[Demo] Checkout simulator";
  const app =
    apps.find((x) => x.name === applicationName) ||
    (await post(bob, root + "/applications", { name: applicationName }));
  const pools = await get(bob, root + "/runner-pools");
  const pool =
    pools.find((x) => x.name === "Local checkout runner") ||
    (await post(bob, root + "/runner-pools", {
      name: "Local checkout runner",
      mode: "HOSTED",
    }));
  const appRoot = root + `/applications/${app.id}`,
    environments = [];
  for (const [name, origin] of [
    ["Healthy checkout", "http://127.0.0.1:4001"],
    ["Seeded regression", "http://127.0.0.1:4002"],
  ]) {
    const existing = (await get(bob, appRoot + "/environments")).find(
      (x) => x.name === name,
    );
    const env =
      existing ||
      (await post(bob, appRoot + "/environments", {
        name,
        classification: "DEVELOPMENT",
        configuration: {
          targetUrl: origin + "/checkout",
          allowedOrigins: [origin],
          secretReferences: [],
          runnerPoolId: pool.id,
        },
      }));
    for (const permission of ["RUN_REQUEST", "RUN_CANCEL_OWN"])
      await post(bob, appRoot + `/environments/${env.id}/grants`, {
        userId: "00000000-0000-0000-0000-000000000002",
        teamId: null,
        permission,
      });
    environments.push(env);
  }
  const library = appRoot + "/library",
    sourceReference = "demo://checkout-execution/v1/payment-confirmation";
  let draft = (await get(alice, library + "/drafts")).find(
    (x) => x.definition.sourceReference === sourceReference,
  );
  if (!draft)
    draft = await post(alice, library + "/drafts", {
      definition: {
        featureName: "Payment confirmation",
        title: "Sandbox card payment displays confirmation",
        objective:
          "A valid sandbox card produces a successful payment confirmation. The regression environment deliberately violates this outcome.",
        preconditions: [
          "The simulator is running with one demo product in the cart.",
          "The simulator uses its default valid sandbox card.",
        ],
        expectedResults: ['#payment-status displays "Payment successful"'],
        dependencies: [],
        priority: "high",
        sourceReference,
      },
    });
  if (!draft.publishedCaseId) {
    if (!draft.submitted)
      draft = await post(alice, library + `/drafts/${draft.id}/submit`, {
        revision: draft.revision,
      });
    const decision = await post(bob, library + `/drafts/${draft.id}/review`, {
      revision: draft.revision,
      definitionHash: draft.definitionHash,
      decision: "PUBLISHED",
      note: "Reviewed against the bundled sandbox simulator and its controlled regression variant.",
    });
    draft.publishedCaseId = decision.caseId;
    draft.publishedVersion = decision.version;
  }
  const caseId = draft.publishedCaseId,
    planRoot = library + `/cases/${caseId}/plans`;
  let plan = (await get(bob, planRoot)).find(
    (x) => x.decision === "APPROVED" && !x.stale,
  );
  if (!plan) {
    plan = await post(alice, planRoot, {
      definitionVersion: draft.publishedVersion,
      definitionHash: draft.definitionHash,
      steps: [
        {
          action: "navigate",
          selector: "",
          value: "/",
          secretReference: "",
          expectedResult: null,
        },
        {
          action: "click",
          selector: "#pay-now",
          value: "",
          secretReference: "",
          expectedResult: null,
        },
        {
          action: "assertText",
          selector: "#payment-status",
          value: "Payment successful",
          secretReference: "",
          expectedResult: 1,
        },
      ],
    });
    plan = await post(bob, planRoot + `/${plan.id}/review`, {
      planHash: plan.planHash,
      decision: "APPROVED",
      note: "Selectors and exact visible confirmation assertion checked against the bundled simulator.",
    });
  }
  // Each target uses its configured entry path. The navigation step stays relative.
  const credential = await post(
    bob,
    root + `/runner-pools/${pool.id}/credentials`,
    {},
  );
  await writeFile(directory + "/demo-runner.token", credential.token, {
    mode: 0o600,
    flag: "wx",
  });
  await writeFile(
    directory + "/demo-execution.json",
    JSON.stringify(
      {
        applicationName,
        applicationId: app.id,
        poolId: pool.id,
        credentialId: credential.id,
        caseId,
        planId: plan.id,
        environments,
      },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );
  console.log(
    "Checkout demo prepared. Select Acme → Payments → " + applicationName + ".",
  );
} finally {
  await browser.close();
}
