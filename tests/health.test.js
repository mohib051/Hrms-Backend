import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../index.js";

async function startApp(t, options) {
  const server = createApp(options).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

test("liveness skips the database and readiness probes it", async (t) => {
  let probes = 0;
  const base = await startApp(t, { probeDatabase: async () => { probes++; } });
  assert.equal((await fetch(`${base}/api/v1/health/live`)).status, 200);
  assert.equal(probes, 0);
  assert.deepEqual(await (await fetch(`${base}/api/v1/health/ready`)).json(), { status: "ready" });
  assert.equal(probes, 1);
  assert.equal((await (await fetch(base)).json()).database, "Connected");
});

test("readiness errors are sanitized and unknown routes return 404", async (t) => {
  const base = await startApp(t, {
    probeDatabase: async () => { throw new Error("private diagnostic"); },
  });
  const response = await fetch(`${base}/api/v1/health/ready`);
  const { error } = await response.json();
  assert.equal(response.status, 503);
  assert.equal(error.code, "DATABASE_UNAVAILABLE");
  assert.ok(error.requestId);
  assert.equal(error.requestId, response.headers.get("x-request-id"));
  assert.doesNotMatch(JSON.stringify(error), /private diagnostic/);
  assert.equal((await fetch(`${base}/api/v1/unknown`)).status, 404);
});

test("CORS allows configured origins and malformed JSON returns a stable error", async (t) => {
  const origin = "http://localhost:5173";
  const base = await startApp(t, { frontendOrigins: [origin] });
  const allowed = await fetch(base, { headers: { Origin: origin } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
  const denied = await fetch(base, { headers: { Origin: "https://untrusted.example" } });
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
  const invalid = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, "INVALID_JSON");
});
