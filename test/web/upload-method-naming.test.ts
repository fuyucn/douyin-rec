import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const text = readFileSync(join(import.meta.dirname, "..", "..", "packages", "web", "src", "lib", "i18n-dict.ts"), "utf8");
const start = text.indexOf("=", text.indexOf("const DICT")) + 1;
const dictionaries = runInNewContext("(" + text.slice(start, text.lastIndexOf("\n};") + 3).trim().replace(/;$/, "") + ")") as Record<string, Record<string, unknown>>;

const at = (language: string, key: string): unknown =>
  key.split(".").reduce<unknown>((current, part) => (current as Record<string, unknown> | undefined)?.[part], dictionaries[language]);

describe("upload method naming", () => {
  it("resolves the canonical three names in both active dictionaries", () => {
    const expected = {
      zh: {
        "roomForm.method.after": "Hub 合并上传",
        "roomForm.method.rollingHint": "默认节点上传：每个分段封口后由录制节点直接上传，不合并、不回传整场；可选直播直传",
        "experimental.rollingUpload.name": "节点分P上传（边录边传）",
        "room.methodLiveStream": "直播直传",
        "room.methodRolling": "节点分P上传",
        "room.methodUpload": "Hub 合并上传",
        "rooms.rollingMultiNodeHint": "规则未恰好勾选 1 个节点,节点分P上传回落为 Hub 合并管线(防重复投稿)。请只勾选 1 个节点,或改用「Hub 合并上传」",
      },
      en: {
        "roomForm.method.after": "Hub merge upload",
        "roomForm.method.rollingHint": "Default node upload: each sealed segment is uploaded by the recording node without merge or pulling the whole broadcast; optional live direct upload",
        "experimental.rollingUpload.name": "Node part upload (during recording)",
        "room.methodLiveStream": "Live direct",
        "room.methodRolling": "Node part upload",
        "room.methodUpload": "Hub merge upload",
        "rooms.rollingMultiNodeHint": "The rule does not select exactly 1 node, so rolling upload falls back to the post-broadcast pipeline (prevents duplicate submissions). Select exactly 1 node, or use \"Hub merge upload\"",
      },
    } as const;
    for (const language of ["zh", "en"] as const) {
      for (const [key, value] of Object.entries(expected[language])) {
        expect(at(language, key), language + ": " + key).toBe(value);
      }
    }
  });
  it("README states the Hub-only pull boundary", () => {
    const readme = readFileSync(join(import.meta.dirname, "..", "..", "README.md"), "utf-8");
    expect(readme).toContain("**是否需要 Hub 整场合并/烧录**");
    expect(readme).toContain("**是**（rolling 不满足条件时回落此处；回落可能只合成存档）");
    expect(readme).toContain("节点分P上传");
    expect(readme).toContain("回落可能只合成存档");
    expect(readme).toContain("直播直传");
  });
});
