import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

const testDatabaseUrl = process.env.HRMS_TEST_DATABASE_URL;

test("readiness connects to disposable PostgreSQL through Prisma", {
  skip: !testDatabaseUrl && "Set HRMS_TEST_DATABASE_URL to enable the integration check",
}, async (t) => {
  process.env.DATABASE_URL = testDatabaseUrl;
  const { default: app } = await import("../index.js");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/health/ready`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ready" });
});
