// Queue page while the ledger is unreadable, in a real browser: zh + en, no sideways scrolling at
// phone widths (list, log dialog, empty and error states), the normal queue once it is back, and no
// file-only notice or label when the ledger was healthy all along.
// Needs the web vite dev server (see .github/workflows/ci.yml).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const baseUrl = process.env.MODE_ICONS_BASE_URL ?? "http://localhost:18766";
const shots = process.env.QUEUE_FALLBACK_SHOTS; // optional: directory for screenshots
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });

// Unbroken names and lines: the worst case for wrapping.
const room = `bilibili_${"9".repeat(40)}`;
const name = `${room}_2026-12-20_0830.log`;
const logs = [0, 1, 2].map((i) => ({ id: `${room}/${i}_${name}`, room, name: `${i}_${name}`, mtime: Date.UTC(2026, 11, 20, 0, 30 - i), size: 123_456_789 }));
const degraded = (extra) => ({ ledgerAvailable: false, logs: [], limit: 50, ...extra });
const listings = {
  list: degraded({ logs }),
  empty: degraded({}),
  error: degraded({ error: "EACCES" }),
};
const healthyQueue = {
  active: [], rows: [], recent: [],
  pool: { cpu: { active: 0, queued: 0, limit: 1 }, upload: { active: 0, queued: 0, limit: 1, cooldownUntil: 0 } },
};
const responses = {
  "/api/session": { authRequired: false, authenticated: true },
  "/api/hub/status": { enabled: true },
  "/api/tasks": [],
  "/api/hub/workers": [],
  "/api/timezone": { timezone: "", default: "Asia/Shanghai", effective: "Asia/Shanghai" },
  "/api/events": { events: [], cursor: 0 },
};

const words = {
  zh: { title: "台账不可用", label: "台账不可用，仅文件日志", view: "查看日志", button: "看日志", desc: "读不到台账数据库", empty: "磁盘上没有场次日志。", error: "读取日志目录失败（EACCES）。" },
  en: { title: "Ledger unavailable", label: "Ledger unavailable, file logs only", view: "View log", button: "Logs", desc: "The ledger database cannot be read", empty: "There are no session logs on disk.", error: "Could not read the log directory (EACCES)." },
};

async function open(lang, width, state) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.addInitScript((l) => { localStorage.setItem("drec.lang", l); window.EventSource = undefined; }, lang);
  await page.route(/^https?:\/\/[^/]+\/api(?:\/|$)/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/hub/queue") {
      await (state.healthy ? route.fulfill({ json: healthyQueue }) : route.fulfill({ status: 500, json: { error: "ledger broken" } }));
    } else if (path === "/api/hub/session-logs") {
      state.listingRequests = (state.listingRequests ?? 0) + 1;
      await route.fulfill({ json: state.healthy ? { ledgerAvailable: true, logs: [], limit: 50 } : listings[state.listing] });
    } else if (path === "/api/hub/session-logs/content") {
      await route.fulfill({ json: { id: logs[0].id, log: `${"x".repeat(600)}\nlast line\n` } });
    } else if (Object.hasOwn(responses, path)) await route.fulfill({ json: responses[path] });
    else await route.abort();
  });
  await page.goto(new URL("/queue", baseUrl).href, { waitUntil: "domcontentloaded" });
  return page;
}

