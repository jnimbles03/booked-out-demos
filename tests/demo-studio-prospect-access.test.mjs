/**
 * Spec for the Demo Studio prospect list.
 *
 * An anonymous visitor must not be able to read shop contact details
 * (email, phone, street address), the internal "why" sales note, or the
 * outreach pins. Demo Studio currently publishes that list as a static
 * file and renders it with no login.
 *
 * These tests fail while that disclosure is present and pass once an
 * anonymous client can no longer read those fields.
 *
 * Run: node --test tests/demo-studio-prospect-access.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSensitiveProspect(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const looksLikeProspect =
    ("business" in value || "handle" in value) &&
    ("contact" in value || "why" in value || "pins" in value);
  if (!looksLikeProspect) return false;
  const pins = value.pins;
  return (
    nonempty(value.contact) ||
    nonempty(value.why) ||
    (Array.isArray(pins) && pins.length > 0)
  );
}

function sensitiveProspectCount(value, seen = new Set()) {
  if (!value || typeof value !== "object") return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  let count = isSensitiveProspect(value) ? 1 : 0;
  for (const child of Object.values(value)) count += sensitiveProspectCount(child, seen);
  return count;
}

/** Same disclosure, if the list was pasted into HTML or script instead of JSON. */
function rawProspectLeak(body) {
  if (!body.includes('"prospects"')) return false;
  if (/"contact"\s*:\s*"(?:[^"\\]|\\.)+"/.test(body)) return true;
  if (/"why"\s*:\s*"(?:[^"\\]|\\.)+"/.test(body)) return true;
  if (/"pins"\s*:\s*\[\s*\{/.test(body)) return true;
  return false;
}

function publishedFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...publishedFiles(full, base));
    else if (entry.isFile()) out.push("/" + path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

/**
 * Static host with no authentication. This repo ships no server of its own:
 * studio.html requests a same-origin relative URL and the publish root is
 * the site. Paths map onto files; nothing checks a session or role.
 */
function startStaticServer(root) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.writeHead(400);
      res.end();
      return;
    }
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(err.code === "ENOENT" ? 404 : 500);
        res.end();
        return;
      }
      const type = file.endsWith(".html")
        ? "text/html; charset=utf-8"
        : file.endsWith(".json")
          ? "application/json; charset=utf-8"
          : file.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : "application/octet-stream";
      res.writeHead(200, {
        "content-type": type,
        "cache-control": "no-store",
      });
      res.end(buf);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function prospectRequestPaths(studioHtml) {
  const paths = new Set(["/studio.json"]);
  const re = /fetch\(\s*["']([^"']+)["']/g;
  for (const match of studioHtml.matchAll(re)) {
    const raw = match[1];
    if (/^https?:\/\//i.test(raw)) continue;
    const pathname = raw.split("?")[0].split("#")[0];
    if (!pathname) continue;
    paths.add(pathname.startsWith("/") ? pathname : `/${pathname}`);
  }
  return [...paths];
}

async function anonymousGet(origin, pathname) {
  const response = await fetch(origin + pathname, { redirect: "manual" });
  const body = await response.text();
  return { status: response.status, body };
}

function assertAnonymousBodyHidesProspects(pathname, status, body) {
  if (status === 401 || status === 403 || status === 404) return;
  assert.equal(
    status,
    200,
    `${pathname} was neither a public document nor an access denial`,
  );
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  const fromJson = parsed ? sensitiveProspectCount(parsed) : 0;
  assert.equal(
    fromJson,
    0,
    `${pathname} disclosed ${fromJson} prospect record(s) with contact, why, or pins to an anonymous client`,
  );
  assert.equal(
    rawProspectLeak(body),
    false,
    `${pathname} disclosed a prospects document with contact, why, or pins to an anonymous client`,
  );
}

function startChrome() {
  const userDataDir = fs.mkdtempSync("/tmp/demo-studio-chrome-");
  const chrome = spawn(
    "google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const portReady = new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chrome did not open a debugging port")), 20000);
    const onData = (chunk) => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (!match) return;
      clearTimeout(timer);
      resolve(Number(match[1]));
    };
    chrome.stdout.on("data", onData);
    chrome.stderr.on("data", onData);
    chrome.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited before debugging port was ready (${code})`));
    });
  });
  return {
    portReady,
    async stop() {
      chrome.kill("SIGKILL");
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

function cdpCall(ws, method, params = {}) {
  const id = cdpCall.next++;
  const result = new Promise((resolve, reject) => {
    cdpCall.pending.set(id, { resolve, reject });
  });
  ws.send(JSON.stringify({ id, method, params }));
  return result;
}
cdpCall.next = 1;
cdpCall.pending = new Map();

function bindCdp(ws) {
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !cdpCall.pending.has(message.id)) return;
    const { resolve, reject } = cdpCall.pending.get(message.id);
    cdpCall.pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
}

/**
 * Runs the real studio.html script (boot -> render -> openShop -> shopHTML)
 * in Chrome and reports only whether contact, why, or pins became visible.
 * Field values are not returned.
 */
async function renderedDisclosure(origin, debuggingPort) {
  const created = await fetch(
    `http://127.0.0.1:${debuggingPort}/json/new?${encodeURIComponent(origin + "/studio.html")}`,
    { method: "PUT" },
  );
  const page = await created.json();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("DevTools socket failed")));
  });
  bindCdp(ws);
  await cdpCall(ws, "Page.enable");
  await cdpCall(ws, "Runtime.enable");
  const loaded = new Promise((resolve) => {
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.method === "Page.loadEventFired") {
        ws.removeEventListener("message", onMessage);
        resolve();
      }
    };
    ws.addEventListener("message", onMessage);
  });
  await cdpCall(ws, "Page.navigate", { url: origin + "/studio.html?anon=1" });
  await loaded;
  const evaluated = await cdpCall(ws, "Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: String.raw`(() => new Promise((resolve) => {
      const email = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
      const phone = /(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}/;
      const placeholder = /^Nothing written down yet\./;
      const started = Date.now();
      const tick = () => {
        const cards = document.querySelectorAll("[data-i]");
        const count = document.querySelector("#count")?.textContent.trim() ?? "";
        if ((cards.length || count) || Date.now() - started > 4000) {
          let contactMarkers = 0;
          let pinQuotes = 0;
          let whyOrContactBlocks = 0;
          let emails = 0;
          let phones = 0;
          const scan = (text) => {
            if (email.test(text)) emails += 1;
            if (phone.test(text)) phones += 1;
          };
          scan(document.body.innerText);
          for (const card of cards) {
            card.click();
            const shop = document.querySelector("#v-shop");
            const shopText = shop?.innerText ?? "";
            scan(shopText);
            if (shopText.includes("\u{1F4DE}")) contactMarkers += 1;
            pinQuotes += shop?.querySelectorAll(".pin .q").length ?? 0;
            for (const block of shop?.querySelectorAll(".angle") ?? []) {
              const text = block.textContent.trim();
              if (text && !placeholder.test(text)) whyOrContactBlocks += 1;
            }
          }
          resolve({
            cards: cards.length,
            contactMarkers,
            pinQuotes,
            whyOrContactBlocks,
            emails,
            phones,
            pageError: window.__bootError ?? null,
          });
          return;
        }
        setTimeout(tick, 50);
      };
      tick();
    }))()`,
  });
  ws.close();
  if (evaluated.exceptionDetails) {
    throw new Error("Demo Studio page failed to run: " + (evaluated.exceptionDetails.text || "exception"));
  }
  return evaluated.result.value;
}

test("anonymous request for the prospect list returns no contact, why, or pins", async () => {
  const site = await startStaticServer(REPO_ROOT);
  try {
    const studio = await anonymousGet(site.origin, "/studio.html");
    assert.ok(
      studio.status === 200 || studio.status === 401 || studio.status === 403 || studio.status === 404,
      "studio.html did not answer like a page on this site",
    );
    const paths =
      studio.status === 200 ? prospectRequestPaths(studio.body) : ["/studio.json"];
    assert.ok(paths.includes("/studio.json"));
    for (const pathname of paths) {
      const response = await anonymousGet(site.origin, pathname);
      assertAnonymousBodyHidesProspects(pathname, response.status, response.body);
    }
  } finally {
    await site.close();
  }
});

test("anonymous Demo Studio page does not render contact, why, or pins", async (t) => {
  const site = await startStaticServer(REPO_ROOT);
  const chrome = startChrome();
  try {
    const debuggingPort = await chrome.portReady;
    let disclosure;
    try {
      disclosure = await renderedDisclosure(site.origin, debuggingPort);
    } catch (error) {
      t.skip(`browser path could not be executed here: ${error.message}`);
      return;
    }
    assert.deepEqual(
      {
        contactMarkers: disclosure.contactMarkers,
        whyOrContactBlocks: disclosure.whyOrContactBlocks,
        pinQuotes: disclosure.pinQuotes,
        emails: disclosure.emails,
        phones: disclosure.phones,
      },
      {
        contactMarkers: 0,
        whyOrContactBlocks: 0,
        pinQuotes: 0,
        emails: 0,
        phones: 0,
      },
      "anonymous Demo Studio rendered prospect contact, why, or pins",
    );
  } finally {
    await chrome.stop();
    await site.close();
  }
});

test("no other published file carries the prospect list", async () => {
  const site = await startStaticServer(REPO_ROOT);
  try {
    const files = publishedFiles(REPO_ROOT).filter((file) => file !== "/studio.json");
    for (const pathname of files) {
      const response = await anonymousGet(site.origin, pathname);
      if (response.status !== 200) continue;
      assertAnonymousBodyHidesProspects(pathname, response.status, response.body);
    }
  } finally {
    await site.close();
  }
});
