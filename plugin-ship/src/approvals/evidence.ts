import {
  type ClassifierPromptFileInput,
  type ClassifierPromptPrInfo,
  MAX_TOTAL_RAW_CONTENT_BYTES,
  computeMinimumLineChanges,
} from "./classifier-protocol.js";
import { MAX_FILE_CONTENT_BYTES } from "./content-redactor.js";

function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 0x0a) lines += 1;
  }
  return lines + (content.charCodeAt(content.length - 1) === 0x0a ? 0 : 1);
}

export function assertClassifierEvidenceConsistent(
  changedFiles: readonly ClassifierPromptPrInfo["changedFiles"][number][],
  files: readonly ClassifierPromptFileInput[],
): void {
  const summaryByExactPath = new Map<string, ClassifierPromptPrInfo["changedFiles"][number] | null>();
  for (let i = 0; i < changedFiles.length; i += 1) {
    const cf = changedFiles[i]!;
    summaryByExactPath.set(cf.path, summaryByExactPath.has(cf.path) ? null : cf);
  }

  let totalScannedBytes = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    for (const content of [file.oldContent, file.newContent]) {
      if (typeof content !== "string") continue;
      if (!file.isBinary && !content.includes("\0")) {
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > MAX_FILE_CONTENT_BYTES) {
          throw new Error(`Prompt diff entry at index ${i} exceeds the per-file content byte limit.`);
        }
        if (content.length > 0) totalScannedBytes += bytes;
      }
    }
  }
  if (totalScannedBytes > MAX_TOTAL_RAW_CONTENT_BYTES) {
    throw new Error("Prompt diff entries exceed the cumulative content byte limit.");
  }

  const seenFilePaths = new Set<string>();
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (seenFilePaths.has(file.path)) {
      throw new Error(`Duplicate prompt diff entry for file at index ${i}.`);
    }
    seenFilePaths.add(file.path);

    const summary = summaryByExactPath.get(file.path);
    if (summary === undefined || summary === null) {
      throw new Error(`Prompt diff entry at index ${i} does not match a unique PR changedFile entry.`);
    }

    const summaryPrev = summary.previousPath ?? null;
    const filePrev = file.previousPath ?? null;
    if (summaryPrev !== null) {
      if (file.changeType !== "renamed" || (filePrev !== null && filePrev !== summaryPrev)) {
        throw new Error(`Prompt diff entry at index ${i} conflicts with rename metadata in PR summary.`);
      }
    } else if (file.changeType === "renamed" || filePrev !== null) {
      throw new Error(`Prompt diff entry at index ${i} specifies unexpected rename metadata.`);
    }

    if (file.changeType === "added" && summary.deletions > 0) {
      throw new Error(`Prompt diff entry at index ${i} marked added despite deletions in PR summary.`);
    }
    if (file.changeType === "deleted" && summary.additions > 0) {
      throw new Error(`Prompt diff entry at index ${i} marked deleted despite additions in PR summary.`);
    }

    const isBinary =
      file.isBinary === true ||
      (typeof file.oldContent === "string" && file.oldContent.includes("\0")) ||
      (typeof file.newContent === "string" && file.newContent.includes("\0"));
    if (isBinary && (summary.additions !== 0 || summary.deletions !== 0)) {
      throw new Error(`Prompt diff entry at index ${i} is binary despite summary line changes.`);
    }
    if (!isBinary) {
      if (typeof file.newContent === "string" && summary.additions > countContentLines(file.newContent)) {
        throw new Error(`Prompt diff entry at index ${i} has too few new lines for summary additions.`);
      }
      if (typeof file.oldContent === "string" && summary.deletions > countContentLines(file.oldContent)) {
        throw new Error(`Prompt diff entry at index ${i} has too few old lines for summary deletions.`);
      }
      if (
        (file.changeType === "modified" || file.changeType === "renamed") &&
        typeof file.oldContent === "string" &&
        typeof file.newContent === "string"
      ) {
        const minimumChanges = computeMinimumLineChanges(file.oldContent, file.newContent);
        if (
          summary.additions < minimumChanges.additions ||
          summary.deletions < minimumChanges.deletions
        ) {
          throw new Error(`Prompt diff entry at index ${i} understates minimum line changes.`);
        }
        if (
          countContentLines(file.newContent) - countContentLines(file.oldContent) !==
          summary.additions - summary.deletions
        ) {
          throw new Error(`Prompt diff entry at index ${i} has inconsistent net line growth.`);
        }
        if (file.oldContent === file.newContent && (summary.additions > 0 || summary.deletions > 0)) {
          throw new Error(`Prompt diff entry at index ${i} has identical contents despite summary line changes.`);
        }
        if (file.oldContent !== file.newContent && summary.additions === 0 && summary.deletions === 0) {
          throw new Error(`Prompt diff entry at index ${i} has differing contents despite zero summary changes.`);
        }
      } else if (file.changeType === "added" && typeof file.newContent === "string") {
        if (countContentLines(file.newContent) !== summary.additions) {
          throw new Error(`Prompt diff entry at index ${i} added content length conflicts with summary additions.`);
        }
      } else if (file.changeType === "deleted" && typeof file.oldContent === "string") {
        if (countContentLines(file.oldContent) !== summary.deletions) {
          throw new Error(`Prompt diff entry at index ${i} deleted content length conflicts with summary deletions.`);
        }
      }
    }
  }
}