async function assertNoOverflow(page, label) {
  const problems = await page.evaluate(() => {
    const out = [];
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > width) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${width}`);
    // Also look inside the page: a clipping ancestor would hide an overflow from the check above.
    for (const el of document.querySelectorAll("[role=alert], [role=alert] ~ .card, [role=alert] ~ .card *, [role=dialog], [role=dialog] *")) {
      const box = el.getBoundingClientRect();
      if (box.width === 0) continue;
      const what = `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`;
      if (box.left < -0.5 || box.right > width + 0.5) out.push(`${what} leaves the screen`);
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) out.push(`${what} overflows`);
    }
    return out;
  });
  assert.deepEqual(problems, [], label);
}

// The whole visible page is in the chosen language. Accessible names are read too, so an
// untranslated aria-label or title counts. Log names and contents in the fixtures are ASCII.
async function assertLanguage(page, lang, label) {
  const text = await page.evaluate(() => [
    document.body.innerText,
    ...[...document.querySelectorAll("[aria-label], [title]")]
      .filter((el) => el.getClientRects().length > 0)
      .flatMap((el) => [el.getAttribute("aria-label"), el.getAttribute("title")]),
  ].join("\n"));
  const chinese = text.split("\n").filter((line) => /\p{Script=Han}/u.test(line));
  if (lang === "en") assert.deepEqual(chinese, [], `${label}: Chinese text on the English page`);
  else assert.ok(chinese.length > 0, `${label}: no Chinese text on the Chinese page`);
}

const shot = (page, file) => shots ? page.screenshot({ path: join(shots, `${file}.png`), animations: "disabled" }) : undefined;

try {
  for (const lang of ["zh", "en"]) {
    const w = words[lang];
    for (const width of [320, 375, 1280]) {
      const label = `${lang} @ ${width}px`;
      const page = await open(lang, width, { listing: "list" });
      await page.getByRole("alert").getByText(w.title, { exact: true }).waitFor();
      await page.getByRole("alert").getByText(w.desc).waitFor();
      const buttons = page.getByRole("button", { name: w.view });
      assert.equal(await buttons.count(), logs.length, label);
      assert.equal((await buttons.first().innerText()).trim(), w.button, label);
      await assertLanguage(page, lang, `${label} list`);
      await assertNoOverflow(page, `${label} list`);
      await shot(page, `${lang}-${width}-list`);

      await buttons.first().click();
      const dialog = page.getByRole("dialog", { name: w.label });
      await dialog.getByText("last line").waitFor();
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
      await assertNoOverflow(page, `${label} dialog`);
      await assertLanguage(page, lang, `${label} dialog`);
      await shot(page, `${lang}-${width}-dialog`);
      await page.close();
      console.log(`ok ${label}: list, log dialog titled "${w.label}"`);

      for (const listing of ["empty", "error"]) {
        const other = await open(lang, width, { listing });
        await other.getByText(w[listing], { exact: true }).waitFor();
        await assertNoOverflow(other, `${label} ${listing}`);
        await assertLanguage(other, lang, `${label} ${listing}`);
        await shot(other, `${lang}-${width}-${listing}`);
        await other.close();
        console.log(`ok ${label}: ${listing} state`);
      }
    }

    // Ledger back: the open page returns to the normal queue by itself, without the file-only label.
    const state = { listing: "list" };
    const page = await open(lang, 375, state);
    await page.getByRole("alert").getByText(w.title, { exact: true }).waitFor();
    state.healthy = true;
    await page.locator(".queue-stream").waitFor({ timeout: 20_000 });
    assert.equal(await page.getByText(w.title).count(), 0, `${lang}: degraded notice gone`);
    assert.equal(await page.getByText(w.label).count(), 0, `${lang}: file-only label gone`);
    await page.close();
    console.log(`ok ${lang} @ 375px: recovery to the normal queue`);

    const healthy = { healthy: true };
    const normal = await open(lang, 375, healthy);
    await normal.locator(".queue-stream").waitFor();
    assert.equal(await normal.getByText(w.title).count(), 0, `${lang}: no degraded notice on a healthy ledger`);
    assert.equal(await normal.getByText(w.label).count(), 0, `${lang}: no file-only label on a healthy ledger`);
    assert.equal(healthy.listingRequests ?? 0, 0, `${lang}: healthy queue never asks for file logs`);
    await normal.close();
    console.log(`ok ${lang} @ 375px: healthy ledger shows the normal queue only`);
  }
  console.log("PASS: ledger-unavailable list/dialog/empty/error without overflow; recovery; zh/en at 320/375/1280");
} finally {
  await browser.close();
}
