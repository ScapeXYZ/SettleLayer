import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount } from "viem/accounts";
import { createApiApp } from "../src/app.js";
import { assertApiEnvironment, type ApiConfig } from "../src/config.js";
import { OrchestratorDatabase } from "../src/database.js";
import { CSRF_HEADER, CSRF_VALUE, SESSION_COOKIE } from "../src/auth.js";

const account = privateKeyToAccount(`0x${"1".repeat(64)}`);
const secondAccount = privateKeyToAccount(`0x${"2".repeat(64)}`);
const origin = "https://preview.example.test";
const config: ApiConfig = { host: "127.0.0.1", port: 8788, databasePath: ":memory:", allowedOrigins: new Set([origin]),
  allowedWallets: new Set([account.address.toLowerCase()]), managedAgentAddress: `0x${"2".repeat(40)}`,
  merchantAddress: `0x${"3".repeat(40)}`, serviceAvailable: true, workerHealthUrl: "http://127.0.0.1:8790/healthz/ready" };

function setup(now = 1_800_000_000_000) {
  const db = new OrchestratorDatabase(new DatabaseSync(":memory:"));
  const { app, auth } = createApiApp(config, db, () => now);
  const postHeaders = { origin, [CSRF_HEADER]: CSRF_VALUE, "content-type": "application/json" };
  return { app, db, auth, postHeaders, now: () => now, setNow: (value: number) => { now = value; } };
}

async function challenge(ctx: ReturnType<typeof setup>, address = account.address) {
  const response = await ctx.app.request("/auth/challenge", { method: "POST", headers: ctx.postHeaders, body: JSON.stringify({ address }) });
  return { response, body: await response.json() as { challengeId: string; message: string; expiresAt: string } };
}

test("wallet challenge is one-use, expires, and sets secure opaque session cookie", async () => {
  const ctx = setup();
  const issued = await challenge(ctx);
  const signature = await account.signMessage({ message: issued.body.message });
  const verify = () => ctx.app.request("/auth/verify", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ challengeId: issued.body.challengeId, address: account.address, signature }) });
  const success = await verify();
  assert.equal(success.status, 200);
  const cookie = success.headers.get("set-cookie") ?? "";
  assert.match(cookie, new RegExp(`${SESSION_COOKIE}=`));
  assert.match(cookie, /HttpOnly/i); assert.match(cookie, /Secure/i); assert.match(cookie, /SameSite=Strict/i); assert.match(cookie, /Max-Age=3600/i);
  assert.equal((await verify()).status, 401);
  ctx.db.close();
});

test("challenge cannot be verified after expiry or from a different origin/address", async () => {
  const ctx = setup(); const issued = await challenge(ctx); const signature = await account.signMessage({ message: issued.body.message });
  const wrongOrigin = await ctx.app.request("/auth/verify", { method: "POST", headers: { ...ctx.postHeaders, origin: "https://evil.example" },
    body: JSON.stringify({ challengeId: issued.body.challengeId, address: account.address, signature }) });
  assert.equal(wrongOrigin.status, 400);
  const wrongAddress = await ctx.app.request("/auth/verify", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ challengeId: issued.body.challengeId, address: `0x${"4".repeat(40)}`, signature }) });
  assert.equal(wrongAddress.status, 401);
  const expired = await challenge(ctx); ctx.setNow(ctx.now() + 300_001);
  const lateSignature = await account.signMessage({ message: expired.body.message });
  const late = await ctx.app.request("/auth/verify", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ challengeId: expired.body.challengeId, address: account.address, signature: lateSignature }) });
  assert.equal(late.status, 401); ctx.db.close();
});

