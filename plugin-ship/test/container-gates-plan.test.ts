import { describe, expect, it } from "vitest";
import { classifyContainerGateRepo, detectContainerGatePlan } from "../src/gates/container-gates-plan.js";

describe("Container Merge-Guard repo classifier & plan detector (PR 6B-2a)", () => {
  it("classifies repository archetypes safely across slugs, suffixes, separators, lookalikes, and non-strings", () => {
    expect(classifyContainerGateRepo("PeakBot/pmzbot")).toBe("pmzbot");
    expect(classifyContainerGateRepo("PeakBot/pmzbot.git/")).toBe("pmzbot");
    expect(classifyContainerGateRepo("org\\pmzbot-staging\\")).toBe("pmzbot");
    expect(classifyContainerGateRepo("PeakBot/AiTradingBot.git")).toBe("AiTradingBot");
    expect(classifyContainerGateRepo("org/aitradingbot-dev")).toBe("AiTradingBot");
    expect(classifyContainerGateRepo("PeakBot/rust-pmz-copytrading")).toBe("rust-pmz-copytrading");
    expect(classifyContainerGateRepo("PeakBot/rust-pmz-copytrading-v2.git")).toBe("rust-pmz-copytrading");

    // Lookalikes and empty/invalid inputs must not misclassify
    for (const nonMatching of [
      "PeakBot/pmzbot2",
      "PeakBot/aitradingbot2",
      "PeakBot/rust-pmz-copytradingfoo",
      ".git",
      "/",
      "   ",
      null,
      undefined,
      42 as unknown as string,
      {} as unknown as string,
    ]) {
      expect(classifyContainerGateRepo(nonMatching)).toBe("generic");
    }
  });

  it("enforces pmzbot dev-only sandbox bootstrap restriction and detects repo gate commands", () => {
    for (const allowedDevBase of ["dev", " DEV ", "refs/heads/dev"]) {
      const pmzDev = detectContainerGatePlan({
        repoSlug: "PeakBot/pmzbot",
        baseBranch: allowedDevBase,
        hasBootstrapCloudroom: true,
        hasMergeEligibilityScript: true,
        kiriFiles: ["scripts/ci/self-hosted-runner/Dockerfile"],
        inCloudSandbox: true,
      });
      expect(pmzDev.repoKind).toBe("pmzbot");
      expect(pmzDev.supportedForBase).toBe(true);
      expect(pmzDev.unsupportedReason).toBeNull();
      expect(pmzDev.recommendedGateCommand).toContain("PMZBOT_UNIT_TMP_ROOT=/tmp");
      expect(pmzDev.recommendedGateCommand).toContain("bootstrap-cloudroom.sh");
    }

    for (const explicitUnsupported of ["beta", "master", "refs/heads/master"]) {
      const blocked = detectContainerGatePlan({
        repoSlug: "PeakBot/pmzbot",
        baseBranch: explicitUnsupported,
        hasBootstrapCloudroom: true,
        hasMergeEligibilityScript: true,
        kiriFiles: [],
        inCloudSandbox: true,
      });
      expect(blocked.supportedForBase).toBe(false);
      expect(blocked.recommendedGateCommand).toBeNull();
      expect(blocked.unsupportedReason).toContain(explicitUnsupported);
    }

    // Unknown/missing base branch fails closed for pmzbot
    for (const missingBase of [null, undefined, "", "   ", "refs/heads/"]) {
      const blocked = detectContainerGatePlan({
        repoSlug: "PeakBot/pmzbot",
        baseBranch: missingBase,
        hasBootstrapCloudroom: true,
        hasMergeEligibilityScript: false,
        kiriFiles: [],
        inCloudSandbox: true,
      });
      expect(blocked.supportedForBase).toBe(false);
      expect(blocked.recommendedGateCommand).toBeNull();
      expect(blocked.unsupportedReason).toContain('explicit base branch of "dev"');
    }

    // Control characters in base branch name are sanitized in unsupportedReason
    const injectedBase = detectContainerGatePlan({
      repoSlug: "PeakBot/pmzbot",
      baseBranch: "master\n\tinjected\u2028",
      hasBootstrapCloudroom: true,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(injectedBase.supportedForBase).toBe(false);
    expect(injectedBase.unsupportedReason).not.toMatch(/[\r\n\t\u2028\u2029]/u);
    expect(injectedBase.unsupportedReason).toContain("master injected");

    const aiBot = detectContainerGatePlan({
      repoSlug: "PeakBot/AiTradingBot",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: false,
    });
    expect(aiBot.repoKind).toBe("AiTradingBot");
    expect(aiBot.supportedForBase).toBe(true);
    expect(aiBot.recommendedGateCommand).toContain("run-with-postgres.sh");

    const rustRepo = detectContainerGatePlan({
      repoSlug: "PeakBot/rust-pmz-copytrading",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: false,
    });
    expect(rustRepo.repoKind).toBe("rust-pmz-copytrading");
    expect(rustRepo.recommendedGateCommand).toContain("--gate full --smoke-release");

    // Generic slug falls back to repoDirName when classifying archetype
    const dirFallback = detectContainerGatePlan({
      repoSlug: "custom-mirror",
      repoDirName: "/workspace/rust-pmz-copytrading",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(dirFallback.repoKind).toBe("rust-pmz-copytrading");

    const genericRepo = detectContainerGatePlan({
      repoSlug: "danielcor/cloudroom-plugins",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(genericRepo.repoKind).toBe("generic");
    expect(genericRepo.recommendedGateCommand).toBe("bash scripts/ci/bootstrap-cloudroom.sh");
  });

  it("handles missing bootstrap scripts, blank/explicit script paths, kiri file normalization, and constraint isolation", () => {
    const noBootstrap = detectContainerGatePlan({
      repoSlug: "danielcor/cloudroom-plugins",
      hasBootstrapCloudroom: false,
      bootstrapScriptPath: "scripts/custom.sh",
      hasMergeEligibilityScript: true,
      mergeEligibilityScriptPath: "  scripts/custom-merge-elig.sh  ",
      kiriFiles: [" z.dockerfile ", "", "a.dockerfile", "  ", "z.dockerfile"],
      inCloudSandbox: false,
    });
    expect(noBootstrap.bootstrapScriptPath).toBeNull();
    expect(noBootstrap.recommendedGateCommand).toBeNull();
    expect(noBootstrap.mergeEligibilityScriptPath).toBe("scripts/custom-merge-elig.sh");
    expect(noBootstrap.hasKiriRunner).toBe(true);
    expect(noBootstrap.kiriFiles).toEqual(["a.dockerfile", "z.dockerfile"]);

    const blankScriptFallbacks = detectContainerGatePlan({
      repoSlug: "danielcor/cloudroom-plugins",
      hasBootstrapCloudroom: true,
      bootstrapScriptPath: "   ",
      hasMergeEligibilityScript: true,
      mergeEligibilityScriptPath: "",
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(blankScriptFallbacks.bootstrapScriptPath).toBe("scripts/ci/bootstrap-cloudroom.sh");
    expect(blankScriptFallbacks.mergeEligibilityScriptPath).toBe("scripts/ci/merge-eligibility.sh");
    expect(blankScriptFallbacks.hasKiriRunner).toBe(false);

    // Mutating returned containerConstraints does not mutate subsequent calls
    const originalCount = blankScriptFallbacks.containerConstraints.length;
    blankScriptFallbacks.containerConstraints.push("tampered");
    const nextPlan = detectContainerGatePlan({
      repoSlug: "danielcor/cloudroom-plugins",
      hasBootstrapCloudroom: false,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: false,
    });
    expect(nextPlan.containerConstraints).toHaveLength(originalCount);
    expect(nextPlan.containerConstraints).not.toContain("tampered");
  });
});
