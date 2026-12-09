import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createAuthProvider } from "../src/auth/provider.js";

test("provider-verified claims and confirmed subject are required", async () => {
  const subject = randomUUID();
  const issuer = "https://identity.example.test/auth/v1";
  const user = { id: subject, email: "person@example.test", email_confirmed_at: "2026-01-01" };
  let status = 200;
  const provider = createAuthProvider({
    SUPABASE_URL: "https://identity.example.test",
    SUPABASE_PUBLISHABLE_KEY: "synthetic-publishable-key",
  }, async (url, options) => {
    assert.equal(url, `${issuer}/user`);
    assert.match(options.headers.Authorization, /^Bearer /);
    return Response.json(user, { status });
  });
  const claims = { iss: issuer, sub: subject, aud: "authenticated", exp: Date.now() / 1000 + 60, aal: "aal2" };
  const token = (overrides) => `header.${Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString("base64url")}.signature`;
  assert.equal((await provider.verify(token())).aal, "aal2");
  assert.equal((await provider.verify(token({
    amr: [{ method: "otp", timestamp: 10 }, { method: "token_refresh", timestamp: 20 }],
  }))).signInAt, 10);
  for (const override of [{ exp: 0 }, { sub: randomUUID() }, { aud: "anon" }, { iss: "https://other.example.test" }]) {
    await assert.rejects(provider.verify(token(override)), { code: "INVALID_TOKEN" });
  }
  status = 401;
  await assert.rejects(provider.verify(token()), { code: "INVALID_TOKEN" });
});
