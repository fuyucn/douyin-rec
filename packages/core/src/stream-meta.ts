import { spawn } from "node:child_process";

const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

const log = {
  info: (...args: unknown[]): void => console.log("[stream_processor]", ...args),
};

/** The subset of getStream output used by stream metadata extraction. */
export interface StreamMetaSource {
  sources?: Array<{ streamMap?: Record<string, { main?: { sdk_params?: string } }> }>;
}

/** Map an FLV onMetaData encoder tag to a streaming device or software name. */
export function mapEncoder(raw: string): string | undefined {
  if (!raw) return undefined;
  const encoder = raw.toLowerCase();
  if (encoder.includes("bytedmediasdkios")) return "iOS（iPhone/iPad）";
  if (encoder.includes("bytedmediasdk")) return "Android";
  if (encoder.includes("obs")) return "OBS";
  if (encoder.includes("fmle") || encoder.includes("flash")) return "Flash Media Encoder";
  if (encoder.includes("xsplit")) return "XSplit";
  return raw.split(":")[0];
}

/** Read the FLV format encoder tag with ffprobe. HLS, failures, and timeouts return undefined. */
export async function detectDevice(url: string): Promise<string | undefined> {
  if (!/^https?:/.test(url)) return undefined;
  return new Promise((resolve) => {
    const process = spawn(FFPROBE, [
      "-v", "quiet",
      "-print_format", "json",
      "-show_format",
      "-probesize", "65536",
      "-analyzeduration", "0",
      "-headers", "User-Agent: Mozilla/5.0\r\n",
      url,
    ]);
    let output = "";
    const timer = setTimeout(() => {
      try { process.kill("SIGKILL"); } catch { /* The process may have already exited. */ }
      resolve(undefined);
    }, 15_000);
    process.stdout?.on("data", (data) => (output += String(data)));
    process.on("error", () => { clearTimeout(timer); resolve(undefined); });
    process.on("close", () => {
      clearTimeout(timer);
      try {
        const tags = (JSON.parse(output)?.format?.tags ?? {}) as Record<string, string>;
        resolve(mapEncoder(String(tags.encoder ?? tags.Encoder ?? "")));
      } catch {
        resolve(undefined);
      }
    });
  });
}

/** Build a display line from the selected stream's sdk_params metadata. */
export function streamInfoLine(result: StreamMetaSource, qualityKey: string): string | undefined {
  const streamMap = result.sources?.[0]?.streamMap ?? {};
  const raw = streamMap[qualityKey]?.main?.sdk_params ?? streamMap.origin?.main?.sdk_params;
  if (!raw) return undefined;
  try {
    const params = JSON.parse(raw) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof params.resolution === "string" && params.resolution) parts.push(params.resolution);
    if (params.fps) parts.push(`${Number(params.fps)}fps`);
    if (params.vbitrate) parts.push(`码率 ${Math.round(Number(params.vbitrate) / 1000)}k`);
    if (typeof params.VCodec === "string" && params.VCodec) parts.push(String(params.VCodec).toUpperCase());
    return parts.length ? parts.join(" | ") : undefined;
  } catch {
    return undefined;
  }
}

/** Log stream metadata immediately and probe the streaming device asynchronously. */
export function logStreamMeta(url: string, result: StreamMetaSource, quality: string): void {
  const info = streamInfoLine(result, quality);
  if (info) log.info(`流信息: ${info}`);
  void detectDevice(url).then((device) => {
    if (device) log.info(`直播设备: ${device}`);
  });
}
