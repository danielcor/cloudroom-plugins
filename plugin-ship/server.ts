import { randomUUID } from "node:crypto";
import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import { cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  approvalsModeSchema,
  autoStewardSchema,
  hostContract,
  repoSlugSchema,
  reviewEffortSchema,
  reviewModeSchema,
  rpcContract,
  type RepoConfig,
  type ShipStatus,
} from "./src/contract.js";
import { MIGRATIONS, ShipStore, type RepoDefaults } from "./src/db.js";
import { ApprovalRunStore } from "./src/store/approval-runs.js";
import { ReviewRunStore } from "./src/store/review-runs.js";
import { GitHubBotClient } from "./src/github/bot.js";
import { runApprovalsCheck, type ApprovalsCheckResult } from "./src/approvals/runner.js";
import { runShipReview, type RunShipReviewDeps, type ShipReviewResult } from "./src/review/runner.js";
import { runShipPublish, type ShipPublishResult } from "./src/publish/publisher.js";
import { detectContainerGatePlan } from "./src/gates/container-gates-plan.js";
import { runStewardPollSweep } from "./src/steward/poller.js";
import { classifyGitHubWebhookEvent, verifyGitHubWebhookSignature } from "./src/webhook.js";
import { isNeverEditPath, isSecretFilename } from "./src/safety/never-edit.js";
import { MAX_OUTBOUND_CHARS } from "./src/safety/outbound-text.js";

export const PLUGIN_VERSION = "0.1.0";

const POSITIVE_INT_SCHEMA = z.number().int();
const HOST_INSPECT_PUBLISH_TIMEOUT_MS = 300_000;
const HOST_PUBLISH_CHANGES_TIMEOUT_MS = 600_000;
const HOST_AUX_CHECK_TIMEOUT_MS = 120_000;

export interface ShipPluginDeps {
  /**
   * Enable interactive `ship-publish-confirm` thread cards.
   * Defaults to `true` (backed by `bb.app`); set `false` for headless-only mode.
   */
  interactiveConfirmEnabled?: boolean;
  minDwellMs?: number;
  nowMs?: () => number;
  monotonicMs?: () => number;
  reviewSeats?: RunShipReviewDeps["seats"];
  reviewFallbackPool?: RunShipReviewDeps["fallbackPool"];
  reviewExecutor?: RunShipReviewDeps["executor"];
  onPollWatch?: (watch: import("./src/contract.js").WatchRecord) => Promise<void> | void;
}

function isAbortError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name = (err as { name?: unknown }).name;
  const code = (err as { code?: unknown }).code;
  return name === "AbortError" || code === "ABORT_ERR";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PluginCliError("Publish command cancelled.", { code: "cancelled" });
  }
}

export function validatePublishCliOptions(options: {
  path?: string;
  host?: string;
  remote?: string;
  branch?: string;
  base?: string;
  file?: string[];
  title?: string;
  body?: string;
  "commit-message"?: string;
}): void {
  if (options.path !== undefined && (options.path.length === 0 || options.path.length > 4096 || options.path.includes("\0"))) {
    throw new PluginCliError("Invalid --path value: expected 1-4096 characters.", { code: "invalid_option" });
  }
  if (
    options.host !== undefined &&
    (options.host.trim().length === 0 || options.host.length > 512 || options.host.includes("\0"))
  ) {
    throw new PluginCliError("Invalid --host value: expected a non-empty host id or name (1-512 characters).", {
      code: "invalid_option",
    });
  }
  for (const [flag, val] of [
    ["--remote", options.remote],
    ["--branch", options.branch],
    ["--base", options.base],
  ] as const) {
    if (val !== undefined && (val.trim().length === 0 || val.length > 512 || val.includes("\0"))) {
      throw new PluginCliError(`Invalid ${flag} value: expected 1-512 non-blank characters.`, {
        code: "invalid_option",
      });
    }
  }
  if (options.file !== undefined) {
    if (options.file.length > 50_000) {
      throw new PluginCliError("Invalid --file value: at most 50,000 paths are allowed.", {
        code: "invalid_option",
      });
    }
    if (options.file.some((f) => f.length === 0 || f.length > 4096 || f.includes("\0"))) {
      throw new PluginCliError("Invalid --file value: expected 1-4096 characters per path.", {
        code: "invalid_option",
      });
    }
  }
  if (options.title !== undefined) {
    const trimmed = options.title.trim();
    if (trimmed.length === 0 || trimmed.length > 500) {
      throw new PluginCliError("Invalid --title value: expected 1-500 non-blank characters.", {
        code: "invalid_option",
      });
    }
  }
  if (options.body !== undefined) {
    const trimmed = options.body.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_OUTBOUND_CHARS) {
      throw new PluginCliError(
        `Invalid --body value: expected 1-${MAX_OUTBOUND_CHARS} non-blank characters.`,
        { code: "invalid_option" },
      );
    }
  }
  if (options["commit-message"] !== undefined) {
    const trimmed = options["commit-message"].trim();
    if (trimmed.length === 0 || trimmed.length > MAX_OUTBOUND_CHARS) {
      throw new PluginCliError(
        `Invalid --commit-message value: expected 1-${MAX_OUTBOUND_CHARS} non-blank characters.`,
        { code: "invalid_option" },
      );
    }
  }
}

