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

const CTRL_RE = /[\x00-\x1F\x7F-\x9F\u2028\u2029]/u;
const CTRL_RUN_RE = /[\x00-\x1F\x7F-\x9F\u2028\u2029]+/gu;
const SIMPLE_UNQUOTED_PATH_RE = /^[A-Za-z0-9._/@+-]+$/u;

const CONTAINER_CONSTRAINTS: readonly string[] = [
  "/var/tmp is noexec (set PMZBOT_UNIT_TMP_ROOT=/tmp)",
  "/dev/shm is 256 MiB",
  "8 GiB RAM cgroup (run one full gate at a time)",
  "no Docker-in-Docker",
];

function sanitizeOptionalScriptPath(value: string | null | undefined, fallback: string): string | null {
  if (typeof value === "string") {
    if (CTRL_RE.test(value)) return null;
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return fallback;
}

function formatShellArg(value: string): string {
  if (SIMPLE_UNQUOTED_PATH_RE.test(value) && !value.startsWith("-")) {
    return value;
  }
  return `'${value.replace(/'/gu, "'\\''")}'`;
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

  const rawBaseBranch = typeof input.baseBranch === "string" ? input.baseBranch : null;
  const baseHasControlChars = rawBaseBranch !== null && CTRL_RE.test(rawBaseBranch);
  const baseBranch =
    rawBaseBranch === null || baseHasControlChars
      ? null
      : rawBaseBranch.replace(/^ +| +$/gu, "") || null;
  const normalizedBase =
    baseBranch === null
      ? null
      : baseBranch.startsWith("refs/heads/")
        ? baseBranch.slice("refs/heads/".length)
        : baseBranch;

  let supportedForBase = true;
  let unsupportedReason: string | null = null;

  if (repoKind === "pmzbot") {
    if (baseHasControlChars) {
      const safeBase = rawBaseBranch!.replace(CTRL_RUN_RE, " ").trim();
      supportedForBase = false;
      unsupportedReason = `pmzbot sandbox bootstrap rejected base branch containing control characters ("${safeBase}").`;
    } else if (normalizedBase === null || normalizedBase === "") {
      supportedForBase = false;
      unsupportedReason =
        'pmzbot sandbox bootstrap requires an explicit base branch of "dev" (beta/master and unknown bases are unsupported).';
    } else if (normalizedBase !== "dev") {
      supportedForBase = false;
      unsupportedReason = `pmzbot sandbox bootstrap is supported for base branch "dev" only (beta/master are unsupported; got "${baseBranch}").`;
    }
  }

  const bootstrapScriptPath = input.hasBootstrapCloudroom
    ? sanitizeOptionalScriptPath(input.bootstrapScriptPath, "scripts/ci/bootstrap-cloudroom.sh")
    : null;
  const mergeEligibilityScriptPath = input.hasMergeEligibilityScript
    ? sanitizeOptionalScriptPath(input.mergeEligibilityScriptPath, "scripts/ci/merge-eligibility.sh")
    : null;

  let recommendedGateCommand: string | null = null;
  if (input.hasBootstrapCloudroom && supportedForBase && bootstrapScriptPath !== null) {
    const bashBootstrap = bootstrapScriptPath.startsWith("-")
      ? `bash -- ${formatShellArg(bootstrapScriptPath)}`
      : `bash ${formatShellArg(bootstrapScriptPath)}`;
    switch (repoKind) {
      case "pmzbot":
        recommendedGateCommand =
          `PMZBOT_UNIT_TMP_ROOT=/tmp ${bashBootstrap} && source /etc/profile.d/pmzbot-ci.sh && bash scripts/ci/self-hosted-runner/guest/container-smoke.sh smoke && ./run-unit-tests.sh -c Release && ./run-integration-tests.sh -c Release`;
        break;
      case "AiTradingBot":
        recommendedGateCommand = `${bashBootstrap} && /opt/aitradingbot-ci/run-with-postgres.sh smoke`;
        break;
      case "rust-pmz-copytrading":
        recommendedGateCommand = `${bashBootstrap} --gate full --smoke-release`;
        break;
      default:
        recommendedGateCommand = bashBootstrap;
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
    bootstrapScriptPath,
    hasMergeEligibilityScript: input.hasMergeEligibilityScript,
    mergeEligibilityScriptPath,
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
