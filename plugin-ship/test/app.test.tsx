// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginPendingInteractionView } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PublishConfirmPayload } from "../src/publish/publisher.js";

function makePayload(overrides: Partial<PublishConfirmPayload> = {}): PublishConfirmPayload {
  return {
    repoSlug: "octocat/hello-world",
    isPrivate: true,
    remote: "origin",
    targetBranch: "ship/feat-ui",
    createBranch: true,
    baseBranch: "main",
    filesToStage: ["src/a.ts"],
    expectedCommitPaths: ["src/a.ts"],
    aheadCount: 1,
    existingPrNumber: null,
    existingPrUrl: null,
    commitMessage: "feat: add confirmation UI",
    prTitle: "Add publish confirmation UI",
    prBody: "## Summary\n\n- Render publish confirm card",
    draft: false,
    warnings: [],
    dwellMs: 3500,
    ...overrides,
  };
}

function makeInteraction(
  payload: unknown = makePayload(),
  overrides: Partial<PluginPendingInteractionView> = {},
): PluginPendingInteractionView {
  return {
    id: "int_1",
    threadId: "thr_1",
    title: "Confirm Ship & Publish PR",
    payload: payload as PluginPendingInteractionView["payload"],
    createdAt: 1_700_000_000_000,
    expiresAt: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ship app confirmation UI", () => {
  it("registers the ship-publish-confirm pendingInteraction renderer", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.pendingInteractions).toHaveLength(1);
    expect(app.pendingInteractions[0]!.id).toBe("ship-publish-confirm");
  });

  it("enforces monotonic dwell timer, prevents early/double submit, and submits edited values", async () => {
    vi.useFakeTimers();
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;

    let resolveSubmit!: () => void;
    const submit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const cancel = vi.fn(async () => undefined);

    const slot = renderSlot(registration, {
      interaction: makeInteraction(),
      submit,
      cancel,
    });

    const approveBtn = slot.getByRole("button", { name: /Wait 3\.5s/i }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);

    const form = approveBtn.closest("form")!;
    fireEvent.submit(form);
    expect(submit).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(3400);
    });
    expect(approveBtn.disabled).toBe(true);
    expect(approveBtn.textContent).toMatch(/Wait 0\.1s/i);
    fireEvent.submit(form);
    expect(submit).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(approveBtn.disabled).toBe(false);
    expect(approveBtn.textContent).toBe("Approve & Publish");

    fireEvent.change(slot.getByLabelText("Commit message"), { target: { value: "feat: final commit msg" } });
    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "Edited PR title" } });
    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: "## Summary\n\n- Updated body" } });
    fireEvent.click(slot.getByLabelText("Open as draft PR"));

    fireEvent.click(approveBtn);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      approved: true,
      commitMessage: "feat: final commit msg",
      prTitle: "Edited PR title",
      prBody: "## Summary\n\n- Updated body",
      draft: true,
    });
    expect((slot.getByRole("button", { name: "Publishing…" }) as HTMLButtonElement).disabled).toBe(true);
    expect((slot.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);

    // Double-submit while inflight is ignored.
    fireEvent.submit(form);
    expect(submit).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit();
    });
  });

  it("omits commit message when expectedCommitPaths is empty and labels base-relative ahead commits", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const submit = vi.fn<(val: unknown) => Promise<void>>(async () => undefined);
    const cancel = vi.fn(async () => undefined);

    const slot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          filesToStage: [],
          expectedCommitPaths: [],
          commitMessage: "",
          aheadCount: 2,
          baseBranch: "main",
          dwellMs: 0,
        }),
      ),
      submit,
      cancel,
    });

    expect(slot.queryByLabelText("Commit message")).toBeNull();
    expect(slot.getByText(/No new commit planned — 2 commits ahead of main/i)).toBeTruthy();
    expect(slot.container.textContent ?? "").toContain("Commits ahead of main: 2");
    expect(slot.container.textContent ?? "").not.toContain("Clean working tree");

    await act(async () => {
      fireEvent.click(slot.getByRole("button", { name: "Approve & Publish" }));
    });
    expect(submit).toHaveBeenCalledWith({
      approved: true,
      prTitle: "Add publish confirmation UI",
      prBody: "## Summary\n\n- Render publish confirm card",
      draft: false,
    });
    const firstArg = submit.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(firstArg && "commitMessage" in firstArg).toBe(false);

    cleanup();

    const dirtyNoDeltaSlot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          filesToStage: ["dirty.ts"],
          expectedCommitPaths: [],
          commitMessage: "",
          aheadCount: 1,
          baseBranch: "release/1.0",
          dwellMs: 0,
        }),
      ),
      submit,
      cancel,
    });

    expect(dirtyNoDeltaSlot.getByText(/No new commit planned — 1 commit ahead of release\/1\.0/i)).toBeTruthy();
    expect(dirtyNoDeltaSlot.container.textContent ?? "").toContain("Commits ahead of release/1.0: 1");
    expect(dirtyNoDeltaSlot.container.textContent ?? "").toContain("Also staging (1): dirty.ts");
    expect(dirtyNoDeltaSlot.container.textContent ?? "").not.toContain("Clean working tree");
  });

  it("renders public badge, warnings, existing PR link without metadata overrides, and escapes control/BiDi chars safely", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const openUrl = vi.fn(() => true);
    const submit = vi.fn<(val: unknown) => Promise<void>>(async () => undefined);

    const slot = renderSlot(
      registration,
      {
        interaction: makeInteraction(
          makePayload({
            isPrivate: false,
            createBranch: false,
            filesToStage: ["dir/evil\nline\x1b[31m\u202E.ts"],
            expectedCommitPaths: ["dir/evil\nline\x1b[31m\u202E.ts"],
            existingPrNumber: 55,
            existingPrUrl: "https://github.com/octocat/hello-world/pull/55",
            draft: true,
            warnings: [{ code: "create_branch\nwarn", message: "Line1\nLine2\u202E" }],
            dwellMs: 0,
          }),
        ),
        submit,
        cancel: async () => undefined,
      },
      { openUrl },
    );

    expect(slot.getByText("Public repo")).toBeTruthy();
    expect(slot.queryByLabelText("PR title")).toBeNull();
    expect(slot.queryByLabelText("PR description")).toBeNull();
    expect(slot.queryByLabelText(/draft PR/i)).toBeNull();
    expect(slot.getByText(/Updating existing PR #55/i)).toBeTruthy();

    const textContent = slot.container.textContent ?? "";
    expect(textContent).toContain("dir/evil\\nline\\x1b[31m\\u202e.ts");
    expect(textContent).toContain("[create_branch\\nwarn]");
    expect(textContent).toContain("Line1\\nLine2\\u202e");
    expect(textContent).not.toContain("\x1b");
    expect(textContent).not.toContain("\u202e");

    const prLink = slot.getByRole("link", { name: "PR #55" });
    fireEvent.click(prLink);
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "openUrl",
      url: "https://github.com/octocat/hello-world/pull/55",
    });

    await act(async () => {
      fireEvent.click(slot.getByRole("button", { name: "Approve & Publish" }));
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      approved: true,
      commitMessage: "feat: add confirmation UI",
    });
    const arg = submit.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(arg && "prTitle" in arg).toBe(false);
    expect(arg && "prBody" in arg).toBe(false);
    expect(arg && "draft" in arg).toBe(false);
  });

  it("omits commit, title, description, and draft overrides when updating an existing PR with no commit delta", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const submit = vi.fn<(val: unknown) => Promise<void>>(async () => undefined);

    const slot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          createBranch: false,
          filesToStage: [],
          expectedCommitPaths: [],
          commitMessage: "",
          aheadCount: 1,
          existingPrNumber: 55,
          existingPrUrl: "https://github.com/octocat/hello-world/pull/55",
          draft: true,
          dwellMs: 0,
        }),
      ),
      submit,
      cancel: async () => undefined,
    });

    expect(slot.queryByLabelText("Commit message")).toBeNull();
    expect(slot.queryByLabelText("PR title")).toBeNull();
    expect(slot.queryByLabelText("PR description")).toBeNull();
    expect(slot.queryByLabelText(/draft PR/i)).toBeNull();

    await act(async () => {
      fireEvent.click(slot.getByRole("button", { name: "Approve & Publish" }));
    });
    expect(submit).toHaveBeenCalledTimes(1);
    const arg = submit.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(arg).toEqual({ approved: true });
    expect(Object.keys(arg ?? {})).toEqual(["approved"]);
  });

  it("blocks invalid edits and credential-like secrets client-side without calling submit", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const submit = vi.fn(async () => undefined);

    const slot = renderSlot(registration, {
      interaction: makeInteraction(makePayload({ dwellMs: 0 })),
      submit,
      cancel: async () => undefined,
    });

    const approveBtn = () => slot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement;
    const fakeGhToken = "ghp_" + "a".repeat(36);
    const fakeEnvSecret = "API_TOKEN=" + "supersecretvalue123456";

    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "   " } });
    expect(approveBtn().disabled).toBe(true);
    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "x".repeat(501) } });
    expect(approveBtn().disabled).toBe(true);
    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: `Leak ${fakeGhToken}` } });
    expect(approveBtn().disabled).toBe(true);
    expect(slot.getByRole("alert").textContent).toMatch(/Potential secret detected in PR title/i);
    fireEvent.submit(approveBtn().closest("form")!);
    expect(submit).not.toHaveBeenCalled();

    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "API_TOKEN=" } });
    expect(approveBtn().disabled).toBe(true);
    expect((slot.getByLabelText("PR title") as HTMLInputElement).getAttribute("aria-invalid")).toBe("true");
    expect((slot.getByLabelText("PR description") as HTMLTextAreaElement).getAttribute("aria-invalid")).toBe("false");
    expect(slot.getByRole("alert").textContent).toMatch(/Potential secret detected in PR title/i);
    fireEvent.submit(approveBtn().closest("form")!);
    expect(submit).not.toHaveBeenCalled();

    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "Valid PR title" } });
    expect(approveBtn().disabled).toBe(false);

    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: "b".repeat(8001) } });
    expect(approveBtn().disabled).toBe(true);
    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: fakeEnvSecret } });
    expect(approveBtn().disabled).toBe(true);
    expect(slot.getByRole("alert").textContent).toMatch(/Potential secret detected in PR description/i);
    fireEvent.submit(approveBtn().closest("form")!);
    expect(submit).not.toHaveBeenCalled();

    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: "## Summary\n\n- Ok" } });
    expect(approveBtn().disabled).toBe(false);

    for (const badCommit of ["fixes #12", "ping @alice", "trailing\\", `feat: leak ${fakeGhToken}`]) {
      fireEvent.change(slot.getByLabelText("Commit message"), { target: { value: badCommit } });
      expect(approveBtn().disabled).toBe(true);
      fireEvent.submit(approveBtn().closest("form")!);
      expect(submit).not.toHaveBeenCalled();
    }
    expect(slot.getByRole("alert").textContent).toMatch(/Invalid commit message: potential secret detected/i);

    fireEvent.change(slot.getByLabelText("Commit message"), { target: { value: "feat: clean message" } });
    expect(approveBtn().disabled).toBe(false);
  });

  it("allows cancel during dwell countdown and recovers with error alert on submit/cancel failure", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const cancel = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Host offline"))
      .mockResolvedValueOnce(undefined);
    const submit = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("Submit rejected"));

    const slot = renderSlot(registration, {
      interaction: makeInteraction(makePayload({ dwellMs: 0 })),
      submit,
      cancel,
    });

    await act(async () => {
      fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    });
    expect(slot.getByRole("alert").textContent).toContain("Host offline");
    expect((slot.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false);
    expect((slot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      fireEvent.click(slot.getByRole("button", { name: "Approve & Publish" }));
    });
    expect(slot.getByRole("alert").textContent).toContain("Submit rejected");
    expect((slot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("fails closed on malformed payload, invalid dot-segment repo slugs, or unsafe existingPrUrl without an Approve button", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const cancel = vi.fn(async () => undefined);

    for (const badRepoSlug of ["not-a-repo", "octocat/..", "octocat/.", "octocat/-bad", "-octocat/repo"]) {
      const badPayloadSlot = renderSlot(registration, {
        interaction: makeInteraction(makePayload({ repoSlug: badRepoSlug, dwellMs: 0 })),
        submit: async () => undefined,
        cancel,
      });
      expect(badPayloadSlot.getByRole("alert").textContent).toContain("missing a valid repository slug");
      expect(badPayloadSlot.queryByRole("button", { name: /Approve|Wait/i })).toBeNull();
      cleanup();
    }

    const cancelableBadSlot = renderSlot(registration, {
      interaction: makeInteraction({ repoSlug: "octocat/.." }),
      submit: async () => undefined,
      cancel,
    });
    await act(async () => {
      fireEvent.click(cancelableBadSlot.getByRole("button", { name: "Cancel" }));
    });
    expect(cancel).toHaveBeenCalledTimes(1);

    cleanup();

    const unsafeUrlSlot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          createBranch: false,
          existingPrNumber: 55,
          existingPrUrl: "javascript:alert(1)",
        }),
      ),
      submit: async () => undefined,
      cancel,
    });
    expect(unsafeUrlSlot.getByRole("alert").textContent).toContain("invalid or mismatched existing PR URL");
    expect(unsafeUrlSlot.queryByRole("button", { name: /Approve|Wait/i })).toBeNull();

    cleanup();

    const conflictingBranchAndPrSlot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          createBranch: true,
          existingPrNumber: 55,
          existingPrUrl: "https://github.com/octocat/hello-world/pull/55",
          dwellMs: 0,
        }),
      ),
      submit: async () => undefined,
      cancel,
    });
    expect(conflictingBranchAndPrSlot.getByRole("alert").textContent).toContain(
      "cannot both create a new branch and update an existing PR",
    );
    expect(conflictingBranchAndPrSlot.queryByRole("button", { name: /Approve|Wait/i })).toBeNull();
  });

  it("renders and scans secrets/JWTs cleanly when Node Buffer is absent", async () => {
    vi.stubGlobal("Buffer", undefined);
    expect(typeof globalThis.Buffer).toBe("undefined");

    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const submit = vi.fn(async () => undefined);

    const slot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          prBody: "See status.example.com",
          dwellMs: 0,
        }),
      ),
      submit,
      cancel: async () => undefined,
    });

    const approveBtn = () => slot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement;
    expect(slot.queryByRole("alert")).toBeNull();
    expect(approveBtn().disabled).toBe(false);

    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJlMTIz"].join(".");
    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: `Leak ${fakeJwt}` } });
    expect(approveBtn().disabled).toBe(true);
    expect(slot.getByRole("alert").textContent).toMatch(/Potential secret detected in PR description \(JSON Web Token\)/i);
    fireEvent.submit(approveBtn().closest("form")!);
    expect(submit).not.toHaveBeenCalled();

    // Preserves canonical base64url, strict UTF-8, and BOM rejection without false positives.
    for (const safeDotToken of [
      "e30.e30.abcdefghij",
      ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiKAIn0", "c2lnbmF0dXJlMTIz"].join("."),
      "77u_e30.e30.c2lnbmF0dXJlMTIz",
    ]) {
      fireEvent.change(slot.getByLabelText("PR description"), { target: { value: `Text ${safeDotToken}` } });
      expect(approveBtn().disabled).toBe(false);
    }
  });

  it("accepts valid dwell durations longer than one hour", async () => {
    vi.useFakeTimers();
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;

    const slot = renderSlot(registration, {
      interaction: makeInteraction(makePayload({ dwellMs: 7_200_000 })),
      submit: async () => undefined,
      cancel: async () => undefined,
    });

    expect(slot.queryByRole("alert")).toBeNull();
    const waitBtn = slot.getByRole("button", { name: /Wait 7200\.0s/i }) as HTMLButtonElement;
    expect(waitBtn.disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(waitBtn.textContent).toMatch(/Wait 7199\.0s/i);
  });

  it("resets edits, restarts dwell timer, and isolates pending action locks when rerendered with a new interaction id", async () => {
    vi.useFakeTimers();
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const submit = vi.fn(async () => undefined);
    const cancel = vi.fn(async () => undefined);
    const Component = registration.component;

    const slot = renderSlot(registration, {
      interaction: makeInteraction(makePayload({ prTitle: "First PR", dwellMs: 1000 }), { id: "int_a" }),
      submit,
      cancel,
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect((slot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "Edited first title" } });

    slot.lifecycle.rerender(
      <Component
        interaction={makeInteraction(makePayload({ prTitle: "Second PR", dwellMs: 2000 }), { id: "int_b" })}
        submit={submit}
        cancel={cancel}
      />,
    );

    expect((slot.getByLabelText("PR title") as HTMLInputElement).value).toBe("Second PR");
    const btnAfterRerender = slot.getByRole("button", { name: /Wait 2\.0s/i }) as HTMLButtonElement;
    expect(btnAfterRerender.disabled).toBe(true);

    cleanup();

    // Settling a previous interaction's in-flight cancel/reject must not unlock or inject errors into the new interaction.
    let resolveCancelA!: () => void;
    let rejectCancelA!: (err: Error) => void;
    let resolveCancelB!: () => void;
    const cancelA = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancelA = resolve;
        }),
    );
    const cancelAReject = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCancelA = reject;
        }),
    );
    const submitB = vi.fn(async () => undefined);
    const cancelB = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancelB = resolve;
        }),
    );

    const lockSlot = renderSlot(registration, {
      interaction: makeInteraction(makePayload({ prTitle: "Request A", dwellMs: 0 }), { id: "lock_a" }),
      submit: vi.fn(async () => undefined),
      cancel: cancelA,
    });

    fireEvent.click(lockSlot.getByRole("button", { name: "Cancel" }));
    expect((lockSlot.getByRole("button", { name: "Cancelling…" }) as HTMLButtonElement).disabled).toBe(true);

    lockSlot.lifecycle.rerender(
      <Component
        interaction={makeInteraction(makePayload({ prTitle: "Request B", dwellMs: 0 }), { id: "lock_b" })}
        submit={submitB}
        cancel={cancelB}
      />,
    );

    expect((lockSlot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(lockSlot.getByRole("button", { name: "Cancel" }));
    expect((lockSlot.getByRole("button", { name: "Cancelling…" }) as HTMLButtonElement).disabled).toBe(true);
    expect((lockSlot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      resolveCancelA();
    });

    expect((lockSlot.getByRole("button", { name: "Cancelling…" }) as HTMLButtonElement).disabled).toBe(true);
    const approveBtnB = lockSlot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement;
    expect(approveBtnB.disabled).toBe(true);
    fireEvent.submit(approveBtnB.closest("form")!);
    expect(submitB).not.toHaveBeenCalled();

    await act(async () => {
      resolveCancelB();
    });
    expect((lockSlot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement).disabled).toBe(false);

    // Also verify late rejection from an unmounted interaction does not show an alert on the active interaction.
    lockSlot.lifecycle.rerender(
      <Component
        interaction={makeInteraction(makePayload({ prTitle: "Request C1", dwellMs: 0 }), { id: "lock_c1" })}
        submit={vi.fn(async () => undefined)}
        cancel={cancelAReject}
      />,
    );
    fireEvent.click(lockSlot.getByRole("button", { name: "Cancel" }));
    lockSlot.lifecycle.rerender(
      <Component
        interaction={makeInteraction(makePayload({ prTitle: "Request C2", dwellMs: 0 }), { id: "lock_c2" })}
        submit={vi.fn(async () => undefined)}
        cancel={vi.fn(async () => undefined)}
      />,
    );
    await act(async () => {
      rejectCancelA(new Error("Stale failure from lock_c1"));
    });
    expect(lockSlot.queryByRole("alert")).toBeNull();
  });
});
