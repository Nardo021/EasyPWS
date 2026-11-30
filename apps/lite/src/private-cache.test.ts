import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.js";
import type { Env } from "./catalogue.js";

function env(runtime: string): Env {
  return {
    EASYPWS_RUNTIME: runtime,
    DB: {} as D1Database,
    ASSETS: { fetch: async () => new Response("shell") },
  } as unknown as Env;
}

const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

test("private JSON is no-store and the public shell is left unchanged", async () => {
  const missing = await worker.fetch(
    new Request("https://easypws.yanze.me/api/v1/missing"),
    env("local"),
    context,
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.match(missing.headers.get("content-type") ?? "", /application\/json/);
  const missingBody = await missing.json() as { message?: string };
  assert.equal(missingBody.message, "没有这个接口");

  const expired = await worker.fetch(
    new Request("https://easypws.yanze.me/api/v1/auth/me"),
    env("production"),
    context,
  );
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get("cache-control"), "no-store");
  const body = await expired.json() as { message?: string };
  assert.equal(body.message, "需要 Cloudflare Access 登录");

  const shell = await worker.fetch(new Request("https://easypws.yanze.me/"), env("local"), context);
  assert.equal(await shell.text(), "shell");
  assert.equal(shell.headers.get("cache-control"), null);
});
