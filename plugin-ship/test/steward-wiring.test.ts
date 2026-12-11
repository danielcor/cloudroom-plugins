import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, ShipStore } from "../src/db.js";

function createMemoryShipStore(): ShipStore {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new ShipStore(db as unknown as ConstructorParameters<typeof ShipStore>[0]);
}

describe("ShipStore Steward watch lifecycle", () => {
  it("accepts terms once atomically with audit entry and does not overwrite timestamp", () => {
    const store = createMemoryShipStore();
    expect(store.getMeta("steward_terms_accepted_at")).toBeNull();
    const first = store.acceptStewardTerms("cli", 1_700_000_000_000);
    expect(first).toEqual({ acceptedAt: 1_700_000_000_000, newlyAccepted: true });
    const second = store.acceptStewardTerms("cli", 1_700_000_999_000);
    expect(second).toEqual({ acceptedAt: 1_700_000_000_000, newlyAccepted: false });
    expect(store.getMeta("steward_terms_accepted_at")).toBe("1700000000000");
    expect(store.listAudit().filter((a) => a.action === "steward.terms.accepted")).toHaveLength(1);
  });

  it("enforces one active watch per (LOWER(repo), pr_number) via partial unique index", () => {
    const store = createMemoryShipStore();
    store.createWatch({
      id: "watch_a",
      hostId: "host_1",
      worktreePath: "/repo",
      repo: "Owner/Repo",
      prNumber: 77,
      headBranch: "feat/a",
      baseBranch: "main",
      expiresAt: 1_700_604_800_000,
    });
    expect(() =>
      store.createWatch({
        id: "watch_b",
        hostId: "host_1",
        worktreePath: "/repo",
        repo: "owner/repo",
        prNumber: 77,
        headBranch: "feat/a",
        baseBranch: "main",
        expiresAt: 1_700_604_800_000,
      }),
    ).toThrow(/UNIQUE constraint failed/u);

    // Stopping watch_a allows creating a new watch for the same PR.
    store.transitionWatchState("watch_a", "stopped");
    const replacement = store.createWatch({
      id: "watch_c",
      hostId: "host_1",
      worktreePath: "/repo",
      repo: "owner/repo",
      prNumber: 77,
      headBranch: "feat/a",
      baseBranch: "main",
      expiresAt: 1_700_604_800_000,
    });
    expect(replacement.id).toBe("watch_c");
  });

  it("refuses to resume a watch that is not paused", () => {
    const store = createMemoryShipStore();
    store.createWatch({
      id: "watch_busy",
      hostId: "host_1",
      worktreePath: "/repo",
      repo: "owner/repo",
      prNumber: 88,
      headBranch: "feat/b",
      baseBranch: "main",
      expiresAt: 1_700_604_800_000,
    });
    expect(() => store.transitionWatchState("watch_busy", "watching")).toThrow(/expected "paused"/u);
  });

  it("creates, finds case-insensitively, pauses, resumes, and stops a watch", () => {
    const store = createMemoryShipStore();
    const created = store.createWatch({
      id: "watch_1",
      hostId: "host_1",
      worktreePath: "/repo",
      repo: "Owner/Repo",
      prNumber: 77,
      headBranch: "feat/steward",
      baseBranch: "main",
      startedAt: 1_700_000_000_000,
      expiresAt: 1_700_604_800_000,
    });

    expect(created.state).toBe("watching");
    expect(created.repo).toBe("owner/repo");
    expect(store.findActiveWatchByPr("OWNER/REPO", 77)?.id).toBe("watch_1");
    expect(store.countActiveWatches()).toBe(1);

    const paused = store.transitionWatchState("watch_1", "paused");
    expect(paused.state).toBe("paused");

    const resumed = store.transitionWatchState("watch_1", "watching");
    expect(resumed.state).toBe("watching");

    const stopped = store.transitionWatchState("watch_1", "stopped", { stopReason: "done" });
    expect(stopped.state).toBe("stopped");
    expect(stopped.stopReason).toBe("done");
    expect(store.countActiveWatches()).toBe(0);
    expect(store.findActiveWatchByPr("owner/repo", 77)).toBeNull();

    // Terminal watches cannot be resumed or paused.
    expect(() => store.transitionWatchState("watch_1", "watching")).toThrow(/terminal watch/u);
    expect(() => store.transitionWatchState("watch_1", "paused")).toThrow(/terminal watch/u);
  });
});
