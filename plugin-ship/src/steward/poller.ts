/**
 * Periodic zero-token PR Steward poller sweep (`ship-poller`).
 *
 * Expires watches past their TTL (`expiresAt`) and invokes optional per-watch
 * poll handlers for active `watching` watches without blocking the sweep on
 * single-watch errors.
 */

import type { WatchRecord } from "../contract.js";
import type { ShipStore } from "../db.js";

export interface StewardPollSweepResult {
  readonly checked: number;
  readonly expired: number;
  readonly errors: number;
}

export async function runStewardPollSweep(
  store: Pick<ShipStore, "listWatches" | "transitionWatchState" | "appendAudit">,
  opts: {
    nowMs?: () => number;
    onPollWatch?: (watch: WatchRecord) => Promise<void> | void;
  } = {},
): Promise<StewardPollSweepResult> {
  const now = opts.nowMs?.() ?? Date.now();
  const active = store.listWatches({ state: "watching", limit: 200 });
  let checked = 0;
  let expired = 0;
  let errors = 0;

  for (const watch of active) {
    checked += 1;
    try {
      if (now >= watch.expiresAt) {
        store.transitionWatchState(watch.id, "stopped", {
          stopReason: "watch TTL expired",
          actor: "ship.poller",
          nowMs: now,
        });
        expired += 1;
        continue;
      }
      if (opts.onPollWatch) {
        await opts.onPollWatch(watch);
      }
    } catch (err) {
      errors += 1;
      store.appendAudit({
        watchId: watch.id,
        actor: "ship.poller",
        action: "poller.watch_error",
        outcome: "error",
        detail: {
          error: err instanceof Error ? err.message : String(err),
        },
        ts: now,
      });
    }
  }

  return { checked, expired, errors };
}