test("origin, CSRF, wallet allowlist, and rate limits fail closed", async () => {
  const ctx = setup();
  const missingCsrf = await ctx.app.request("/auth/challenge", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ address: account.address }) });
  assert.equal(missingCsrf.status, 400);
  const wrongOrigin = await ctx.app.request("/auth/challenge", { method: "POST", headers: { ...ctx.postHeaders, origin: "https://evil.example" }, body: JSON.stringify({ address: account.address }) });
  assert.equal(wrongOrigin.status, 400);
  const notAllowed = await ctx.app.request("/auth/challenge", { method: "POST", headers: ctx.postHeaders, body: JSON.stringify({ address: `0x${"5".repeat(40)}` }) });
  assert.equal(notAllowed.status, 403);
  for (let i = 0; i < 20; i++) assert.equal(ctx.auth.rateIp("test-ip"), true);
  assert.equal(ctx.auth.rateIp("test-ip"), false);
  for (let i = 0; i < 10; i++) assert.equal(ctx.auth.rateWallet("0xabc"), true);
  assert.equal(ctx.auth.rateWallet("0xabc"), false); ctx.db.close();
});

test("logout revokes the stored token and API environment rejects credentials", async () => {
  const ctx = setup(); const issued = await challenge(ctx); const signature = await account.signMessage({ message: issued.body.message });
  const verify = await ctx.app.request("/auth/verify", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ challengeId: issued.body.challengeId, address: account.address, signature }) });
  const cookie = verify.headers.get("set-cookie")!.split(";")[0]!;
  const logout = await ctx.app.request("/auth/logout", { method: "POST", headers: { ...ctx.postHeaders, cookie } });
  assert.equal(logout.status, 200);
  const token = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
  assert.equal(ctx.db.getSession(token, ctx.now()), undefined);
  assert.throws(() => assertApiEnvironment({ OPENAI_API_KEY: "redacted" }), /credential_isolation/);
  ctx.db.close();
});

test("authenticated task submission persists exact mandate and target, idempotently, with owner-scoped reads", async () => {
  const ctx = setup();
  const issued = await challenge(ctx);
  const signature = await account.signMessage({ message: issued.body.message });
  const verified = await ctx.app.request("/auth/verify", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ challengeId: issued.body.challengeId, address: account.address, signature }) });
  const cookie = verified.headers.get("set-cookie")!.split(";")[0]!;
  const idempotencyKey = "demo-task-submission-00000001";
  const payload = { task: "Analyze the specified contract", targetAddress: `0x${"4".repeat(40)}`,
    mandateId: `0x${"5".repeat(64)}`, idempotencyKey };
  const submit = () => ctx.app.request("/jobs", { method: "POST", headers: { ...ctx.postHeaders, cookie, "Idempotency-Key": idempotencyKey }, body: JSON.stringify(payload) });
  const accepted = await submit();
  assert.equal(accepted.status, 202);
  const acceptedBody = await accepted.json() as { job: { id: string; state: string; events: Array<{ message: string }> }; replayed: boolean };
  assert.equal(acceptedBody.job.state, "queued");
  assert.match(acceptedBody.job.events[0]!.message, /execution remains disabled/);
  assert.equal(acceptedBody.replayed, false);
  const replay = await submit();
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as { replayed: boolean }).replayed, true);

  const secondConfig: ApiConfig = { ...config, allowedWallets: new Set([secondAccount.address.toLowerCase()]) };
  const secondApp = createApiApp(secondConfig, ctx.db, ctx.now).app;
  const secondChallenge = await secondApp.request("/auth/challenge", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ address: secondAccount.address }) });
  const secondBody = await secondChallenge.json() as { challengeId: string; message: string };
  const secondSignature = await secondAccount.signMessage({ message: secondBody.message });
  const secondVerify = await secondApp.request("/auth/verify", { method: "POST", headers: ctx.postHeaders,
    body: JSON.stringify({ challengeId: secondBody.challengeId, address: secondAccount.address, signature: secondSignature }) });
  const secondCookie = secondVerify.headers.get("set-cookie")!.split(";")[0]!;
  const foreignRead = await secondApp.request(`/jobs/${acceptedBody.job.id}`, { headers: { cookie: secondCookie } });
  assert.equal(foreignRead.status, 404);
  ctx.db.close();
});
