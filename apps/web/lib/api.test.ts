import assert from "node:assert/strict";
import test from "node:test";
import { ApiFailure, classifyPrivateResponse, easypwsApi, failureKind } from "./api";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("private API reads are no-store and a lost network is not an expired login", async () => {
  const calls: RequestInit[] = [];
  globalThis.fetch = async (_input, init) => {
    calls.push(init ?? {});
    return jsonResponse({ email: "local", scopes: ["local"], mode: "local" });
  };
  try {
    const me = await easypwsApi.me();
    assert.equal(me.mode, "local");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cache, "no-store");
    assert.equal(new Headers(calls[0]?.headers).get("cache-control"), "no-store");

    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    await assert.rejects(easypwsApi.listWatchlist(), (err: unknown) => {
      assert.equal(failureKind(err), "network");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.message.includes("登录"), false);
      assert.match(err.message, /不会自动重试/);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTML, Access redirects and 401 are login failures, while HTTP errors keep their message", async () => {
  assert.equal(classifyPrivateResponse({
    status: 200,
    redirected: true,
    url: "https://leo728.cloudflareaccess.com/cdn-cgi/access/login",
    headers: new Headers({ "content-type": "text/html" }),
  }), "auth");
  assert.equal(classifyPrivateResponse({
    status: 500,
    redirected: false,
    url: "https://easypws.yanze.me/api/v1/watchlists/items",
    headers: new Headers({ "content-type": "application/json" }),
  }), "http");

  globalThis.fetch = async () => new Response("<html>login</html>", {
    status: 200,
    headers: { "content-type": "text/html" },
  });
  try {
    await assert.rejects(easypwsApi.me(), (err: unknown) => failureKind(err) === "auth");
    globalThis.fetch = async () => jsonResponse({ message: "本地服务暂时失败" }, 500);
    await assert.rejects(easypwsApi.search("milk"), (err: unknown) => {
      assert.equal(failureKind(err), "other");
      assert.ok(err instanceof Error);
      assert.equal(err.message, "本地服务暂时失败");
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a lost delete is not retried and is not reported as success", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new TypeError("Failed to fetch");
  };
  try {
    const verdict = await easypwsApi.remove("item-1");
    assert.deepEqual(verdict, { kind: "ambiguous", status: null });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
