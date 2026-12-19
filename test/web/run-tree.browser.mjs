import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const webRoot = new URL("../../packages/web/", import.meta.url).pathname;
const baseUrl = "http://127.0.0.1:18767";
const server = spawn("pnpm", ["exec", "vite", "--host", "127.0.0.1", "--port", "18767", "--strictPort"], {
  cwd: webRoot,
  stdio: "ignore",
});
let browser;

try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (server.exitCode !== null) throw new Error(`Vite exited with ${server.exitCode}`);
    try {
      ready = (await fetch(baseUrl)).ok;
    } catch {}
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert(ready, "Vite did not start");

  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true });
  const legacyPage = await browser.newPage();
  const legacyErrors = [];
  legacyPage.on("pageerror", (error) => legacyErrors.push(error.message));
  await legacyPage.route(/^http:\/\/127\.0\.0\.1:18767\/api(?:\/|$)/, (route) => route.fulfill({ json: route.request().url().endsWith("/api/session") ? { authRequired: false, authenticated: true } : {} }));
  await legacyPage.goto(`${baseUrl}/hub/room-key?source=bookmark`, { waitUntil: "domcontentloaded" });
  await legacyPage.waitForFunction(() => location.pathname === "/rooms/room-key" && location.search === "?source=bookmark").catch(async (error) => {
    throw new Error(`Legacy route did not redirect: ${legacyPage.url()} ${await legacyPage.locator("body").innerText()} ${legacyErrors.join("; ")}`, { cause: error });
  });
  await legacyPage.goto(`${baseUrl}/hub/nested/route?source=bookmark`, { waitUntil: "domcontentloaded" });
  await legacyPage.waitForFunction(() => location.pathname === "/rooms" && location.search === "?source=bookmark");
  await legacyPage.close();

  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem("drec.lang", "en"));
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.evaluate(async () => {
    const refresh = await import("/@react-refresh");
    refresh.default.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => (type) => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const reactModule = await import("/node_modules/.vite/deps/react.js");
    const React = reactModule.default ?? reactModule;
    const domModule = await import("/node_modules/.vite/deps/react-dom_client.js");
    const { createRoot } = domModule.default ?? domModule;
    await import("/src/lib/i18n.tsx");
    const [{ RunTreeView }, { pipelineTree, rootStateOf }] = await Promise.all([
      import("/src/components/RunTree.tsx"),
      import("/src/lib/run-tree.ts"),
    ]);
    const job = {
      streamKey: "douyin:fixture:2026-12-18", state: "failed", winnerWorker: "node-a",
      candidates: [{ worker: "node-a", coverage: 1, durationSec: 60, complete: true, isWinner: true }],
      bv: null, error: "upload failed", fails: 1, updatedAt: 1, startedAt: 1,
      events: [], steps: [], currentStepSec: null, etaSec: null, videoDurationSec: null, hasLog: false,
      nodeStates: [
        { node: "merge", state: "failed", error: "merge failed", attempts: 1, updatedAt: 1 },
        { node: "upload_plain", state: "blocked", error: "previous upload failed", attempts: 1, updatedAt: 2 },
        { node: "append_danmu", state: "failed", error: "append rejected", attempts: 1, updatedAt: 3 },
      ],
    };
    const host = document.createElement("main");
    document.body.replaceChildren(host);
    const root = createRoot(host);
    window.retryCalls = [];
    root.render(React.createElement(RunTreeView, {
      root: { title: "2026-12-18", sub: "Failed", state: rootStateOf(job), streamKey: job.streamKey },
      tree: pipelineTree(job, { upload: { mode: "upload" } }, (id) => id),
      onRetry: (node, force) => window.retryCalls.push([node, force]),
    }));
  });

  await page.getByText("previous upload failed", { exact: true }).waitFor();
  await page.getByText("Blocked by upstream", { exact: true }).waitFor();
  await page.getByText("append rejected", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Retry node" }).first().click();
  await page.waitForFunction(() => window.retryCalls.length === 1);
  assert.deepEqual(await page.evaluate(() => window.retryCalls), [["merge", false]]);

  const retryButtons = page.locator('[data-tr-id="h:upload_plain"] button');
  const buttonGeometry = await retryButtons.first().evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return { rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, hit: hit?.outerHTML };
  });
  assert(buttonGeometry.hit?.includes("lucide-rotate-ccw"), `upload retry button is not reachable: ${JSON.stringify(buttonGeometry)}`);
  await retryButtons.first().scrollIntoViewIfNeeded();
  await retryButtons.first().click();
  await page.getByText("Retry upload node?").waitFor();
  assert.deepEqual(await page.evaluate(() => window.retryCalls), [["merge", false]]);
  await page.locator('[role="alertdialog"] button').filter({ hasText: "Retry node" }).click();
  await page.waitForFunction(() => window.retryCalls.length === 2);
  assert.deepEqual(await page.evaluate(() => window.retryCalls), [["merge", false], ["upload_plain", true]]);

  console.log("PASS: RunTree displays step status and errors, retries a safe node directly, and confirms upload retry before sending force=true");
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
