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

  it("enforces case-sensitive pmzbot dev-only restriction, rejects control chars, and asserts exact gate commands (S1, S3)", () => {
    for (const allowedDevBase of ["dev", " dev ", "refs/heads/dev"]) {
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
      expect(pmzDev.recommendedGateCommand).toBe(
        "PMZBOT_UNIT_TMP_ROOT=/tmp bash scripts/ci/bootstrap-cloudroom.sh && source /etc/profile.d/pmzbot-ci.sh && bash scripts/ci/self-hosted-runner/guest/container-smoke.sh smoke && ./run-unit-tests.sh -c Release && ./run-integration-tests.sh -c Release",
      );
    }

    for (const explicitUnsupported of [
      "beta",
      "master",
      "refs/heads/master",
      "DEV",
      "refs/heads/DEV",
      "REFS/HEADS/dev",
      "refs/heads/ dev",
      "dev\u00a0",
      "refs/heads/dev\u00a0",
      "\u00a0dev",
      "\ufeffdev",
    ]) {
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

    // Control characters anywhere in baseBranch fail closed before trimming
    for (const [ctrlInput, expectedSanitized] of [
      ["dev\n", "dev"],
      ["refs/heads/\tdev", "refs/heads/ dev"],
      ["master\n\tinjected\u2028", "master injected"],
    ] as const) {
      const injectedBase = detectContainerGatePlan({
        repoSlug: "PeakBot/pmzbot",
        baseBranch: ctrlInput,
        hasBootstrapCloudroom: true,
        hasMergeEligibilityScript: false,
        kiriFiles: [],
        inCloudSandbox: true,
      });
      expect(injectedBase.baseBranch).toBeNull();
      expect(injectedBase.supportedForBase).toBe(false);
      expect(injectedBase.recommendedGateCommand).toBeNull();
      expect(injectedBase.unsupportedReason).not.toMatch(/[\r\n\t\u2028\u2029]/u);
      expect(injectedBase.unsupportedReason).toContain("control characters");
      expect(injectedBase.unsupportedReason).toContain(expectedSanitized);
    }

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
    expect(aiBot.recommendedGateCommand).toBe(
      "bash scripts/ci/bootstrap-cloudroom.sh && /opt/aitradingbot-ci/run-with-postgres.sh smoke",
    );

    const rustRepo = detectContainerGatePlan({
      repoSlug: "PeakBot/rust-pmz-copytrading",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: false,
    });
    expect(rustRepo.repoKind).toBe("rust-pmz-copytrading");
    expect(rustRepo.recommendedGateCommand).toBe(
      "bash scripts/ci/bootstrap-cloudroom.sh --gate full --smoke-release",
    );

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
    expect(dirFallback.recommendedGateCommand).toBe(
      "bash scripts/ci/bootstrap-cloudroom.sh --gate full --smoke-release",
    );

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

  it("uses resolved bootstrapScriptPath safely (S2), handles missing/blank paths, and isolates kiri/constraint arrays", () => {
    const customPmz = detectContainerGatePlan({
      repoSlug: "PeakBot/pmzbot",
      baseBranch: "dev",
      hasBootstrapCloudroom: true,
      bootstrapScriptPath: "scripts/custom-bootstrap.sh",
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(customPmz.bootstrapScriptPath).toBe("scripts/custom-bootstrap.sh");
    expect(customPmz.recommendedGateCommand).toBe(
      "PMZBOT_UNIT_TMP_ROOT=/tmp bash scripts/custom-bootstrap.sh && source /etc/profile.d/pmzbot-ci.sh && bash scripts/ci/self-hosted-runner/guest/container-smoke.sh smoke && ./run-unit-tests.sh -c Release && ./run-integration-tests.sh -c Release",
    );

    const quotedBootstrap = detectContainerGatePlan({
      repoSlug: "PeakBot/rust-pmz-copytrading",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      bootstrapScriptPath: "scripts/my 'boot'$(id).sh",
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(quotedBootstrap.bootstrapScriptPath).toBe("scripts/my 'boot'$(id).sh");
    expect(quotedBootstrap.recommendedGateCommand).toBe(
      "bash 'scripts/my '\\''boot'\\''$(id).sh' --gate full --smoke-release",
    );

    const dashBootstrap = detectContainerGatePlan({
      repoSlug: "danielcor/cloudroom-plugins",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      bootstrapScriptPath: "-c",
      hasMergeEligibilityScript: false,
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(dashBootstrap.bootstrapScriptPath).toBe("-c");
    expect(dashBootstrap.recommendedGateCommand).toBe("bash -- '-c'");

    const ctrlBootstrap = detectContainerGatePlan({
      repoSlug: "danielcor/cloudroom-plugins",
      baseBranch: "main",
      hasBootstrapCloudroom: true,
      bootstrapScriptPath: "scripts/bad\npath.sh",
      hasMergeEligibilityScript: true,
      mergeEligibilityScriptPath: "scripts/bad\rpath.sh",
      kiriFiles: [],
      inCloudSandbox: true,
    });
    expect(ctrlBootstrap.bootstrapScriptPath).toBeNull();
    expect(ctrlBootstrap.mergeEligibilityScriptPath).toBeNull();
    expect(ctrlBootstrap.recommendedGateCommand).toBeNull();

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
