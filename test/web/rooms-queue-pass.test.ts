import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..", "..", "packages", "web", "src");
const ROOMS = readFileSync(join(SRC, "pages", "RoomsPage.tsx"), "utf-8");
const QUEUE = readFileSync(join(SRC, "pages", "QueuePage.tsx"), "utf-8");
const QUEUE_LIVE = readFileSync(join(SRC, "components", "QueueLive.tsx"), "utf-8");
const CSS = readFileSync(join(SRC, "index.css"), "utf-8");

/**
 * #552 rooms+queue 减法 pass 的展示层回归：
 * 钉住筛选 chip 化、告警一条一条、WorkersPanel 自 rooms 退场、queue 空组隐藏与
 * 全站方形状态点——撤掉任一实现，对应用例变红。
 */
describe("rooms list subtractive pass (#552)", () => {
  it("filters are aria-pressed chips, not a tablist telemetry band | node entry is a plain /nodes link, WorkersPanel is gone from rooms", async () => {
  await (() => {
    expect(ROOMS).toContain('className="room-filters mb-4" role="group"');
    expect(ROOMS).toContain('aria-pressed={filter === f}');
    expect(ROOMS).not.toContain('role="tablist"');
    expect(ROOMS).not.toContain('role="tab"');
    expect(ROOMS).not.toContain("telemetry-cell");
  })();
  await (() => {
    expect(ROOMS).toContain('to="/nodes"');
    expect(ROOMS).not.toContain("WorkersPanel");
    expect(ROOMS).not.toContain("openWorkers");
  })();
}, 10000);

  it("alert band lists up to 3 rooms, one row each | empty state distinguishes the attention filter", async () => {
  await (() => {
    expect(ROOMS).toContain("rm-alert-list");
    expect(ROOMS).toContain("attention.slice(0, 3)");
    expect(ROOMS).not.toContain("room.alertCount");
  })();
  await (() => {
    expect(ROOMS).toContain('attentionOnly={filter === "attention"}');
    expect(ROOMS).toContain('attentionOnly ? t("rooms.noAttention")');
  })();
}, 10000);
});
