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
import { isNeverEditPath, isSecretFilename } from "./src/safety/never-edit.js";

export const PLUGIN_VERSION = "0.1.0";

const POSITIVE_INT_SCHEMA = z.number().int();

export default async function shipPlugin(bb: BbPluginApi): Promise<void> {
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

  function isPathWithin(candidate: string, base: string): boolean {
    if (!base) return false;
    return candidate === base || candidate.startsWith(base.endsWith("/") ? base : `${base}/`);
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
      } else if (projectSources && projectSources.length > 0) {
        const matchingHosts = new Set(
          projectSources.filter((s) => s.path && isPathWithin(cwdPath, s.path)).map((s) => s.hostId),
        );
        if (matchingHosts.size === 1) {
          cwdHostId = [...matchingHosts][0];
        }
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
      },
    }),
  );
}
