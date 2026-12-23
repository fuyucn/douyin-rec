// Room page alert rows in a real browser: time shown / hidden, per-row View target, needs-action
// filter, zh + en, phone widths. Needs the web vite dev server (see .github/workflows/ci.yml).
import assert from "node:assert/strict";
import { chromium } from "playwright";

const baseUrl = process.env.MODE_ICONS_BASE_URL ?? "http://localhost:18766";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });

const occurred = Date.UTC(2026, 11, 20, 0, 30, 0); // 08:30 in Asia/Shanghai
const room = (slug, taskId, name) => ({
  key: `douyin.${slug}`, platform: "douyin", roomSlug: slug, room: `https://example.test/${slug}`,
  recording: { taskId, name, danmu: 1, enabled: true, streamUpload: false, scheduleStart: null, scheduleEnd: null },
  processing: { enabled: true, workers: [], pipeline: { upload: { mode: "upload" }, steps: {} } },
});
const task = (id, extra = {}) => ({ id, enabled: true, status: "stopped", running: false, recording: false, recordingWorkers: [], managedBy: null, ...extra });
const run = (slug, extra = {}) => ({ roomKey: `douyin:${slug}`, streamKey: `douyin:${slug}:2026-12-20`, state: "failed", bv: null, updatedAt: occurred + 3_600_000, manualPhase: null, ...extra });
const responses = {
  "GET /api/session": { authRequired: false, authenticated: true },
  "GET /api/rooms": [
    room("timed", 1, "A very long room name that cannot possibly fit on one line of a phone screen"),
    room("untimed", 2, "Untimed room"),
    room("offline", 3, "Offline room"),
    room("broken", 4, "Broken room"),
    room("quiet", 5, "Quiet room"),
  ],
  "GET /api/tasks": [
    task(1), task(2),
    task(3, { recordingWorkers: [{ workerId: "n1", workerName: "a-recording-node-with-a-rather-long-name-for-phones", state: "unavailable", checkedAt: occurred }] }),
    task(4, { status: "error" }),
    task(5),
  ],
  "GET /api/hub/latest-runs": { rooms: [run("timed", { stateSince: occurred }), run("untimed")] },
  "GET /api/hub/workers": [],
  "GET /api/hub/status": { enabled: true },
  "GET /api/cookies/douyin": { platform: "douyin", set: false, hasSession: false, length: 0, expiresAt: null, source: "none" },
  "GET /api/timezone": { timezone: "", default: "Asia/Shanghai", effective: "Asia/Shanghai" },
  "GET /api/events": { events: [], cursor: 0 },
};

async function open(lang, width) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.addInitScript((l) => { localStorage.setItem("drec.lang", l); window.EventSource = undefined; }, lang);
  await page.route(/^https?:\/\/[^/]+\/api(?:\/|$)/, async (route) => {
    const request = route.request();
    const key = request.method() + " " + new URL(request.url()).pathname;
    // The room page requests more after "View"; only the list's requests are stubbed.
    if (Object.hasOwn(responses, key)) await route.fulfill({ json: responses[key] });
    else await route.abort();
  });
  await page.goto(new URL("/rooms", baseUrl).href, { waitUntil: "domcontentloaded" });
  await page.locator(".rm-alert-row").nth(2).waitFor();
  await page.locator(".rm-alert-time").first().waitFor();
  return page;
}

async function assertLayout(page, label) {
  const problems = await page.evaluate(() => {
    const out = [];
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > width) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${width}`);
    for (const row of document.querySelectorAll(".rm-alert-row")) {
      const box = row.getBoundingClientRect();
      const items = [...row.children].filter((el) => el.getBoundingClientRect().width > 0);
      for (const [i, el] of items.entries()) {
        const a = el.getBoundingClientRect();
        if (a.left < box.left - 0.5 || a.right > box.right + 0.5) out.push(`${el.className} leaves the row`);
        if (!el.matches(".rm-alert-name") && el.scrollWidth > el.clientWidth + 1) out.push(`${el.className} is clipped`);
        for (const other of items.slice(i + 1)) {
          const b = other.getBoundingClientRect();
          if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) out.push(`${el.className} overlaps ${other.className}`);
        }
      }
      // A name may be truncated only when it already has (nearly) the whole line.
      const name = row.querySelector(".rm-alert-name");
      if (name.scrollWidth > name.clientWidth + 1 && name.clientWidth < box.width * 0.75) out.push(`room name squeezed to ${name.clientWidth}px`);
    }
    return out;
  });
  assert.deepEqual(problems, [], label);
}

try {
  const words = { zh: { view: "查看", attention: "需处理" }, en: { view: "View", attention: "Needs action" } };
  for (const lang of ["zh", "en"]) {
    for (const width of [320, 375, 1280]) {
      const label = `${lang} @ ${width}px`;
      const page = await open(lang, width);
      const rows = page.locator(".rm-alert-row");
      assert.equal(await rows.count(), 3, label);
      assert.equal(await rows.nth(0).locator(".rm-alert-time").textContent(), "2026-12-20 08:30:00", label);
      assert.equal(await page.locator(".rm-alert-time").count(), 1, `${label}: rows without time data show none`);
      for (const [i, slug] of ["timed", "untimed", "offline"].entries()) {
        assert((await rows.nth(i).locator(".rm-alert-reason").textContent())?.trim(), `${label}: row ${i} has a reason`);
        const view = rows.nth(i).getByRole("link", { name: words[lang].view, exact: true });
        assert.equal(await view.getAttribute("href"), `/rooms/douyin.${slug}`, label);
      }
      await assertLayout(page, label);

      // The top filter still lists every needs-action room (more than the three alert rows).
      await page.locator(".room-filter-chip", { hasText: words[lang].attention }).click();
      const listed = page.locator(width < 1024 ? ".task-compact" : "table.tasks tbody tr").filter({ visible: true });
      assert.equal(await listed.count(), 4, label);
      assert.equal(await rows.count(), 0, label);
      await page.close();

      const viewing = await open(lang, width);
      await viewing.locator(".rm-alert-row").nth(1).getByRole("link", { name: words[lang].view, exact: true }).click();
      await viewing.waitForURL((url) => url.pathname === "/rooms/douyin.untimed");
      await viewing.close();
    }
  }
  console.log("PASS: alert row time shown/hidden; View opens the row's room; needs-action filter; zh/en at 320/375/1280");
} finally {
  await browser.close();
}
