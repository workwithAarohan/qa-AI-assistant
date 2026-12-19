import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { executePlan } from "../../scripts/enterprise-execution/execute-plan.mjs";
const executablePath = process.env.AEGIS_CHROMIUM_PATH;
async function fixture(html, work) {
  const server = http.createServer((_, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await work(origin);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
const manifest = (origin) => ({
  schemaVersion: 1,
  targetUrl: origin,
  allowedOrigins: [origin],
  steps: [
    { action: "navigate", value: "/" },
    { action: "assertText", selector: "#result", value: "Payment successful" },
  ],
});
test("executes an exact visible outcome without a model call", async () =>
  fixture('<p id="result">Payment successful</p>', async (origin) => {
    const result = await executePlan(manifest(origin), { executablePath });
    assert.equal(result.status, "PASSED");
    assert.equal(result.steps.length, 2);
  }));
test("Enter submits a real form and other keyboard commands are rejected", async () =>
  fixture('<form onsubmit="event.preventDefault();document.querySelector(\'#result\').innerText=document.querySelector(\'#task\').value"><input id="task"><p id="result"></p></form>', async (origin) => {
    const plan = manifest(origin);
    plan.steps.splice(1, 0, { action: "fill", selector: "#task", value: "Payment successful" }, { action: "press", selector: "#task", value: "Enter" });
    const result = await executePlan(plan, { executablePath });
    assert.equal(result.status, "PASSED");
    assert.equal(result.steps.length, 4);
    plan.steps[2].value = "Control+L";
    await assert.rejects(() => executePlan(plan), /only Enter/);
  }));
test("hidden descendant text cannot make an assertion pass", async () =>
  fixture(
    '<p id="result">Payment failed<span hidden>Payment successful</span></p>',
    async (origin) => {
      const result = await executePlan(manifest(origin), { executablePath });
      assert.equal(result.status, "FAILED");
      assert.equal(result.steps[1].status, "FAILED");
    },
  ));
test("rejects absolute navigation and script actions before opening a browser", async () => {
  const value = manifest("http://127.0.0.1:4001");
  value.steps[0].value = "http://example.com";
  await assert.rejects(() => executePlan(value), /Navigation/);
  value.steps[0] = { action: "evaluate", value: "alert(1)" };
  await assert.rejects(() => executePlan(value), /navigation/);
});
test("a total timeout produces an infrastructure error", async () =>
  fixture('<p id="result">Not ready</p>', async (origin) => {
    const result = await executePlan(manifest(origin), {
      executablePath,
      timeoutMs: 200,
    });
    assert.equal(result.status, "ERROR");
  }));

test("text assertions on select controls use the selected option", async () =>
  fixture(
    '<select id="result"><option selected>Approved</option><option>Rejected</option></select>',
    async (origin) => {
      const plan = manifest(origin);
      plan.steps[1].value = "Approved";
      const result = await executePlan(plan, { executablePath });
      assert.equal(result.status, "PASSED");
    },
  ));
