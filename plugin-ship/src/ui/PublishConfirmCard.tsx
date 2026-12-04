import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { UrlLink, type PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import {
  escapeDisplayControlChars,
  MAX_COMMIT_MSG_CHARS,
  MAX_PR_BODY_CHARS,
  MAX_PR_TITLE_CHARS,
  parsePublishConfirmPayload,
  validateConfirmEdits,
} from "./publish-confirm-model.js";

function formatUnknownError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return "Request failed. Check thread status and try again.";
}

export function PublishConfirmCard(props: PluginPendingInteractionProps) {
  return <PublishConfirmCardInner key={props.interaction.id} {...props} />;
}

function PublishConfirmCardInner({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const baseId = useId();
  const parsed = parsePublishConfirmPayload(interaction.payload);
  const initialPayload = parsed.ok ? parsed.payload : null;

  const [prTitle, setPrTitle] = useState(initialPayload?.prTitle ?? "");
  const [prBody, setPrBody] = useState(initialPayload?.prBody ?? "");
  const [commitMessage, setCommitMessage] = useState(initialPayload?.commitMessage ?? "");
  const [draft, setDraft] = useState(initialPayload?.draft ?? false);
  const [remainingMs, setRemainingMs] = useState(initialPayload?.dwellMs ?? 0);
  const [pendingAction, setPendingAction] = useState<"submit" | "cancel" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const actionInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasPayload = initialPayload !== null;
  const dwellMs = initialPayload?.dwellMs ?? 0;

  useEffect(() => {
    if (!hasPayload || dwellMs <= 0) {
      setRemainingMs(0);
      return undefined;
    }
    const mountedAt = performance.now();
    setRemainingMs(dwellMs);
    const timer = setInterval(() => {
      const elapsed = performance.now() - mountedAt;
      const next = Math.max(0, dwellMs - elapsed);
      setRemainingMs(next);
      if (next === 0) {
        clearInterval(timer);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [hasPayload, dwellMs]);

  const handleCancel = async (): Promise<void> => {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setPendingAction("cancel");
    setActionError(null);
    try {
      await cancel();
    } catch (err) {
      if (mountedRef.current) {
        setActionError(formatUnknownError(err));
      }
    } finally {
      if (mountedRef.current) {
        actionInFlightRef.current = false;
        setPendingAction(null);
      }
    }
  };

  const displayTitle = escapeDisplayControlChars(interaction.title || "Confirm Ship & Publish PR");

  if (!parsed.ok) {
    return (
      <section className="ship-confirm-card" aria-label={displayTitle}>
        <header className="ship-confirm-header">
          <h3 className="ship-confirm-heading">{displayTitle}</h3>
          <span className="ship-confirm-badge ship-confirm-badge-danger">Invalid payload</span>
        </header>
        <div className="ship-confirm-alert" role="alert">
          {escapeDisplayControlChars(parsed.error)} Publishing is blocked until a valid request is received.
        </div>
        {actionError && (
          <div className="ship-confirm-alert" role="alert">
            {escapeDisplayControlChars(actionError)}
          </div>
        )}
        <div className="ship-confirm-actions">
          <button
            type="button"
            className="ship-confirm-btn"
            disabled={pendingAction !== null}
            onClick={() => void handleCancel()}
          >
            {pendingAction === "cancel" ? "Cancelling…" : "Cancel"}
          </button>
        </div>
      </section>
    );
  }

  const payload = parsed.payload;
  const requiresCommit = payload.expectedCommitPaths.length > 0;
  const isExistingPr = payload.existingPrNumber !== null && payload.existingPrUrl !== null;
  const validation = validateConfirmEdits({
    prTitle,
    prBody,
    commitMessage,
    draft,
    requiresCommit,
    isExistingPr,
  });
  const fieldErrors = validation.ok ? {} : validation.errors;

  const commitPathSet = new Set(payload.expectedCommitPaths);
  const extraStagePaths = payload.filesToStage.filter((p) => !commitPathSet.has(p));

  const remainingSeconds = Math.max(0.1, Math.ceil(remainingMs / 100) / 10).toFixed(1);
  const approveDisabled = remainingMs > 0 || !validation.ok || pendingAction !== null;

  const commitFieldId = `${baseId}-commit-msg`;
  const commitErrId = `${baseId}-commit-err`;
  const titleFieldId = `${baseId}-pr-title`;
  const titleErrId = `${baseId}-title-err`;
  const bodyFieldId = `${baseId}-pr-body`;
  const bodyErrId = `${baseId}-body-err`;
  const draftFieldId = `${baseId}-pr-draft`;

  const handleSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (remainingMs > 0 || actionInFlightRef.current || !validation.ok) return;
    actionInFlightRef.current = true;
    setPendingAction("submit");
    setActionError(null);
    try {
      await submit(validation.submission as unknown as Parameters<typeof submit>[0]);
    } catch (err) {
      if (mountedRef.current) {
        setActionError(formatUnknownError(err));
      }
    } finally {
      if (mountedRef.current) {
        actionInFlightRef.current = false;
        setPendingAction(null);
      }
    }
  };

  return (
    <section className="ship-confirm-card" aria-label={displayTitle}>
      <header className="ship-confirm-header">
        <h3 className="ship-confirm-heading">{displayTitle}</h3>
        <span
          className={
            payload.isPrivate ? "ship-confirm-badge ship-confirm-badge-private" : "ship-confirm-badge ship-confirm-badge-public"
          }
        >
          {payload.isPrivate ? "Private repo" : "Public repo"}
        </span>
      </header>

      <dl className="ship-confirm-meta">
        <div>
          <dt>Repository</dt>
          <dd>{escapeDisplayControlChars(payload.repoSlug)}</dd>
        </div>
        <div>
          <dt>Target</dt>
          <dd>
            {escapeDisplayControlChars(payload.remote)} · {escapeDisplayControlChars(payload.targetBranch)}
            {payload.createBranch ? " (new)" : ""} -&gt; {escapeDisplayControlChars(payload.baseBranch)}
          </dd>
        </div>
        <div>
          <dt>Pull request</dt>
          <dd>
            {isExistingPr && payload.existingPrUrl !== null ? (
              <UrlLink href={payload.existingPrUrl}>PR #{payload.existingPrNumber}</UrlLink>
            ) : (
              "New pull request"
            )}
          </dd>
        </div>
        <div>
          <dt>Changes</dt>
          <dd>
            Commit delta: {payload.expectedCommitPaths.length} | Files to stage: {payload.filesToStage.length} | Commits ahead of{" "}
            {escapeDisplayControlChars(payload.baseBranch)}: {payload.aheadCount}
          </dd>
        </div>
      </dl>

      {payload.warnings.length > 0 && (
        <div className="ship-confirm-warnings" role="status" aria-label="Preflight warnings">
          <ul>
            {payload.warnings.map((warning, idx) => (
              <li key={`${warning.code}-${idx}`}>
                <strong>[{escapeDisplayControlChars(warning.code)}]</strong>{" "}
                {escapeDisplayControlChars(warning.message)}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="ship-confirm-files-block">
        <div className="ship-confirm-section-label">
          {payload.expectedCommitPaths.length > 0
            ? `Files in commit (${payload.expectedCommitPaths.length})`
            : `No new commit planned — ${payload.aheadCount} ${payload.aheadCount === 1 ? "commit" : "commits"} ahead of ${escapeDisplayControlChars(payload.baseBranch)}`}
        </div>
        {payload.expectedCommitPaths.length > 0 && (
          <ul className="ship-confirm-files">
            {payload.expectedCommitPaths.map((filePath) => (
              <li key={filePath}>
                <code>{escapeDisplayControlChars(filePath)}</code>
              </li>
            ))}
          </ul>
        )}
        {extraStagePaths.length > 0 && (
          <div className="ship-confirm-extra-stage">
            Also staging ({extraStagePaths.length}):{" "}
            {extraStagePaths.map((p) => escapeDisplayControlChars(p)).join(", ")}
          </div>
        )}
      </div>

      <form className="ship-confirm-form" onSubmit={(e) => void handleSubmit(e)}>
        {requiresCommit && (
          <div className="ship-confirm-field">
            <div className="ship-confirm-field-head">
              <label htmlFor={commitFieldId}>Commit message</label>
              <span className="ship-confirm-count">
                {commitMessage.trim().length}/{MAX_COMMIT_MSG_CHARS}
              </span>
            </div>
            <textarea
              id={commitFieldId}
              rows={3}
              value={commitMessage}
              disabled={pendingAction !== null}
              aria-invalid={fieldErrors.commitMessage !== undefined}
              aria-describedby={fieldErrors.commitMessage ? commitErrId : undefined}
              onChange={(e) => setCommitMessage(e.target.value)}
            />
            {fieldErrors.commitMessage && (
              <div id={commitErrId} className="ship-confirm-field-error" role="alert">
                {fieldErrors.commitMessage}
              </div>
            )}
          </div>
        )}

        {isExistingPr ? (
          <p className="ship-confirm-existing-note">
            Updating existing PR #{payload.existingPrNumber} — only commits will be pushed; PR title, description, and draft state will not be modified.
          </p>
        ) : (
          <>
            <div className="ship-confirm-field">
              <div className="ship-confirm-field-head">
                <label htmlFor={titleFieldId}>PR title</label>
                <span className="ship-confirm-count">
                  {prTitle.trim().length}/{MAX_PR_TITLE_CHARS}
                </span>
              </div>
              <input
                id={titleFieldId}
                type="text"
                value={prTitle}
                disabled={pendingAction !== null}
                aria-invalid={fieldErrors.prTitle !== undefined}
                aria-describedby={fieldErrors.prTitle ? titleErrId : undefined}
                onChange={(e) => setPrTitle(e.target.value)}
              />
              {fieldErrors.prTitle && (
                <div id={titleErrId} className="ship-confirm-field-error" role="alert">
                  {fieldErrors.prTitle}
                </div>
              )}
            </div>

            <div className="ship-confirm-field">
              <div className="ship-confirm-field-head">
                <label htmlFor={bodyFieldId}>PR description</label>
                <span className="ship-confirm-count">
                  {prBody.trim().length}/{MAX_PR_BODY_CHARS}
                </span>
              </div>
              <textarea
                id={bodyFieldId}
                rows={5}
                value={prBody}
                disabled={pendingAction !== null}
                aria-invalid={fieldErrors.prBody !== undefined}
                aria-describedby={fieldErrors.prBody ? bodyErrId : undefined}
                onChange={(e) => setPrBody(e.target.value)}
              />
              {fieldErrors.prBody && (
                <div id={bodyErrId} className="ship-confirm-field-error" role="alert">
                  {fieldErrors.prBody}
                </div>
              )}
            </div>

            <label className="ship-confirm-checkbox" htmlFor={draftFieldId}>
              <input
                id={draftFieldId}
                type="checkbox"
                checked={draft}
                disabled={pendingAction !== null}
                onChange={(e) => setDraft(e.target.checked)}
              />
              <span>Open as draft PR</span>
            </label>
          </>
        )}

        {actionError && (
          <div className="ship-confirm-alert" role="alert">
            {escapeDisplayControlChars(actionError)}
          </div>
        )}

        <div className="ship-confirm-actions">
          <button
            type="button"
            className="ship-confirm-btn"
            disabled={pendingAction !== null}
            onClick={() => void handleCancel()}
          >
            {pendingAction === "cancel" ? "Cancelling…" : "Cancel"}
          </button>
          <button type="submit" className="ship-confirm-btn ship-confirm-btn-primary" disabled={approveDisabled}>
            {pendingAction === "submit"
              ? "Publishing…"
              : remainingMs > 0
                ? `Wait ${remainingSeconds}s…`
                : "Approve & Publish"}
          </button>
        </div>
      </form>
    </section>
  );
}
