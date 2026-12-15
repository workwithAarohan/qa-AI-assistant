import { readFile } from "node:fs/promises";
import { executePlan } from "./execute-plan.mjs";
const base = process.env.AEGIS_RUNNER_API || "http://127.0.0.1:8080";
if (
  !/^https:\/\//.test(base) &&
  !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)
)
  throw Error("Use HTTPS or a local control-plane URL");
const token =
  process.env.AEGIS_RUNNER_TOKEN ||
  (process.env.AEGIS_RUNNER_TOKEN_FILE
    ? await readFile(process.env.AEGIS_RUNNER_TOKEN_FILE, "utf8")
    : null);
if (!token) throw Error("Set a runner token or token file");
const allowed = new Set(
  (process.env.AEGIS_WORKER_ALLOWED_ORIGINS || "http://127.0.0.1:4001")
    .split(",")
    .map((x) => x.trim()),
);
async function api(path, data = {}) {
  return fetch(base + "/internal/runner" + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token.trim(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(10000),
  });
}
let stopping = false;
let current;
process.on("SIGTERM", () => {
  stopping = true;
  current?.abort();
});
process.on("SIGINT", () => {
  stopping = true;
  current?.abort();
});
console.log("AEGIS runner ready. Each job uses a fresh browser context.");
while (!stopping) {
  try {
    const response = await api("/claim");
    if (response.status === 401) throw Error("Runner credential rejected");
    if (response.status === 204) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    if (!response.ok) throw Error("Control plane unavailable");
    const job = await response.json();
    const controller = new AbortController();
    current = controller;
    if (stopping) controller.abort();
    const path = `/${job.id}/${job.leaseId}`;
    let heartbeatBusy = false;
    const heartbeat = setInterval(async () => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      try {
        const response = await api(path + "/alive");
        if (!response.ok || !(await response.json()).alive) controller.abort();
      } catch {
        controller.abort();
      } finally {
        heartbeatBusy = false;
      }
    }, 2000);
    let result;
    try {
      if (!job.manifest.allowedOrigins.every((origin) => allowed.has(origin)))
        throw Error("Worker origin policy rejected this target");
      result = await executePlan(job.manifest, {
        executablePath: process.env.AEGIS_CHROMIUM_PATH,
        signal: controller.signal,
      });
    } catch {
      result = { status: "ERROR", durationMs: 0, steps: [] };
    } finally {
      clearInterval(heartbeat);
    }
    const saved = await api(path + "/finish", result);
    console.log(
      `Run ${job.id}: ${saved.ok ? result.status : "completion rejected (lease or cancellation changed)"}`,
    );
    current = null;
    if (process.env.AEGIS_RUNNER_ONCE === "true") break;
  } catch {
    console.error(
      "Runner cannot reach the control plane or its credential is invalid.",
    );
    if (process.env.AEGIS_RUNNER_ONCE === "true") process.exitCode = 1;
    else await new Promise((resolve) => setTimeout(resolve, 3000));
    if (process.env.AEGIS_RUNNER_ONCE === "true") break;
  }
}