function escapePlainTextControlChars(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F\u2028\u2029]/gu, (ch) => {
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    const code = ch.charCodeAt(0);
    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function formatPublishCliResult(
  rawResult: ShipPublishResult,
  json: boolean,
  interactiveConfirmEnabled: boolean,
): { exitCode: number; stdout?: string; stderr?: string } {
  let result = rawResult;
  if (!interactiveConfirmEnabled) {
    if (result.status === "confirmation_required") {
      result = {
        ...result,
        reason: "Pass --confirm to publish headlessly (interactive thread confirmation is disabled).",
      };
    } else if (
      result.status === "blocked" &&
      result.preflight.blockers.some((b) => b.code === "public_repo_auto_commit_refused")
    ) {
      result = {
        ...result,
        preflight: {
          ...result.preflight,
          blockers: result.preflight.blockers.map((b) =>
            b.code === "public_repo_auto_commit_refused"
              ? {
                  ...b,
                  message: b.message.replace(
                    "Pass --allow-public-commit or confirm interactively.",
                    "Pass --allow-public-commit to allow headless committing.",
                  ),
                }
              : b,
          ),
        },
      };
    }
  }

  const exitCode = result.status === "published" || result.status === "dry_run" ? 0 : 1;
  if (json) {
    return { exitCode, stdout: `${JSON.stringify(result, null, 2)}\n` };
  }
  if (result.status === "blocked") {
    const lines = [
      "Preflight blocked publishing:",
      ...result.preflight.blockers.map(
        (b) => `- [${escapePlainTextControlChars(b.code)}] ${escapePlainTextControlChars(b.message)}`,
      ),
    ];
    return { exitCode: 1, stderr: `${lines.join("\n")}\n` };
  }
  if (result.status === "dry_run") {
    const plan = result.preflight.plan!;
    const firstCommitLine = result.commitMessage.split(/\r?\n/u, 1)[0] ?? "";
    const lines = [
      `Dry-run OK for ${escapePlainTextControlChars(plan.repoSlug)} (${plan.isPrivate ? "private" : "public"})`,
      `Branch: ${escapePlainTextControlChars(plan.targetBranch)}${plan.createBranch ? " (new)" : ""} -> ${escapePlainTextControlChars(plan.baseBranch)}`,
      `Files to stage: ${plan.filesToStage.length} | Commit delta: ${plan.expectedCommitPaths.length} | Ahead commits: ${plan.aheadCount}`,
      ...(plan.expectedCommitPaths.length > 0
        ? [`Commit message: ${escapePlainTextControlChars(firstCommitLine)}`]
        : []),
      `PR title: ${escapePlainTextControlChars(result.prTitle)}`,
      ...result.preflight.warnings.map(
        (w) => `Warning [${escapePlainTextControlChars(w.code)}]: ${escapePlainTextControlChars(w.message)}`,
      ),
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }
  if (result.status === "published") {
    const p = result.publish;
    const lines = [
      `Published ${escapePlainTextControlChars(p.branch)} (${escapePlainTextControlChars(p.headSha ?? "unknown")})`,
      ...(p.prUrl ? [`PR #${p.prNumber}: ${escapePlainTextControlChars(p.prUrl)}`] : []),
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }
  if (result.status === "failed") {
    const p = result.publish;
    const plan = result.preflight.plan;
    const branchCreated = plan !== null && plan.createBranch && p.branch === plan.targetBranch;
    const indexUpdated = plan !== null && plan.filesToStage.length > 0 && p.headSha !== null && !p.committed;
    const codeTag = p.errorCode ? ` [${escapePlainTextControlChars(p.errorCode)}]` : "";
    const lines = [`Publish failed${codeTag}: ${escapePlainTextControlChars(p.error ?? "unknown error")}`];
    if (branchCreated || indexUpdated || p.committed || p.pushed || p.prUrl) {
      const parts = [
        `branch=${escapePlainTextControlChars(p.branch)}${branchCreated ? " (created)" : ""}`,
        `committed=${p.committed}`,
        ...(indexUpdated ? ["staged=true"] : []),
        `pushed=${p.pushed}`,
        ...(p.headSha ? [`head=${escapePlainTextControlChars(p.headSha)}`] : []),
        ...(p.prUrl ? [`PR #${p.prNumber}: ${escapePlainTextControlChars(p.prUrl)}`] : []),
      ];
      lines.push(`Partial progress: ${parts.join(", ")}`);
    }
    return { exitCode: 1, stderr: `${lines.join("\n")}\n` };
  }
  if (result.status === "unknown") {
    const lines = [
      `Publish outcome unknown [${escapePlainTextControlChars(result.errorCode)}]: ${escapePlainTextControlChars(result.reason)}`,
    ];
    if (result.observed) {
      const o = result.observed;
      const parts = [
        `committed=${o.committed}`,
        `pushed=${o.pushed}`,
        ...(o.headSha ? [`head=${escapePlainTextControlChars(o.headSha)}`] : []),
        ...(o.remoteHeadSha ? [`remoteHead=${escapePlainTextControlChars(o.remoteHeadSha)}`] : []),
        ...(o.prUrl ? [`PR #${o.prNumber}: ${escapePlainTextControlChars(o.prUrl)}`] : []),
      ];
      lines.push(`Observed: ${parts.join(", ")}`);
    }
    return { exitCode: 1, stderr: `${lines.join("\n")}\n` };
  }
  return {
    exitCode: 1,
    stderr: `Publish ${escapePlainTextControlChars(result.status)}: ${escapePlainTextControlChars(result.reason)}\n`,
  };
}

export function createShipPlugin(deps: ShipPluginDeps = {}): (bb: BbPluginApi) => Promise<void> {
  const interactiveConfirmEnabled = deps.interactiveConfirmEnabled ?? true;
  return async function shipPlugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    defaultReviewMode: {
      type: "select",
      label: "Default review mode",
      description: "Review strategy used when starting /ship without a per-repo override.",
      options: ["triad", "sol-loop", "single"],
      default: "triad",
    },
    defaultReviewEffort: {
      type: "select",
      label: "Default review effort",
      description: "Reasoning level requested for code review seats.",
      options: ["low", "medium", "high", "max"],
      default: "high",
    },
    botLogin: {
      type: "string",
      label: "GitHub bot username",
      description: "Dedicated GitHub bot account used to post reviews, commit statuses, and approvals.",
      default: "",
    },
    botToken: {
      type: "string",
      label: "GitHub bot token",
      description: "Fine-grained PAT for the bot account. Stored in a 0600 file; never exposed to SQLite or UI.",
      secret: true,
    },
    webhookSecret: {
      type: "string",
      label: "GitHub webhook secret",
      description: "Shared HMAC-SHA256 secret for verifying X-Hub-Signature-256 on /webhook/github.",
      secret: true,
    },
    pollIntervalSeconds: {
      type: "number",
      label: "Poller interval (seconds)",
      description: "Zero-token GitHub check cadence for watched PRs (30–900 seconds).",
      experimental_schema: POSITIVE_INT_SCHEMA.min(30).max(900),
      default: 120,
    },
    watchMaxDays: {
      type: "number",
      label: "Max watch duration (days)",
      description: "Maximum age of an unattended PR watch before automatic stop.",
      experimental_schema: POSITIVE_INT_SCHEMA.min(1).max(30),
      default: 7,
    },
    defaultMaxPushesPerCause: {
      type: "number",
      label: "Max pushes per cause",
      description: "Cap on Steward push rounds for a single failing check, conflict, or comment.",
      experimental_schema: POSITIVE_INT_SCHEMA.min(1).max(10),
      default: 3,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = new ShipStore(db);
  const approvalRunStore = new ApprovalRunStore(db);
  const reviewRunStore = new ReviewRunStore(db);
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });

  async function currentDefaults(): Promise<{ status: ShipStatus; repoDefaults: RepoDefaults }> {
    const s = await settings.get();
    const defaultReviewMode = reviewModeSchema.catch("triad").parse(s.defaultReviewMode);
    const defaultReviewEffort = reviewEffortSchema.catch("high").parse(s.defaultReviewEffort);
    const pollIntervalSeconds = Math.max(30, Math.round(s.pollIntervalSeconds || 120));
    const watchMaxDays = Math.max(1, Math.round(s.watchMaxDays || 7));
    const defaultMaxPushesPerCause = Math.max(1, Math.round(s.defaultMaxPushesPerCause || 3));
    return {
      status: {
        pluginVersion: PLUGIN_VERSION,
        botConfigured: typeof s.botToken === "string" && s.botToken.trim().length > 0,
        botLogin: (s.botLogin ?? "").trim(),
        defaultReviewMode,
        defaultReviewEffort,
        pollIntervalSeconds,
        watchMaxDays,
        defaultMaxPushesPerCause,
        repoCount: store.countRepos(),
        activeWatchCount: store.countActiveWatches(),
      },
      repoDefaults: {
        reviewMode: defaultReviewMode,
        reviewEffort: defaultReviewEffort,
        maxPushesPerCause: defaultMaxPushesPerCause,
      },
    };
  }

  function pickSource<T extends { hostId: string; path: string; isDefault?: boolean }>(
    sources: readonly T[],
    requiredHostId?: string,
  ): T | undefined {
    const matching = requiredHostId ? sources.filter((s) => s.hostId === requiredHostId) : sources;
    return matching.find((s) => s.isDefault) ?? matching[0];
  }

  async function resolveHostAndRoot(
    ctx: PluginCliContext,
    hostOverride?: string,
    pathOverride?: string,
  ): Promise<{ hostId: string; root: string }> {
    const explicitHost = hostOverride?.trim() || undefined;
    const explicitPath = pathOverride !== undefined && pathOverride !== "" ? pathOverride : undefined;
    const cwdPath = ctx.cwd !== undefined && ctx.cwd !== "" ? ctx.cwd : undefined;

    const hosts = await bb.sdk.hosts.list();
    let targetHostId: string | undefined;
    if (explicitHost) {
      const matched = hosts.find((h) => h.id === explicitHost || h.name === explicitHost);
      if (!matched) {
        throw new PluginCliError(`Unknown Cloudroom host "${explicitHost}".`, {
          code: "unknown_host",
          hint: "Check `room-cli hosts` or pass a connected host id or name.",
        });
      }
      targetHostId = matched.id;
      if (explicitPath !== undefined) {
        return { hostId: targetHostId, root: explicitPath };
      }
    }

    let envHostId: string | undefined;
    let envPath: string | undefined;
    let projectSources: Array<{ hostId: string; path: string; isDefault?: boolean }> | undefined;

    if (ctx.threadId) {
      try {
        const thread = await bb.sdk.threads.get({ threadId: ctx.threadId });
        if (thread.environmentId) {
          const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
          if (env.hostId) envHostId = env.hostId;
          if (env.path) envPath = env.path;
        }
        if (thread.projectId) {
          const project = await bb.sdk.projects.get({ projectId: thread.projectId });
          projectSources = project.sources;
        }
      } catch {
        // Fall through to ctx.projectId / host lookup.
      }
    }
    if (!projectSources && ctx.projectId) {
      const project = await bb.sdk.projects.get({ projectId: ctx.projectId });
      projectSources = project.sources;
    }

    let cwdHostId: string | undefined;
    if (cwdPath !== undefined) {
      if (envHostId) {
        cwdHostId = envHostId;
      } else if (hosts.length === 1) {
        cwdHostId = hosts[0]!.id;
      }
    }

    if (targetHostId) {
      if (cwdPath !== undefined) {
        if (cwdHostId === targetHostId) {
          return { hostId: targetHostId, root: cwdPath };
        }
        if (cwdHostId === undefined) {
          throw new PluginCliError(`Cannot confirm that working directory belongs to host "${explicitHost}".`, {
            code: "no_checkout_path",
            hint: "Pass --path <dir> for the selected host.",
          });
        }
      }
      if (envHostId === targetHostId && envPath) {
        return { hostId: targetHostId, root: envPath };
      }
      const src = pickSource(projectSources ?? [], targetHostId);
      if (src?.path) {
        return { hostId: targetHostId, root: src.path };
      }
      throw new PluginCliError(`No project checkout path found on host "${explicitHost}".`, {
        code: "no_checkout_path",
        hint: "Pass --path <dir> for the selected host.",
      });
    }

    if (explicitPath !== undefined) {
      const hostId = envHostId ?? pickSource(projectSources ?? [])?.hostId ?? (hosts.length === 1 ? hosts[0]!.id : undefined);
      if (!hostId) {
        if (hosts.length === 0) {
          throw new PluginCliError("No connected Cloudroom host found.", {
            code: "no_host",
            hint: "Pass --host <hostId> or run inside a local project thread.",
          });
        }
        throw new PluginCliError("Multiple Cloudroom hosts connected; specify --host for --path.", {
          code: "ambiguous_host",
          hint: "Pass --host <hostId> alongside --path <dir>.",
        });
      }
      return { hostId, root: explicitPath };
    }

    if (cwdPath !== undefined) {
      if (cwdHostId !== undefined) {
        return { hostId: cwdHostId, root: cwdPath };
      }
      throw new PluginCliError("Cannot determine which Cloudroom host owns the current working directory.", {
        code: "no_checkout_path",
        hint: "Pass --host <hostId> and --path <dir>.",
      });
    }

    if (envHostId && envPath) {
      return { hostId: envHostId, root: envPath };
    }
    const src = pickSource(projectSources ?? [], envHostId);
    if (src?.path) {
      return { hostId: envHostId ?? src.hostId, root: src.path };
    }
    if (hosts.length === 0) {
      throw new PluginCliError("No connected Cloudroom host found.", {
        code: "no_host",
        hint: "Pass --host <hostId> or run inside a local project thread.",
      });
    }
    throw new PluginCliError("Could not determine checkout directory.", {
      code: "no_checkout_path",
      hint: "Pass --path <dir> or run from inside a repository checkout.",
    });
  }

  bb.rpc.register(rpcContract, {
    status: async () => (await currentDefaults()).status,
    listRepos: async () => store.listRepos(),
    upsertRepo: async (input) => {
      const { repoDefaults } = await currentDefaults();
      return store.upsertRepo(input, repoDefaults, {
        actor: "rpc",
        action: "repo.upsert",
        detail: (saved) => ({ repo: saved.repo, reviewMode: saved.reviewMode, approvalsMode: saved.approvalsMode }),
      });
    },
    listWatches: async (input) => store.listWatches(input),
    listAudit: async (input) => store.listAudit(input),
    listApprovalRuns: async (input) => approvalRunStore.listApprovalRuns(input),
    listReviewRuns: async (input) => reviewRunStore.listReviewRuns(input),
    getWatch: async (input) => store.getWatch(input.id),
    pauseWatch: async (input) => store.transitionWatchState(input.id, "paused", { actor: "rpc", nowMs: deps.nowMs?.() }),
    resumeWatch: async (input) => store.transitionWatchState(input.id, "watching", { actor: "rpc", nowMs: deps.nowMs?.() }),
    stopWatch: async (input) =>
      store.transitionWatchState(input.id, "stopped", {
        stopReason: input.reason,
        actor: "rpc",
        nowMs: deps.nowMs?.(),
      }),
  });

  const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
  bb.http.route(
    "POST",
    "/webhook/github",
    async (c) => {
      const s = await settings.get();
      const secret = typeof s.webhookSecret === "string" ? s.webhookSecret.trim() : "";
      if (!secret) {
        return c.json({ ok: false, error: "webhook_not_configured" }, 503);
      }

      const rawBuf = new Uint8Array(await c.req.arrayBuffer());
      if (rawBuf.byteLength > MAX_WEBHOOK_BODY_BYTES) {
        return c.json({ ok: false, error: "payload_too_large" }, 413);
      }

      const sigHeader = c.req.header("x-hub-signature-256");
      if (!verifyGitHubWebhookSignature(rawBuf, sigHeader, secret)) {
        return c.json({ ok: false, error: "invalid_signature" }, 401);
      }

      const eventHeader = c.req.header("x-github-event") ?? "";
      const action = classifyGitHubWebhookEvent(eventHeader);
      store.appendAudit({
        actor: "webhook.github",
        action: "webhook.received",
        outcome: action,
        detail: {
          event: eventHeader.slice(0, 64),
          action,
          bytes: rawBuf.byteLength,
        },
        ts: deps.nowMs?.(),
      });

      return c.json({ ok: true, action }, 200);
    },
    { auth: "none" },
  );

  bb.background.schedule("ship-poller", "*/2 * * * *", async () => {
    await runStewardPollSweep(store, {
      nowMs: deps.nowMs,
      onPollWatch: deps.onPollWatch,
    });
  });

  bb.cli.register(
    defineCli({
      name: "ship",
      summary: "Publish, review, steward, and approve GitHub pull requests.",
      description:
        "Cloudroom Ship manages GitHub PR publishing, multi-model triad/sol-loop reviews, persistent PR Steward watches, and policy approvals.",
      commands: {
        status: cliCommand({
          summary: "Show Ship plugin configuration, bot status, and active watch counts.",
          options: {
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            const { status } = await currentDefaults();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(status, null, 2)}\n` };
            }
            const lines = [
              `Ship v${status.pluginVersion}`,
              `Bot identity: ${status.botConfigured ? `configured${status.botLogin ? ` (${status.botLogin})` : ""}` : "not configured"}`,
              `Default review: ${status.defaultReviewMode} (${status.defaultReviewEffort})`,
              `Poller: ${status.pollIntervalSeconds}s | Max watch: ${status.watchMaxDays}d | Push cap: ${status.defaultMaxPushesPerCause}/cause`,
              `Repos configured: ${status.repoCount} | Active watches: ${status.activeWatchCount}`,
            ];
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "repos list": cliCommand({
          summary: "List per-repository Ship configurations.",
          options: {
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            const repos = store.listRepos();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(repos, null, 2)}\n` };
            }
            if (repos.length === 0) {
              return { exitCode: 0, stdout: "No repositories configured yet. Run `room-cli ship repos set owner/repo`.\n" };
            }
            const lines = repos.map(
              (r: RepoConfig) =>
                `${r.repo}\tenabled=${r.enabled}\treview=${r.reviewMode}:${r.reviewEffort}\tsteward=${r.autoSteward}\tapprovals=${r.approvalsMode}\tpushes<=${r.maxPushesPerCause}`,
            );
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "repos set": cliCommand({
          summary: "Create or update Ship settings for a GitHub repository.",
          positionals: [{ name: "repo", description: "GitHub repository (owner/repo).", required: true }],
          options: {
            "review-mode": {
              type: "enum",
              values: ["triad", "sol-loop", "single"],
              description: "Review mode for this repository.",
            },
            effort: {
              type: "enum",
              values: ["low", "medium", "high", "max"],
              description: "Review reasoning effort.",
            },
            "auto-steward": {
              type: "enum",
              values: ["manual", "auto"],
              description: "Manual (/ship or /steward) or automatic PR watching.",
            },
            approvals: {
              type: "enum",
              values: ["off", "observe", "enforce"],
              description: "Claude Approvals policy evaluation mode.",
            },
            "max-pushes": {
              type: "integer",
              min: 1,
              max: 20,
              description: "Maximum Steward pushes per cause.",
            },
            "max-rounds": {
              type: "integer",
              min: 1,
              max: 10,
              description: "Maximum review rounds.",
            },
            enabled: {
              type: "boolean",
              description: "Enable Ship for this repository.",
            },
            disabled: {
              type: "boolean",
              description: "Disable Ship for this repository.",
            },
            json: {
              type: "boolean",
              description: "Print JSON output.",
            },
          },
          constraints: [{ kind: "at-most-one", options: ["enabled", "disabled"] }],
          async run({ positionals, options }) {
            const parsedRepo = repoSlugSchema.safeParse(positionals.repo);
            if (!parsedRepo.success) {
              throw new PluginCliError(`Invalid repository "${positionals.repo}": expected owner/repo.`, {
                code: "invalid_repo",
              });
            }
            const { repoDefaults } = await currentDefaults();
            const saved = store.upsertRepo(
              {
                repo: parsedRepo.data,
                ...(options.enabled ? { enabled: true } : options.disabled ? { enabled: false } : {}),
                ...(options["review-mode"] ? { reviewMode: reviewModeSchema.parse(options["review-mode"]) } : {}),
                ...(options.effort ? { reviewEffort: reviewEffortSchema.parse(options.effort) } : {}),
                ...(options["auto-steward"] ? { autoSteward: autoStewardSchema.parse(options["auto-steward"]) } : {}),
                ...(options.approvals ? { approvalsMode: approvalsModeSchema.parse(options.approvals) } : {}),
                ...(options["max-pushes"] !== undefined ? { maxPushesPerCause: options["max-pushes"] } : {}),
                ...(options["max-rounds"] !== undefined ? { maxReviewRounds: options["max-rounds"] } : {}),
              },
              repoDefaults,
              {
                actor: "cli",
                action: "repo.set",
                detail: (row) => ({ repo: row.repo }),
              },
            );
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(saved, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Saved ${saved.repo}: enabled=${saved.enabled} review=${saved.reviewMode}:${saved.reviewEffort} steward=${saved.autoSteward} approvals=${saved.approvalsMode}\n`,
            };
          },
        }),
        "safety-check": cliCommand({
          summary: "Inspect a checkout through the host daemon and classify changed files against Ship safety rules.",
          options: {
            path: { type: "string", description: "Absolute path to git checkout on the target host." },
            host: { type: "string", description: "Cloudroom host id or name." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }, ctx) {
            const { hostId, root } = await resolveHostAndRoot(ctx, options.host, options.path);
            const [inspection, pinSnap] = await Promise.all([
              hostClient.call("inspectCheckout", { root }, { hostId }),
              hostClient.call("computePins", { root }, { hostId }),
            ]);
            const neverEditFiles = inspection.changedFiles.filter((f) => isNeverEditPath(f));
            const secretFiles = inspection.changedFiles.filter((f) => isSecretFilename(f));
            const payload = {
              hostId,
              inspection,
              neverEditFiles,
              secretFiles,
              pinsOk: pinSnap.ok,
              pinCount: Object.keys(pinSnap.pins).length,
              pinError: pinSnap.error,
            };
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n` };
            }
            const lines = [
              `Host: ${hostId} | Checkout: ${inspection.root}`,
              `Branch: ${inspection.branch ?? "(detached)"} | HEAD: ${inspection.headSha ?? "(none)"} | Clean: ${inspection.isClean}`,
              `Changed files: ${inspection.changedFiles.length} | Never-edit hits: ${neverEditFiles.length} | Secret-filename hits: ${secretFiles.length}`,
              `Hard links: ${inspection.hardLinks.length} | Submodules: ${inspection.submodules.length} | In-progress op: ${inspection.inProgressOp ?? "none"}`,
              `Git-dir link issue: ${inspection.gitDirLinkIssue ?? "none"} | Pins captured: ${payload.pinCount} (${pinSnap.ok ? "ok" : pinSnap.error})`,
            ];
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        publish: cliCommand({
          summary: "Run safety preflight, confirm, commit/push changes, and open or update a GitHub PR.",
          options: {
            path: { type: "string", description: "Absolute path to git checkout on the target host." },
            host: { type: "string", description: "Cloudroom host id or name." },
            remote: {
              type: "string",
              description: "Git remote name (defaults to origin, or the first GitHub/configured remote).",
            },
            branch: {
              type: "string",
              description: "Target branch name (auto-created when on the default/base branch or differing from current branch).",
            },
            base: {
              type: "string",
              description:
                "Target base branch for the PR (defaults to an existing open PR's base branch when updating it, otherwise the repo default branch).",
            },
            file: {
              type: "string",
              repeatable: true,
              description: "Restrict staged/committed files to explicit relative path(s).",
            },
            title: { type: "string", description: "PR title hint." },
            body: { type: "string", description: "PR description hint." },
            "commit-message": { type: "string", description: "Commit message to use when staging dirty changes." },
            draft: {
              type: "boolean",
              description: "Create the PR as a draft (when omitted on an existing PR, preserves its current draft state).",
            },
            "dry-run": { type: "boolean", description: "Run preflight and preview texts without modifying git or GitHub." },
            confirm: { type: "boolean", description: "Confirm headless publishing without an interactive thread card." },
            "allow-public-commit": { type: "boolean", description: "Allow non-interactive staging/committing on public repos." },
            "no-footer": { type: "boolean", description: "Omit the Cloudroom attribution footer from PR description." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }, ctx) {
            throwIfAborted(ctx.signal);
            validatePublishCliOptions(options);
            const threadId = ctx.threadId?.trim() || undefined;
            if (threadId && !options["dry-run"] && !interactiveConfirmEnabled) {
              throw new PluginCliError(
                'Interactive publish confirmation UI ("ship-publish-confirm") is disabled in this plugin configuration; threaded publishing is unavailable.',
                {
                  code: "interactive_confirm_unavailable",
                  hint: "Use --dry-run to preview headless preflight and PR text, or run outside a thread with --confirm.",
                },
              );
            }

            const { hostId, root } = await resolveHostAndRoot(ctx, options.host, options.path);
            throwIfAborted(ctx.signal);
            if (root.length === 0 || root.length > 4096) {
              throw new PluginCliError("Checkout path exceeds maximum supported length.", { code: "invalid_option" });
            }

            let cancelledBeforePublishDispatch = false;
            const callPreMutationHostRpc = async <
              MethodName extends
                | "inspectPublishContext"
                | "computePins"
                | "verifyPins"
                | "scanOutboundForLocalSecrets",
            >(
              method: MethodName,
              input: Parameters<typeof hostClient.call<MethodName>>[1],
              timeoutMs: number,
            ) => {
              throwIfAborted(ctx.signal);
              try {
                const res = await hostClient.call(method, input, {
                  hostId,
                  ...(ctx.signal ? { signal: ctx.signal } : {}),
                  timeoutMs,
                });
                throwIfAborted(ctx.signal);
                return res;
              } catch (err) {
                if (err instanceof PluginCliError) throw err;
                if (ctx.signal?.aborted || isAbortError(err)) {
                  throw new PluginCliError("Publish command cancelled.", { code: "cancelled" });
                }
                throw err;
              }
            };

            const result: ShipPublishResult = await runShipPublish(
              {
                hostId,
                root,
                threadId,
                remote: options.remote,
                requestedBranch: options.branch,
                baseBranch: options.base,
                ...(options.file && options.file.length > 0 ? { includeFiles: options.file } : {}),
                titleHint: options.title,
                bodyHint: options.body,
                commitMessageHint: options["commit-message"],
                ...(options.draft ? { draft: true } : {}),
                dryRun: options["dry-run"],
                confirm: options.confirm,
                ...(options["dry-run"] && !interactiveConfirmEnabled ? { skipConfirmation: true } : {}),
                allowPublicCommit: options["allow-public-commit"],
                includeFooter: !options["no-footer"],
                minDwellMs: deps.minDwellMs,
                nowMs: deps.nowMs,
                monotonicMs: deps.monotonicMs,
              },
              {
                inspectPublishContext: (input) =>
                  callPreMutationHostRpc(
                    "inspectPublishContext",
                    {
                      root: input.root,
                      ...(input.remote !== undefined ? { remote: input.remote } : {}),
                      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
                      ...(input.requestedBranch !== undefined ? { requestedBranch: input.requestedBranch } : {}),
                      ...(input.includeFiles !== undefined ? { includeFiles: [...input.includeFiles] } : {}),
                    },
                    HOST_INSPECT_PUBLISH_TIMEOUT_MS,
                  ),
                publishChanges: (input) => {
                  if (ctx.signal?.aborted) {
                    cancelledBeforePublishDispatch = true;
                    throw new PluginCliError("Publish command cancelled.", { code: "cancelled" });
                  }
                  return hostClient.call("publishChanges", input, {
                    hostId,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                    timeoutMs: HOST_PUBLISH_CHANGES_TIMEOUT_MS,
                  });
                },
                computePins: (input) => callPreMutationHostRpc("computePins", input, HOST_AUX_CHECK_TIMEOUT_MS),
                verifyPins: (input) => callPreMutationHostRpc("verifyPins", input, HOST_AUX_CHECK_TIMEOUT_MS),
                scanOutboundForLocalSecrets: (input) =>
                  callPreMutationHostRpc("scanOutboundForLocalSecrets", input, HOST_AUX_CHECK_TIMEOUT_MS),
                requestInput: async (req) => {
                  if (!interactiveConfirmEnabled) {
                    throw new PluginCliError(
                      'Interactive publish confirmation UI ("ship-publish-confirm") is disabled in this plugin configuration; threaded publishing is unavailable.',
                      { code: "interactive_confirm_unavailable" },
                    );
                  }
                  throwIfAborted(ctx.signal);
                  const res = await bb.ui.requestInput(req, ctx.signal ? { signal: ctx.signal } : undefined);
                  if (ctx.signal?.aborted) {
                    return { outcome: "cancelled", reason: "request-aborted" };
                  }
                  return res;
                },
                store: {
                  appendAudit: (entry) => {
                    if (cancelledBeforePublishDispatch && entry.action === "publish.unknown_outcome") {
                      return 0;
                    }
                    return store.appendAudit(entry);
                  },
                },
              },
            );

            if (cancelledBeforePublishDispatch) {
              throw new PluginCliError("Publish command cancelled.", { code: "cancelled" });
            }

            return formatPublishCliResult(result, Boolean(options.json), interactiveConfirmEnabled);
          },
        }),
        "approvals check": cliCommand({
          summary: "Evaluate approval policy rules for a pull request.",
          positionals: [{ name: "pr", description: "Pull request number.", required: true }],
          options: {
            repo: { type: "string", description: "GitHub repository slug (owner/repo)." },
            path: { type: "string", description: "Checkout directory path (defaults to cwd or active thread checkout)." },
            host: { type: "string", description: "Cloudroom host id or name." },
            remote: { type: "string", description: "Git remote name (default: origin)." },
            "dry-run": { type: "boolean", description: "Evaluate policy without posting or auto-merging." },
            post: { type: "boolean", description: "Post Commit Status and bot review using configured repo mode." },
            automerge: { type: "boolean", description: "Attempt dev-only auto-merge if enforce mode and guard pass." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ positionals, options }, ctx) {
            throwIfAborted(ctx.signal);
            const prNumber = Number(positionals.pr);
            if (!Number.isInteger(prNumber) || prNumber < 1) {
              throw new PluginCliError(`Invalid PR number "${positionals.pr}". Expected a positive integer.`, {
                code: "invalid_arg",
              });
            }
            if (options.repo !== undefined && !repoSlugSchema.safeParse(options.repo).success) {
              throw new PluginCliError(`Invalid --repo "${options.repo}". Expected owner/repo.`, {
                code: "invalid_option",
              });
            }

            const { hostId, root } = await resolveHostAndRoot(ctx, options.host, options.path);
            throwIfAborted(ctx.signal);

            const s = await settings.get();
            const botToken = typeof s.botToken === "string" ? s.botToken.trim() : "";
            const botLogin = typeof s.botLogin === "string" ? s.botLogin.trim() : "";
            const botClient = botToken ? new GitHubBotClient({ token: botToken, botLogin }) : null;

            const resolvedRepoSlug = options.repo?.trim();

            const result: ApprovalsCheckResult = await runApprovalsCheck(
              {
                hostId,
                root,
                prNumber,
                ...(resolvedRepoSlug ? { repo: resolvedRepoSlug } : {}),
                ...(options.remote ? { remote: options.remote } : {}),
                dryRun: options["dry-run"],
                post: options.post,
                automerge: options.automerge,
                signal: ctx.signal,
                nowMs: deps.nowMs,
              },
              {
                resolveRepoConfig: (repo) => store.getRepo(repo),
                inspectApprovalsContext: (input) =>
                  hostClient.call("inspectApprovalsContext", input, {
                    hostId,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                    timeoutMs: HOST_INSPECT_PUBLISH_TIMEOUT_MS,
                  }),
                loadCheckRuns: (input) =>
                  hostClient.call("fetchPrCheckRuns", input, {
                    hostId,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                    timeoutMs: HOST_AUX_CHECK_TIMEOUT_MS,
                  }),
                scanOutboundForLocalSecrets: (input) =>
                  hostClient.call("scanOutboundForLocalSecrets", input, {
                    hostId,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                    timeoutMs: HOST_AUX_CHECK_TIMEOUT_MS,
                  }),
                botClient,
                approvalRunStore,
                appendAudit: (entry) => store.appendAudit(entry),
              },
            );

            const postFailed =
              Boolean(options.post) &&
              !options["dry-run"] &&
              (!result.report ||
                result.report.error !== null ||
                (result.effectiveMode !== "off" &&
                  (!result.report.statusPosted || !result.report.reviewPosted)));
            const automergeFailed =
              Boolean(options.automerge) && !options["dry-run"] && !result.automerge.merged;
            const exitCode =
              result.decision.failClosedTriggered ||
              result.decision.verdict === "request_changes" ||
              postFailed ||
              automergeFailed
                ? 1
                : 0;
            if (options.json) {
              return { exitCode, stdout: `${JSON.stringify(result, null, 2)}\n` };
            }
            const lines = [
              `Approvals check for ${escapePlainTextControlChars(result.repo)}#${result.prNumber} (${result.effectiveMode}${result.dryRun ? ", dry-run" : ""})`,
              `Verdict: ${result.decision.verdict} | Required seats: ${result.decision.requiredSeats} | Fail-closed: ${result.decision.failClosedTriggered}`,
              `Matched rules: ${result.decision.matchedRuleIds.length > 0 ? result.decision.matchedRuleIds.join(", ") : "(none)"}`,
              ...(result.report
                ? [`Reported: status=${result.report.statusPosted} review=${result.report.reviewPosted}${result.report.error ? ` error=${result.report.error}` : ""}`]
                : []),
              ...(result.automerge.requested
                ? [`Auto-merge: allowed=${result.automerge.allowed} merged=${result.automerge.merged}${result.automerge.reason ? ` (${result.automerge.reason})` : ""}`]
                : []),
            ];
            return { exitCode, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "approvals runs": cliCommand({
          summary: "List recent approval evaluation runs.",
          options: {
            repo: { type: "string", description: "Filter by owner/repo." },
            pr: { type: "integer", min: 1, max: 1_000_000_000, description: "Filter by PR number." },
            limit: { type: "integer", min: 1, max: 200, description: "Maximum runs to return (1-200)." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            if (options.repo !== undefined && !repoSlugSchema.safeParse(options.repo).success) {
              throw new PluginCliError(`Invalid --repo "${options.repo}". Expected owner/repo.`, {
                code: "invalid_option",
              });
            }
            const runs = approvalRunStore.listApprovalRuns({
              ...(options.repo ? { repo: options.repo } : {}),
              ...(options.pr !== undefined ? { prNumber: options.pr } : {}),
              ...(options.limit !== undefined ? { limit: options.limit } : {}),
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(runs, null, 2)}\n` };
            }
            if (runs.length === 0) {
              return { exitCode: 0, stdout: "No approval runs recorded.\n" };
            }
            const lines = runs.map(
              (r) =>
                `${r.id}  ${r.repo}#${r.prNumber}  ${r.headSha.slice(0, 7)}  mode=${r.mode}  status=${r.statusPosted}  review=${r.reviewPosted}`,
            );
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "review run": cliCommand({
          summary: "Inspect PR diff and run a Ship review (or --dry-run).",
          positionals: [{ name: "pr", description: "Pull request number.", required: true }],
          options: {
            repo: { type: "string", description: "GitHub repository slug (owner/repo)." },
            path: { type: "string", description: "Checkout directory path (defaults to cwd or active thread checkout)." },
            host: { type: "string", description: "Cloudroom host id or name." },
            remote: { type: "string", description: "Git remote name (default: origin)." },
            mode: {
              type: "enum",
              values: ["triad", "sol-loop", "single"],
              description: "Review mode override.",
            },
            round: { type: "integer", min: 1, max: 10, description: "Review round number (default: 1)." },
            "dry-run": { type: "boolean", description: "Inspect PR diff and resolve mode without running seats." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ positionals, options }, ctx) {
            throwIfAborted(ctx.signal);
            const prNumber = Number(positionals.pr);
            if (!Number.isInteger(prNumber) || prNumber < 1) {
              throw new PluginCliError(`Invalid PR number "${positionals.pr}". Expected a positive integer.`, {
                code: "invalid_arg",
              });
            }
            if (options.repo !== undefined && !repoSlugSchema.safeParse(options.repo).success) {
              throw new PluginCliError(`Invalid --repo "${options.repo}". Expected owner/repo.`, {
                code: "invalid_option",
              });
            }

            const { hostId, root } = await resolveHostAndRoot(ctx, options.host, options.path);
            throwIfAborted(ctx.signal);

            const { status } = await currentDefaults();
            const result: ShipReviewResult = await runShipReview(
              {
                hostId,
                root,
                prNumber,
                ...(options.repo ? { repo: options.repo.trim() } : {}),
                ...(options.remote ? { remote: options.remote } : {}),
                ...(options.mode ? { mode: options.mode } : {}),
                ...(options.round !== undefined ? { round: options.round } : {}),
                dryRun: options["dry-run"],
                signal: ctx.signal,
                nowMs: deps.nowMs,
              },
              {
                resolveRepoConfig: (repo) => store.getRepo(repo),
                defaultReviewMode: status.defaultReviewMode,
                inspectReviewContext: (input) =>
                  hostClient.call("inspectReviewContext", input, {
                    hostId,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                    timeoutMs: HOST_INSPECT_PUBLISH_TIMEOUT_MS,
                  }),
                ...(deps.reviewSeats ? { seats: deps.reviewSeats } : {}),
                ...(deps.reviewFallbackPool ? { fallbackPool: deps.reviewFallbackPool } : {}),
                ...(deps.reviewExecutor !== undefined ? { executor: deps.reviewExecutor } : {}),
                reviewRunStore,
                appendAudit: (entry) => store.appendAudit(entry),
              },
            );

            const exitCode =
              result.review && result.review.verdict !== "APPROVE" ? 1 : 0;
            if (options.json) {
              return { exitCode, stdout: `${JSON.stringify(result, null, 2)}\n` };
            }
            const lines = [
              `Review for ${escapePlainTextControlChars(result.repo)}#${result.prNumber} (${result.mode}, round ${result.round}${result.dryRun ? ", dry-run" : ""})`,
              `Head: ${result.headSha.slice(0, 12)} | Base: ${result.baseSha.slice(0, 12)} | Diff: ${result.diffBytes} bytes`,
              ...(result.review
                ? [
                    `Verdict: ${result.review.verdict} | Valid seats: ${result.review.validSeats}/${result.review.targetSeats} | Findings: ${result.findings.length}`,
                  ]
                : []),
            ];
            return { exitCode, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "review runs": cliCommand({
          summary: "List recent Ship review runs.",
          options: {
            repo: { type: "string", description: "Filter by owner/repo." },
            pr: { type: "integer", min: 1, max: 1_000_000_000, description: "Filter by PR number." },
            limit: { type: "integer", min: 1, max: 200, description: "Maximum runs to return (1-200)." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            if (options.repo !== undefined && !repoSlugSchema.safeParse(options.repo).success) {
              throw new PluginCliError(`Invalid --repo "${options.repo}". Expected owner/repo.`, {
                code: "invalid_option",
              });
            }
            const runs = reviewRunStore.listReviewRuns({
              ...(options.repo ? { repo: options.repo } : {}),
              ...(options.pr !== undefined ? { prNumber: options.pr } : {}),
              ...(options.limit !== undefined ? { limit: options.limit } : {}),
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(runs, null, 2)}\n` };
            }
            if (runs.length === 0) {
              return { exitCode: 0, stdout: "No review runs recorded.\n" };
            }
            const lines = runs.map(
              (r) =>
                `${r.id}  ${r.repo}#${r.prNumber}  ${r.headSha.slice(0, 7)}  mode=${r.mode}  r${r.round}  verdict=${r.verdict}`,
            );
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        terms: cliCommand({
          summary: "View or accept Cloudroom PR Steward terms.",
          options: {
            accept: { type: "boolean", description: "Accept PR Steward terms for this server." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            const now = deps.nowMs?.() ?? Date.now();
            if (options.accept) {
              store.acceptStewardTerms("cli", now);
            }
            const acceptedAtRaw = store.getMeta("steward_terms_accepted_at");
            const accepted = acceptedAtRaw !== null;
            const payload = { accepted, acceptedAt: acceptedAtRaw ? Number(acceptedAtRaw) : null };
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: accepted
                ? `Steward terms accepted (at ${new Date(Number(acceptedAtRaw)).toISOString()}).\n`
                : "Steward terms not yet accepted. Run `room-cli ship terms --accept`.\n",
            };
          },
        }),
        steward: cliCommand({
          summary: "Start a persistent PR Steward watch for a GitHub pull request.",
          options: {
            repo: { type: "string", description: "GitHub repository slug (owner/repo)." },
            pr: { type: "integer", min: 1, max: 1_000_000_000, description: "Pull request number." },
            base: { type: "string", description: "Expected base branch name (verified against PR)." },
            head: { type: "string", description: "Expected head branch name (verified against PR)." },
            remote: { type: "string", description: "Git remote name (default: origin)." },
            path: { type: "string", description: "Checkout directory path." },
            host: { type: "string", description: "Cloudroom host id or name." },
            "accept-terms": { type: "boolean", description: "Accept PR Steward terms if not yet accepted." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }, ctx) {
            throwIfAborted(ctx.signal);
            const now = deps.nowMs?.() ?? Date.now();
            if (options["accept-terms"]) {
              store.acceptStewardTerms("cli", now);
            }
            if (store.getMeta("steward_terms_accepted_at") === null) {
              throw new PluginCliError("PR Steward terms must be accepted before starting a watch.", {
                code: "terms_not_accepted",
                hint: "Run `room-cli ship terms --accept` or pass `--accept-terms`.",
              });
            }
            if (!options.repo || !repoSlugSchema.safeParse(options.repo).success) {
              throw new PluginCliError("Missing or invalid --repo <owner/repo>.", { code: "invalid_option" });
            }
            if (options.pr === undefined) {
              throw new PluginCliError("Missing required --pr <number>.", { code: "invalid_option" });
            }
            for (const [flag, val] of [
              ["--base", options.base],
              ["--head", options.head],
              ["--remote", options.remote],
            ] as const) {
              if (val !== undefined && (val.trim().length === 0 || /[\x00-\x1F\x7F-\x9F\u2028\u2029]/u.test(val))) {
                throw new PluginCliError(`Invalid ${flag} value: control characters and blank values are disallowed.`, {
                  code: "invalid_option",
                });
              }
            }

            const existing = store.findActiveWatchByPr(options.repo, options.pr);
            if (existing) {
              throw new PluginCliError(
                `An active watch (${existing.id}) already exists for ${existing.repo}#${existing.prNumber}.`,
                { code: "watch_already_exists" },
              );
            }

            const { hostId, root } = await resolveHostAndRoot(ctx, options.host, options.path);
            throwIfAborted(ctx.signal);

            // Verify checkout remote matches --repo and resolve real PR refs from GitHub.
            const prCtx = await hostClient.call(
              "inspectReviewContext",
              {
                root,
                prNumber: options.pr,
                repo: options.repo,
                ...(options.remote ? { remote: options.remote.trim() } : {}),
              },
              {
                hostId,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                timeoutMs: HOST_INSPECT_PUBLISH_TIMEOUT_MS,
              },
            );
            throwIfAborted(ctx.signal);

            if (options.base !== undefined && options.base.trim() !== prCtx.baseBranch) {
              throw new PluginCliError(
                `PR #${options.pr} base branch is "${prCtx.baseBranch}", which does not match --base "${options.base.trim()}".`,
                { code: "branch_mismatch" },
              );
            }
            if (options.head !== undefined && options.head.trim() !== prCtx.headBranch) {
              throw new PluginCliError(
                `PR #${options.pr} head branch is "${prCtx.headBranch}", which does not match --head "${options.head.trim()}".`,
                { code: "branch_mismatch" },
              );
            }

            const pinSnap = await hostClient.call(
              "computePins",
              { root },
              {
                hostId,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                timeoutMs: HOST_AUX_CHECK_TIMEOUT_MS,
              },
            );
            if (!pinSnap.ok) {
              throw new PluginCliError(`Failed to snapshot checkout tamper pins: ${pinSnap.error ?? "unknown error"}`, {
                code: "pins_failed",
              });
            }

            const { status } = await currentDefaults();
            const ttlMs = status.watchMaxDays * 86_400_000;
            const watchId = `watch_${randomUUID()}`;
            let watch;
            try {
              watch = store.createWatch({
                id: watchId,
                projectId: ctx.projectId ?? null,
                hostId,
                worktreePath: root,
                repo: prCtx.repo,
                prNumber: options.pr,
                headBranch: prCtx.headBranch,
                headRemote: options.remote?.trim() || "origin",
                baseBranch: prCtx.baseBranch,
                baseRemote: options.remote?.trim() || "origin",
                lastHeadSha: prCtx.headSha,
                pinsJson: JSON.stringify(pinSnap.pins),
                startedAt: now,
                expiresAt: now + ttlMs,
                actor: "cli",
              });
            } catch (err) {
              const code = (err as { code?: unknown } | null)?.code;
              if (code === "SQLITE_CONSTRAINT_UNIQUE") {
                throw new PluginCliError(
                  `An active watch already exists for ${prCtx.repo}#${options.pr}.`,
                  { code: "watch_already_exists" },
                );
              }
              throw err;
            }

            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(watch, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Started Steward watch ${escapePlainTextControlChars(watch.id)} for ${escapePlainTextControlChars(watch.repo)}#${watch.prNumber} (${escapePlainTextControlChars(watch.headBranch)} -> ${escapePlainTextControlChars(watch.baseBranch)})\n`,
            };
          },
        }),
        watches: cliCommand({
          summary: "List PR Steward watches.",
          options: {
            state: { type: "string", description: "Filter by watch state (watching, paused, stopped, etc.)." },
            limit: { type: "integer", min: 1, max: 200, description: "Maximum watches to return (1-200)." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            const watches = store.listWatches({
              ...(options.state ? { state: options.state } : {}),
              ...(options.limit !== undefined ? { limit: options.limit } : {}),
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(watches, null, 2)}\n` };
            }
            if (watches.length === 0) {
              return { exitCode: 0, stdout: "No Steward watches found.\n" };
            }
            const lines = watches.map(
              (w) =>
                `${escapePlainTextControlChars(w.id)}  ${escapePlainTextControlChars(w.repo)}#${w.prNumber}  state=${escapePlainTextControlChars(w.state)}  ${escapePlainTextControlChars(w.headBranch)}->${escapePlainTextControlChars(w.baseBranch)}`,
            );
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        pause: cliCommand({
          summary: "Pause an active PR Steward watch.",
          positionals: [{ name: "watchId", description: "Watch ID.", required: true }],
          options: {
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ positionals, options }) {
            const watch = store.transitionWatchState(positionals.watchId, "paused", {
              actor: "cli",
              nowMs: deps.nowMs?.(),
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(watch, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Paused watch ${escapePlainTextControlChars(watch.id)} (${escapePlainTextControlChars(watch.repo)}#${watch.prNumber}).\n`,
            };
          },
        }),
        resume: cliCommand({
          summary: "Resume a paused PR Steward watch.",
          positionals: [{ name: "watchId", description: "Watch ID.", required: true }],
          options: {
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ positionals, options }) {
            const watch = store.transitionWatchState(positionals.watchId, "watching", {
              actor: "cli",
              nowMs: deps.nowMs?.(),
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(watch, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Resumed watch ${escapePlainTextControlChars(watch.id)} (${escapePlainTextControlChars(watch.repo)}#${watch.prNumber}).\n`,
            };
          },
        }),
        stop: cliCommand({
          summary: "Stop a PR Steward watch.",
          positionals: [{ name: "watchId", description: "Watch ID.", required: true }],
          options: {
            reason: { type: "string", description: "Optional stop reason." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ positionals, options }) {
            const watch = store.transitionWatchState(positionals.watchId, "stopped", {
              stopReason: options.reason,
              actor: "cli",
              nowMs: deps.nowMs?.(),
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(watch, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Stopped watch ${escapePlainTextControlChars(watch.id)} (${escapePlainTextControlChars(watch.repo)}#${watch.prNumber}).\n`,
            };
          },
        }),
        "gates plan": cliCommand({
          summary: "Compute the deterministic container gate plan for a repository and base branch.",
          options: {
            repo: { type: "string", description: "GitHub repository slug (owner/repo)." },
            base: { type: "string", description: "Target base branch (default: main)." },
            bootstrap: { type: "boolean", description: "Repo has scripts/ci/bootstrap-cloudroom.sh." },
            kiri: { type: "boolean", description: "Repo has Kiri merge-guard runner." },
            json: { type: "boolean", description: "Print JSON output." },
          },
          async run({ options }) {
            if (!options.repo || !repoSlugSchema.safeParse(options.repo).success) {
              throw new PluginCliError("Missing or invalid --repo <owner/repo>.", { code: "invalid_option" });
            }
            const plan = detectContainerGatePlan({
              repoSlug: options.repo,
              baseBranch: options.base?.trim() || "main",
              hasBootstrapCloudroom: Boolean(options.bootstrap),
              hasMergeEligibilityScript: false,
              kiriFiles: options.kiri ? ["scripts/ci/kiri-merge-guard.sh"] : [],
              inCloudSandbox: false,
            });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(plan, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Gate plan for ${escapePlainTextControlChars(options.repo)} (${escapePlainTextControlChars(options.base?.trim() || "main")}): kind=${plan.repoKind}, bootstrap=${plan.hasBootstrapCloudroom}, kiri=${plan.kiriFiles.length > 0}\n`,
            };
          },
        }),
      },
    }),
  );
  };
}

export default async function shipPlugin(bb: BbPluginApi): Promise<void> {
  return createShipPlugin()(bb);
}
