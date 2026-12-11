import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { RepoConfig, ShipStatus, WatchRecord } from "../contract.js";
import {
  countWatchesByCategory,
  filterWatches,
  type ShipDashboardTab,
  type ShipWatchFilter,
} from "./ship-page-model.js";

export function ShipDashboard() {
  const rpc = useRpc();
  const [tab, setTab] = useState<ShipDashboardTab>("watches");
  const [filter, setFilter] = useState<ShipWatchFilter>("all");
  const [status, setStatus] = useState<ShipStatus | null>(null);
  const [watches, setWatches] = useState<WatchRecord[]>([]);
  const [repos, setRepos] = useState<RepoConfig[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [s, w, r] = await Promise.all([
        rpc.call("status", {}) as Promise<ShipStatus>,
        rpc.call("listWatches", { limit: 100 }) as Promise<WatchRecord[]>,
        rpc.call("listRepos", {}) as Promise<RepoConfig[]>,
      ]);
      setStatus(s);
      setWatches(w);
      setRepos(r);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const counts = countWatchesByCategory(watches);
  const visibleWatches = filterWatches(watches, filter, "");

  const handleAction = async (action: "pauseWatch" | "resumeWatch" | "stopWatch", id: string) => {
    try {
      await rpc.call(action, { id });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="ship-dashboard">
      <header className="ship-dashboard-header">
        <h1>Cloudroom Ship</h1>
        {status && (
          <p className="ship-dashboard-meta">
            v{status.pluginVersion} · Bot: {status.botConfigured ? status.botLogin || "configured" : "not configured"} ·
            Active watches: {status.activeWatchCount} · Repos: {status.repoCount}
          </p>
        )}
      </header>

      {error && <div className="ship-dashboard-error" role="alert">{error}</div>}

      <nav className="ship-dashboard-tabs" aria-label="Ship sections">
        <button type="button" onClick={() => setTab("watches")} aria-pressed={tab === "watches"}>
          Watches ({counts.total})
        </button>
        <button type="button" onClick={() => setTab("repos")} aria-pressed={tab === "repos"}>
          Repos ({repos.length})
        </button>
        <button type="button" onClick={() => setTab("setup")} aria-pressed={tab === "setup"}>
          Setup
        </button>
      </nav>

      {tab === "watches" && (
        <section>
          <div className="ship-dashboard-filters">
            <button type="button" onClick={() => setFilter("all")} aria-pressed={filter === "all"}>
              All ({counts.total})
            </button>
            <button type="button" onClick={() => setFilter("active")} aria-pressed={filter === "active"}>
              Active ({counts.active})
            </button>
            <button type="button" onClick={() => setFilter("needs_human")} aria-pressed={filter === "needs_human"}>
              Needs human ({counts.needsHuman})
            </button>
          </div>
          {visibleWatches.length === 0 ? (
            <p>No Steward watches match this filter.</p>
          ) : (
            <ul>
              {visibleWatches.map((w) => (
                <li key={w.id}>
                  <strong>{w.repo}#{w.prNumber}</strong> ({w.state}) — {w.headBranch} → {w.baseBranch}
                  {w.state === "watching" && (
                    <button type="button" onClick={() => void handleAction("pauseWatch", w.id)}>Pause</button>
                  )}
                  {w.state === "paused" && (
                    <button type="button" onClick={() => void handleAction("resumeWatch", w.id)}>Resume</button>
                  )}
                  {w.state !== "stopped" && w.state !== "merged" && w.state !== "closed" && (
                    <button type="button" onClick={() => void handleAction("stopWatch", w.id)}>Stop</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === "repos" && (
        <section>
          {repos.length === 0 ? (
            <p>No repositories configured yet.</p>
          ) : (
            <ul>
              {repos.map((r) => (
                <li key={r.repo}>
                  <strong>{r.repo}</strong> · review={r.reviewMode}:{r.reviewEffort} · approvals={r.approvalsMode} ·
                  steward={r.autoSteward}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === "setup" && (
        <section>
          <p>Configure Ship via <code>room-cli ship repos set owner/repo</code> and <code>room-cli ship terms --accept</code>.</p>
        </section>
      )}
    </div>
  );
}
