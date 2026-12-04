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

  it("omits commit message when expectedCommitPaths is empty (ahead-commits-only push)", async () => {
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
          dwellMs: 0,
        }),
      ),
      submit,
      cancel,
    });

    expect(slot.queryByLabelText("Commit message")).toBeNull();
    expect(slot.getByText(/Clean working tree — pushing 2 ahead commit\(s\)/i)).toBeTruthy();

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
  });

  it("renders public badge, warnings, existing PR link, and escapes control/BiDi chars safely", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const openUrl = vi.fn(() => true);

    const slot = renderSlot(
      registration,
      {
        interaction: makeInteraction(
          makePayload({
            isPrivate: false,
            filesToStage: ["dir/evil\nline\x1b[31m\u202E.ts"],
            expectedCommitPaths: ["dir/evil\nline\x1b[31m\u202E.ts"],
            existingPrNumber: 55,
            existingPrUrl: "https://github.com/octocat/hello-world/pull/55",
            draft: true,
            warnings: [{ code: "create_branch\nwarn", message: "Line1\nLine2\u202E" }],
            dwellMs: 0,
          }),
        ),
        submit: async () => undefined,
        cancel: async () => undefined,
      },
      { openUrl },
    );

    expect(slot.getByText("Public repo")).toBeTruthy();
    expect(slot.getByLabelText("Keep as draft PR")).toBeTruthy();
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
  });

  it("blocks invalid edits client-side without calling submit", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const submit = vi.fn(async () => undefined);

    const slot = renderSlot(registration, {
      interaction: makeInteraction(makePayload({ dwellMs: 0 })),
      submit,
      cancel: async () => undefined,
    });

    const approveBtn = () => slot.getByRole("button", { name: "Approve & Publish" }) as HTMLButtonElement;

    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "   " } });
    expect(approveBtn().disabled).toBe(true);
    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "x".repeat(501) } });
    expect(approveBtn().disabled).toBe(true);
    fireEvent.change(slot.getByLabelText("PR title"), { target: { value: "Valid PR title" } });
    expect(approveBtn().disabled).toBe(false);

    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: "b".repeat(8001) } });
    expect(approveBtn().disabled).toBe(true);
    fireEvent.change(slot.getByLabelText("PR description"), { target: { value: "## Summary\n\n- Ok" } });
    expect(approveBtn().disabled).toBe(false);

    for (const badCommit of ["fixes #12", "ping @alice", "trailing\\"]) {
      fireEvent.change(slot.getByLabelText("Commit message"), { target: { value: badCommit } });
      expect(approveBtn().disabled).toBe(true);
      fireEvent.submit(approveBtn().closest("form")!);
      expect(submit).not.toHaveBeenCalled();
    }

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

  it("fails closed on malformed payload or unsafe existingPrUrl without an Approve button", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const registration = app.pendingInteractions[0]!;
    const cancel = vi.fn(async () => undefined);

    const badPayloadSlot = renderSlot(registration, {
      interaction: makeInteraction({ repoSlug: "not-a-repo" }),
      submit: async () => undefined,
      cancel,
    });
    expect(badPayloadSlot.getByRole("alert").textContent).toContain("missing a valid repository slug");
    expect(badPayloadSlot.queryByRole("button", { name: /Approve|Wait/i })).toBeNull();
    await act(async () => {
      fireEvent.click(badPayloadSlot.getByRole("button", { name: "Cancel" }));
    });
    expect(cancel).toHaveBeenCalledTimes(1);

    cleanup();

    const unsafeUrlSlot = renderSlot(registration, {
      interaction: makeInteraction(
        makePayload({
          existingPrNumber: 55,
          existingPrUrl: "javascript:alert(1)",
        }),
      ),
      submit: async () => undefined,
      cancel,
    });
    expect(unsafeUrlSlot.getByRole("alert").textContent).toContain("invalid or mismatched existing PR URL");
    expect(unsafeUrlSlot.queryByRole("button", { name: /Approve|Wait/i })).toBeNull();
  });

  it("resets edits and restarts dwell timer when rerendered with a new interaction id", async () => {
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
  });
});
