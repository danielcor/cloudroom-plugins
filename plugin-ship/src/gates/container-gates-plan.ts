/** Known repository archetypes for Cloudroom container merge-guard gate planning. */
export type ContainerGateRepoKind = "pmzbot" | "AiTradingBot" | "rust-pmz-copytrading" | "generic";

/** Inspection output describing repository container gate capabilities, restrictions, and commands. */
export interface ContainerGateInspection {
  repoKind: ContainerGateRepoKind;
  hasBootstrapCloudroom: boolean;
  bootstrapScriptPath: string | null;
  hasMergeEligibilityScript: boolean;
  mergeEligibilityScriptPath: string | null;
  hasKiriRunner: boolean;
  kiriFiles: string[];
  inCloudSandbox: boolean;
  baseBranch: string | null;
  supportedForBase: boolean;
  unsupportedReason: string | null;
  recommendedGateCommand: string | null;
  containerConstraints: string[];
}

const CTRL_RUN_RE = /[\x00-\x1F\x7F-\x9F\u2028\u2029]+/gu;

const CONTAINER_CONSTRAINTS: readonly string[] = [
  "/var/tmp is noexec (set PMZBOT_UNIT_TMP_ROOT=/tmp)",
  "/dev/shm is 256 MiB",
  "8 GiB RAM cgroup (run one full gate at a time)",
  "no Docker-in-Docker",
];

function sanitizeOptionalScriptPath(value: string | null | undefined, fallback: string): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return fallback;
}

function compareStringsCodeUnit(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Identify a repository's container merge-guard gate kind from its slug or directory basename.
 */
export function classifyContainerGateRepo(repoSlugOrName: string | null | undefined): ContainerGateRepoKind {
  if (typeof repoSlugOrName !== "string") return "generic";
  const segments = repoSlugOrName
    .trim()
    .replace(/\\/gu, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return "generic";

  const short = segments[segments.length - 1]!.toLowerCase().replace(/\.git$/u, "");
  if (short === "pmzbot" || short.startsWith("pmzbot-")) return "pmzbot";
  if (short === "aitradingbot" || short.startsWith("aitradingbot-")) return "AiTradingBot";
  if (short === "rust-pmz-copytrading" || short.startsWith("rust-pmz-copytrading-")) {
    return "rust-pmz-copytrading";
  }
  return "generic";
}

/**
 * Compute container merge-guard capabilities, base-branch restrictions, and exact gate commands.
 */
export function detectContainerGatePlan(input: {
  repoSlug?: string | null;
  repoDirName?: string | null;
  baseBranch?: string | null;
  hasBootstrapCloudroom: boolean;
  bootstrapScriptPath?: string | null;
  hasMergeEligibilityScript: boolean;
  mergeEligibilityScriptPath?: string | null;
  kiriFiles: readonly string[];
  inCloudSandbox: boolean;
}): ContainerGateInspection {
  const kindFromSlug = classifyContainerGateRepo(input.repoSlug);
  const repoKind =
    kindFromSlug !== "generic" ? kindFromSlug : classifyContainerGateRepo(input.repoDirName);

  const baseBranch = typeof input.baseBranch === "string" ? input.baseBranch.trim() || null : null;
  const normalizedBase = baseBranch
    ? baseBranch.replace(/^refs\/heads\//iu, "").trim().toLowerCase() || null
    : null;

  let supportedForBase = true;
  let unsupportedReason: string | null = null;

  if (repoKind === "pmzbot") {
    if (normalizedBase === null) {
      supportedForBase = false;
      unsupportedReason =
        'pmzbot sandbox bootstrap requires an explicit base branch of "dev" (beta/master and unknown bases are unsupported).';
    } else if (normalizedBase !== "dev") {
      const safeBase = baseBranch!.replace(CTRL_RUN_RE, " ").trim();
      supportedForBase = false;
      unsupportedReason = `pmzbot sandbox bootstrap is supported for base branch "dev" only (beta/master are unsupported; got "${safeBase}").`;
    }
  }

  let recommendedGateCommand: string | null = null;
  if (input.hasBootstrapCloudroom && supportedForBase) {
    switch (repoKind) {
      case "pmzbot":
        recommendedGateCommand =
          "PMZBOT_UNIT_TMP_ROOT=/tmp bash scripts/ci/bootstrap-cloudroom.sh && source /etc/profile.d/pmzbot-ci.sh && bash scripts/ci/self-hosted-runner/guest/container-smoke.sh smoke && ./run-unit-tests.sh -c Release && ./run-integration-tests.sh -c Release";
        break;
      case "AiTradingBot":
        recommendedGateCommand =
          "bash scripts/ci/bootstrap-cloudroom.sh && /opt/aitradingbot-ci/run-with-postgres.sh smoke";
        break;
      case "rust-pmz-copytrading":
        recommendedGateCommand = "bash scripts/ci/bootstrap-cloudroom.sh --gate full --smoke-release";
        break;
      default:
        recommendedGateCommand = "bash scripts/ci/bootstrap-cloudroom.sh";
        break;
    }
  }

  const kiriSet = new Set<string>();
  for (const file of input.kiriFiles) {
    if (typeof file !== "string") continue;
    const trimmed = file.trim();
    if (trimmed.length > 0) kiriSet.add(trimmed);
  }
  const kiriFiles = [...kiriSet].sort(compareStringsCodeUnit);

  return {
    repoKind,
    hasBootstrapCloudroom: input.hasBootstrapCloudroom,
    bootstrapScriptPath: input.hasBootstrapCloudroom
      ? sanitizeOptionalScriptPath(input.bootstrapScriptPath, "scripts/ci/bootstrap-cloudroom.sh")
      : null,
    hasMergeEligibilityScript: input.hasMergeEligibilityScript,
    mergeEligibilityScriptPath: input.hasMergeEligibilityScript
      ? sanitizeOptionalScriptPath(input.mergeEligibilityScriptPath, "scripts/ci/merge-eligibility.sh")
      : null,
    hasKiriRunner: kiriFiles.length > 0,
    kiriFiles,
    inCloudSandbox: input.inCloudSandbox,
    baseBranch,
    supportedForBase,
    unsupportedReason,
    recommendedGateCommand,
    containerConstraints: [...CONTAINER_CONSTRAINTS],
  };
}
