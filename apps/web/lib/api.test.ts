import assert from "node:assert/strict";
import test from "node:test";
import {
  ApiFailure,
  classifyPrivateResponse,
  easypwsApi,
  failureKind,
  getStoredToken,
  historyFailureNote,
  initialFailure,
} from "./api";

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

test("recognized login stays separate from ordinary HTML and keeps the HTTP status", async () => {
  assert.equal(classifyPrivateResponse({
    status: 200,
    redirected: true,
    url: "https://leo728.cloudflareaccess.com/cdn-cgi/access/login",
  }), "auth");
  assert.equal(classifyPrivateResponse({
    status: 502,
    redirected: false,
    url: "https://easypws.yanze.me/api/v1/watchlists/items",
  }), "http");

  globalThis.fetch = async () => new Response("<html>bad gateway</html>", {
    status: 502,
    headers: { "content-type": "text/html" },
  });
  try {
    await assert.rejects(easypwsApi.me(), (err: unknown) => {
      assert.equal(failureKind(err), "other");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.status, 502);
      assert.equal(err.message.includes("登录"), false);
      assert.match(err.message, /HTTP 502/);
      const shown = initialFailure(err);
      assert.equal(shown.kind, "http");
      assert.match(shown.message, /HTTP 502/);
      return true;
    });
    globalThis.fetch = async () => new Response("<html>not a login page</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    await assert.rejects(easypwsApi.listWatchlist(), (err: unknown) => {
      assert.equal(failureKind(err), "other");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.status, 200);
      assert.equal(err.message.includes("登录"), false);
      return true;
    });
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      redirected: true,
      url: "https://leo728.cloudflareaccess.com/cdn-cgi/access/login",
      headers: new Headers({ "content-type": "text/html" }),
      text: async () => "<html>Access login</html>",
    }) as Response;
    await assert.rejects(easypwsApi.listWatchlist(), (err: unknown) => {
      assert.equal(failureKind(err), "auth");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.status, 200);
      assert.match(err.message, /登录已失效/);
      return true;
    });
    globalThis.fetch = async () => jsonResponse({ message: "需要 Cloudflare Access 登录" }, 401);
    await assert.rejects(easypwsApi.me(), (err: unknown) => {
      assert.equal(failureKind(err), "auth");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.status, 401);
      return true;
    });
    globalThis.fetch = async () => jsonResponse({ message: "本地服务暂时失败" }, 500);
    await assert.rejects(easypwsApi.search("milk"), (err: unknown) => {
      assert.equal(failureKind(err), "other");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.status, 500);
      assert.equal(err.message, "本地服务暂时失败");
      assert.match(initialFailure(err).message, /HTTP 500/);
      assert.equal(historyFailureNote(err).includes("登录"), false);
      assert.match(historyFailureNote(err), /HTTP 500/);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a body that cannot be read stays a network failure and keeps its status", async () => {
  globalThis.fetch = async () => new Response("<html>partial</html>", {
    status: 502,
    headers: { "content-type": "text/html" },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const response = await realFetch("https://easypws.local/api/v1/auth/me");
    response.text = () => Promise.reject(new TypeError("body locked"));
    return response;
  };
  try {
    await assert.rejects(easypwsApi.me(), (err: unknown) => {
      assert.equal(failureKind(err), "network");
      assert.ok(err instanceof ApiFailure);
      assert.equal(err.status, 502);
      assert.equal(err.message.includes("登录"), false);
      assert.match(err.message, /响应没有读完/);
      assert.equal(historyFailureNote(err), "价格记录没有读完。不会自动重试。");
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("startup still shows an ordinary HTTP failure when no access token is stored", () => {
  const err = new ApiFailure("http", "服务没有返回结果（HTTP 503）。不会自动重试。", 503);
  const shown = initialFailure(err);
  assert.equal(shown.kind, "http");
  assert.match(shown.message, /HTTP 503/);
  assert.equal(shown.message.includes("登录"), false);
  assert.equal(getStoredToken(), "");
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
    assert.equal("auth" in verdict, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTML and Access redirects do not count as a successful delete", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("<html>bad gateway</html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    });
  };
  try {
    const html = await easypwsApi.remove("item-1");
    assert.equal(html.kind, "ambiguous");
    if (html.kind !== "ambiguous") {
      return;
    }
    assert.equal(html.status, 502);
    assert.equal(html.auth, undefined);
    assert.equal(calls, 1);

    globalThis.fetch = async () => {
      calls += 1;
      return {
        status: 200,
        ok: true,
        redirected: true,
        url: "https://leo728.cloudflareaccess.com/cdn-cgi/access/login",
        headers: new Headers({ "content-type": "text/html" }),
        text: async () => "<html>Access login</html>",
      } as Response;
    };
    const login = await easypwsApi.remove("item-1");
    assert.equal(login.kind, "ambiguous");
    if (login.kind !== "ambiguous") {
      return;
    }
    assert.equal(login.status, 200);
    assert.equal(login.auth, true);
    assert.notEqual(login.kind, "deleted");
    assert.equal(calls, 2);

    globalThis.fetch = async () => {
      calls += 1;
      const response = new Response("<html>partial</html>", { status: 503 });
      response.text = () => Promise.reject(new TypeError("body locked"));
      return response;
    };
    const unread = await easypwsApi.remove("item-1");
    assert.deepEqual(unread, { kind: "ambiguous", status: 503 });
    assert.equal(calls, 3);

    globalThis.fetch = async () => {
      calls += 1;
      return new Response("<html>login</html>", {
        status: 401,
        headers: { "content-type": "text/html" },
      });
    };
    const rejected = await easypwsApi.remove("item-1");
    assert.equal(rejected.kind, "ambiguous");
    if (rejected.kind === "ambiguous") {
      assert.equal(rejected.status, 401);
      assert.equal(rejected.auth, true);
    }
    assert.equal(calls, 4);

    globalThis.fetch = async () => {
      calls += 1;
      return jsonResponse({ message: "需要 Cloudflare Access 登录" }, 401);
    };
    const proven = await easypwsApi.remove("item-1");
    assert.equal(proven.kind, "definite");
    if (proven.kind === "definite") {
      assert.equal(proven.status, 401);
      assert.equal(proven.message, "需要 Cloudflare Access 登录");
    }
    assert.equal(calls, 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
