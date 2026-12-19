export function legacyHubTarget(key?: string): string {
  return key ? `/rooms/${encodeURIComponent(key)}` : "/rooms";
}
