import { describe, expect, it } from "vitest";
import { zeroDiskRoom } from "../../packages/cli/src/zero-disk-room.js";

describe("zeroDiskRoom", () => {
  it("normalizes a full Douyin live URL to the room id used by getStream | keeps platform-specific URL formats intact after normalization", async () => {
  await (() => {
    const roomId = "0001";
    const platform = {
      roomToUrl: (room: string) => (/^https?:\/\//.test(room) ? room : `https://live.douyin.com/${room}`),
      extractRoomSlug: (url: string) => url.match(/^https?:\/\/live\.douyin\.com\/([^/?#]+)/)?.[1] ?? url,
    };
    expect(zeroDiskRoom(platform as never, `https://live.douyin.com/${roomId}`)).toBe("0001");
    expect(zeroDiskRoom(platform as never, "0001")).toBe("0001");
  })();
  await (() => {
    const platform = {
      roomToUrl: (room: string) => (/^https?:\/\//.test(room) ? room : `https://live.kuaishou.com/u/${room}`),
      extractRoomSlug: (url: string) => url.match(/^https?:\/\/live\.kuaishou\.com\/u\/([^/?#]+)/)?.[1] ?? url,
    };
    expect(zeroDiskRoom(platform as never, "https://live.kuaishou.com/u/YaoYao096096?x=1")).toBe("YaoYao096096");
  })();
}, 10000);
});
