// lib/nav.ts — top-nav entries (pure, so the master/worker gating is testable without a DOM).
//
// plans/047 §4.1: Rooms is the ONE user-visible entity, on every node. "Tasks" is no longer
// a product concept in the navigation — `/tasks` and `/task/:id` survive only as redirects.

export interface NavItem {
  to: string;
  /** i18n key. */
  labelKey: string;
  end?: boolean;
}

export interface NavSections {
  primary: NavItem[];
  advanced: NavItem[];
}

/** null = hub capability still loading (wait). Otherwise Rooms is home on both roles. */
export function homeTarget(hubEnabled: boolean | null): "/rooms" | null {
  if (hubEnabled === null) return null;
  return "/rooms";
}

/**
 * Master: rooms, nodes, and queue; workers: rooms and queue.
 *
 * Queue is a primary entry for both roles and reads local `/api/proc/active`; every
 * `task serve` injects ProcRunner. Only `/api/hub/*` is master-only, and QueuePage gates
 * those sections on hubEnabled so workers do not request them.
 *
 * Nodes depend on `/api/hub/*` and therefore appear only on the master. Legacy `/tasks`,
 * `/task/:id`, and `/hub` routes remain redirects.
 */
export function navSections(hubEnabled: boolean): NavSections {
  if (!hubEnabled) {
    return {
      primary: [
        { to: "/rooms", labelKey: "nav.rooms" },
        { to: "/queue", labelKey: "nav.queue", end: true },
      ],
      advanced: [],
    };
  }
  return {
    primary: [
      { to: "/rooms", labelKey: "nav.rooms" },
      { to: "/nodes", labelKey: "nav.nodes" },
      { to: "/queue", labelKey: "nav.queue", end: true },
    ],
    advanced: [],
  };
}
