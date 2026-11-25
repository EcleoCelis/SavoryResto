import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildContentSecurityPolicy,
  generateCspNonce,
  normalizeOriginUrl,
} from "../src/lib/csp.ts";

function parseDirectives(cspHeader) {
  const directives = new Map();
  for (const part of cspHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    directives.set(name.toLowerCase(), values);
  }
  return directives;
}

test("CSP unit: production script-src forbids unsafe-inline and unsafe-eval while requiring nonce and strict-dynamic", () => {
  const nonceA = generateCspNonce();
  const nonceB = generateCspNonce();

  assert.notEqual(nonceA, nonceB, "Each request must receive a distinct cryptographic nonce");
  assert.ok(Buffer.from(nonceA, "base64").length >= 16, "Nonce must have at least 128 bits of entropy");

  const csp = buildContentSecurityPolicy({
    nonce: nonceA,
    isProduction: true,
    publicApiUrl: "https://savoryresto-api.onrender.com",
  });
  const directives = parseDirectives(csp);
  const scriptSrc = directives.get("script-src") ?? [];

  // Negative checks: unsafe directives blocked in production
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), `script-src must not allow 'unsafe-inline': ${csp}`);
  assert.ok(!scriptSrc.includes("'unsafe-eval'"), `script-src must not allow 'unsafe-eval' in production: ${csp}`);
  assert.deepEqual(directives.get("object-src"), ["'none'"]);
  assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);

  // Positive checks: nonce + strict-dynamic + required app integrations preserved
  assert.ok(scriptSrc.includes(`'nonce-${nonceA}'`), `script-src must include per-request nonce: ${csp}`);
  assert.ok(scriptSrc.includes("'strict-dynamic'"), `script-src must include 'strict-dynamic': ${csp}`);
  assert.ok((directives.get("connect-src") ?? []).includes("https://savoryresto-api.onrender.com"));
  assert.ok((directives.get("img-src") ?? []).includes("https://savoryresto-api.onrender.com"));
  assert.ok((directives.get("style-src") ?? []).includes("https://fonts.googleapis.com"));
  assert.ok((directives.get("font-src") ?? []).includes("https://fonts.gstatic.com"));
  assert.equal(normalizeOriginUrl("savoryresto-api.onrender.com")?.origin, "https://savoryresto-api.onrender.com");
});

test("CSP unit: development mode keeps nonce and strict-dynamic without unsafe-inline", () => {
  const nonce = generateCspNonce();
  const csp = buildContentSecurityPolicy({
    nonce,
    isProduction: false,
  });
  const directives = parseDirectives(csp);
  const scriptSrc = directives.get("script-src") ?? [];

  assert.ok(!scriptSrc.includes("'unsafe-inline'"), "Dev CSP should also avoid 'unsafe-inline' in script-src");
  assert.ok(scriptSrc.includes(`'nonce-${nonce}'`));
  assert.ok(scriptSrc.includes("'strict-dynamic'"));
  assert.ok(scriptSrc.includes("'unsafe-eval'"));
});

const liveUrl = process.env.CSP_TEST_URL;

test(
  "CSP HTTP integration: production server emits unique per-request nonces, attaches them to all scripts, and preserves RBAC redirects",
  { skip: !liveUrl },
  async () => {
    const res1 = await fetch(`${liveUrl}/`, { redirect: "manual" });
    const html1 = await res1.text();
    const res2 = await fetch(`${liveUrl}/`, { redirect: "manual" });

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const csp1 = res1.headers.get("content-security-policy") ?? "";
    const csp2 = res2.headers.get("content-security-policy") ?? "";
    assert.ok(csp1, "Missing Content-Security-Policy header on /");

    const directives1 = parseDirectives(csp1);
    const scriptSrc1 = directives1.get("script-src") ?? [];

    // Negative: no unsafe-inline / unsafe-eval in production
    assert.ok(!scriptSrc1.includes("'unsafe-inline'"), `Found 'unsafe-inline' in ${csp1}`);
    assert.ok(!scriptSrc1.includes("'unsafe-eval'"), `Found 'unsafe-eval' in ${csp1}`);

    const nonceMatch1 = csp1.match(/'nonce-([^']+)'/);
    const nonceMatch2 = csp2.match(/'nonce-([^']+)'/);
    assert.ok(nonceMatch1?.[1], `Missing nonce in CSP header: ${csp1}`);
    assert.ok(nonceMatch2?.[1], `Missing nonce in second CSP header: ${csp2}`);
    assert.notEqual(nonceMatch1[1], nonceMatch2[1], "Nonces must rotate per request");
    assert.ok(scriptSrc1.includes("'strict-dynamic'"), `Missing 'strict-dynamic' in ${csp1}`);

    // Positive: every <script ...> tag rendered in HTML carries the exact request nonce
    const scriptTags = html1.match(/<script\b[^>]*>/gi) ?? [];
    assert.ok(scriptTags.length > 0, "Expected Next.js and theme init <script> tags in HTML");
    for (const tag of scriptTags) {
      assert.ok(
        tag.includes(`nonce="${nonceMatch1[1]}"`),
        `Found <script> tag missing matching request nonce: ${tag}`
      );
    }

    // Positive: protected route still enforces redirect & no-store alongside CSP
    const managerRes = await fetch(`${liveUrl}/manager`, { redirect: "manual" });
    const managerCsp = managerRes.headers.get("content-security-policy") ?? "";
    assert.ok(managerCsp.includes("'nonce-"), `Protected route missing nonce CSP: ${managerCsp}`);
    assert.ok(
      (managerRes.headers.get("cache-control") ?? "").includes("no-store"),
      "Protected route must preserve no-store cache headers"
    );
  }
);

const chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

test(
  "CSP browser enforcement: blocks injected un-nonced inline script while legitimate app scripts and theme init succeed",
  { skip: !liveUrl || !fs.existsSync(chromeExe) },
  async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-csp-test-"));
    const chromeProc = spawn(
      chromeExe,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    let ws;
    try {
      const wsPort = await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Chrome CDP timeout")), 10000);
        chromeProc.stderr.on("data", (chunk) => {
          buf += chunk.toString();
          const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
      });

      const pages = await (await fetch(`http://127.0.0.1:${wsPort}/json/list`)).json();
      ws = new WebSocket(pages[0].webSocketDebuggerUrl);
      let nextId = 1;
      const pending = new Map();
      const consoleErrors = [];
      const pageErrors = [];

      await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve, { once: true });
        ws.addEventListener("error", reject, { once: true });
      });

      ws.addEventListener("message", (evt) => {
        const msg = JSON.parse(evt.data);
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
          consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(" "));
        } else if (msg.method === "Runtime.exceptionThrown") {
          pageErrors.push(msg.params.exceptionDetails.text);
        }
      });

      const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async (expression) => {
        const res = await send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          throw new Error(`JS error: ${JSON.stringify(res.exceptionDetails)}`);
        }
        return res.result?.value;
      };

      await send("Page.enable");
      await send("Runtime.enable");
      await send("Page.navigate", { url: `${liveUrl}/` });

      // Wait for page load + theme init + React hydration
      const deadline = Date.now() + 15000;
      let ready = false;
      while (Date.now() < deadline) {
        ready = await evalJs(
          `document.readyState === "complete" && Boolean(document.documentElement.dataset.resolvedTheme) && Boolean(document.querySelector("h1"))`
        );
        if (ready) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(ready, true, "Home page failed to hydrate cleanly under strict nonce CSP");
      assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(" | ")}`);

      const preInjectionCspErrors = consoleErrors.filter((m) => /Content Security Policy/i.test(m));
      assert.equal(
        preInjectionCspErrors.length,
        0,
        `Legitimate page load triggered CSP violations: ${preInjectionCspErrors.join(" | ")}`
      );

      // Negative enforcement test: attempt HTML XSS injection via inline event handlers
      // (allowed under 'unsafe-inline', blocked under nonce + 'strict-dynamic')
      const injectionResult = await evalJs(`
        new Promise((resolve) => {
          const violations = [];
          const onViolation = (e) => {
            violations.push(e.effectiveDirective || e.violatedDirective);
          };
          window.addEventListener("securitypolicyviolation", onViolation);
          const host = document.createElement("div");
          host.innerHTML = '<img src="invalid://csp-probe" onerror="window.__cspProbeExecuted = true">';
          document.body.appendChild(host);
          setTimeout(() => {
            window.removeEventListener("securitypolicyviolation", onViolation);
            host.remove();
            resolve({
              executed: Boolean(window.__cspProbeExecuted),
              violations,
            });
          }, 250);
        })
      `);

      assert.equal(injectionResult.executed, false, "Injected inline event handler MUST be blocked by CSP");
      assert.ok(
        injectionResult.violations.some((d) => d && d.startsWith("script-src")),
        `Expected script-src* securitypolicyviolation, got: ${JSON.stringify(injectionResult)}`
      );
    } finally {
      if (ws) ws.close();
      chromeProc.kill("SIGKILL");
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    }
  }
);
