export const MP4_EXT = ".mp4";
export const VIDEO_EXTS: readonly string[] = [".ts", ".flv", MP4_EXT, ".mkv"];
export const STAGE_EXTS: readonly string[] = [MP4_EXT];
export const LEGACY_NODE_FORMAT_EXTS: readonly string[] = [".mkv"];
export const VIDEO_EXT_ALT = VIDEO_EXTS.map((ext) => ext.slice(1)).join("|");

export function isVideoFileName(name: string): boolean {
  const index = name.lastIndexOf(".");
  return index >= 0 && VIDEO_EXTS.includes(name.slice(index).toLowerCase());
}

export function stripVideoExt(name: string): string {
  return isVideoFileName(name) ? name.slice(0, name.lastIndexOf(".")) : name;
}
