import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const expectedIcons = {
  "/icons/icon-192.png": 192,
  "/icons/icon-512.png": 512,
  "/icons/icon-maskable-512.png": 512,
  "/icons/apple-touch-icon.png": 180,
} as const;

function pngSize(bytes: Buffer): { width: number; height: number } {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(bytes.subarray(12, 16).toString("ascii"), "IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function assertManifest(directory: string) {
  const manifestPath = resolve(directory, "manifest.webmanifest");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    id: string;
    start_url: string;
    scope: string;
    display: string;
    icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
  };
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.icons.some((icon) => icon.purpose === "maskable"), true);
  for (const [src, size] of Object.entries(expectedIcons)) {
    if (src.endsWith("apple-touch-icon.png")) {
      continue;
    }
    const icon = manifest.icons.find((item) => item.src === src);
    assert.ok(icon, src);
    assert.equal(icon.type, "image/png");
    assert.equal(icon.sizes, `${size}x${size}`);
    const file = pngSize(readFileSync(resolve(directory, src.slice(1))));
    assert.deepEqual(file, { width: size, height: size });
  }
  const apple = pngSize(readFileSync(resolve(directory, "icons", "apple-touch-icon.png")));
  assert.deepEqual(apple, { width: 180, height: 180 });
  assert.equal(existsSync(resolve(directory, "sw.js")), false);
  assert.equal(existsSync(resolve(directory, "service-worker.js")), false);
}

test("the installable manifest and icons are static files", () => {
  assertManifest(resolve(webRoot, "public"));
  const headers = readFileSync(resolve(webRoot, "public", "_headers"), "utf8");
  assert.match(headers, /\/manifest\.webmanifest/);
  assert.match(headers, /application\/manifest\+json/);
  assert.match(headers, /image\/png/);
  const layout = readFileSync(resolve(webRoot, "app", "layout.tsx"), "utf8");
  const css = readFileSync(resolve(webRoot, "app", "globals.css"), "utf8");
  assert.equal(layout.includes('manifest: "/manifest.webmanifest"'), false);
  assert.equal(layout.match(/rel="manifest"/g)?.length, 1);
  assert.match(layout, /crossOrigin="use-credentials"/);
  assert.match(layout, /viewportFit: "cover"/);
  assert.match(css, /safe-area-inset-top/);
  const sources = [
    layout,
    readFileSync(resolve(webRoot, "app", "page.tsx"), "utf8"),
    readFileSync(resolve(webRoot, "lib", "api.ts"), "utf8"),
  ].join("\n");
  assert.equal(sources.includes("serviceWorker"), false);
  assert.equal(sources.includes("caches."), false);
  assert.equal(readdirSync(resolve(webRoot, "public")).some((name) => name.includes("worker")), false);
  const worker = readFileSync(resolve(webRoot, "../lite/src/index.ts"), "utf8");
  const gate = worker.indexOf("requireOwner");
  const assets = worker.indexOf("env.ASSETS.fetch");
  assert.ok(gate > 0 && assets > gate);
});

function manifestLinks(html: string): string[] {
  return [...html.matchAll(/<link\b[^>]*>/gi)]
    .map((match) => match[0])
    .filter((tag) => /\brel="manifest"/i.test(tag));
}

const dryRunAssetPlaceholder = "<!doctype html><title>easypws-dry-run</title>\n";

function isDryRunAssetPlaceholder(html: string): boolean {
  return html === dryRunAssetPlaceholder;
}

test("the wrangler dry-run asset placeholder is not a static export", () => {
  const source = readFileSync(resolve(webRoot, "../lite/src/rpc.integration.test.ts"), "utf8");
  assert.match(source, /<!doctype html><title>easypws-dry-run<\/title>\\n/);
  assert.equal(isDryRunAssetPlaceholder(dryRunAssetPlaceholder), true);
  assert.equal(isDryRunAssetPlaceholder(`${dryRunAssetPlaceholder}<link rel="manifest">`), false);
});

test("the static export keeps one credentialed manifest", (t) => {
  const exported = resolve(webRoot, "out");
  const htmlPath = resolve(exported, "index.html");
  const required = process.env["EASYPWS_REQUIRE_EXPORT"] === "1";
  const html = existsSync(htmlPath) ? readFileSync(htmlPath, "utf8") : "";
  if (!required && (html === "" || isDryRunAssetPlaceholder(html))) {
    t.skip("fresh source has no static export");
    return;
  }
  assert.equal(existsSync(htmlPath), true);
  assertManifest(exported);
  const source = readFileSync(resolve(webRoot, "public", "manifest.webmanifest"));
  const built = readFileSync(resolve(exported, "manifest.webmanifest"));
  assert.equal(built.equals(source), true);
  assert.equal(readFileSync(resolve(exported, "_headers"), "utf8"), readFileSync(resolve(webRoot, "public", "_headers"), "utf8"));
  const links = manifestLinks(readFileSync(htmlPath, "utf8"));
  assert.equal(links.length, 1);
  assert.match(links[0] ?? "", /crossorigin="use-credentials"/i);
  assert.equal(existsSync(resolve(exported, "sw.js")), false);
});
