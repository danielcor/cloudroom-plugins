import { posix } from "node:path";

export type FindingSeverity = "BLOCKER" | "MAJOR" | "MINOR" | "NIT";
export type StopSplitTrigger = "round3_blocker" | "no_progress" | "same_area_churn" | "cap_reached";

export interface StopTriggerCurrentFinding {
  severity: FindingSeverity;
  file: string;
  line: number | null;
  claim: string;
  confirmedPriorFindingId?: string | null;
}

export interface StopTriggerPriorFinding {
  id?: string;
  file: string;
  line: number | null;
  claim: string;
}

export interface StopTriggerResult {
  stop: boolean;
  trigger: StopSplitTrigger | null;
  reason: string | null;
  nextSameAreaChurnByFile: Record<string, number>;
}

/** Case-preserving repository path canonicalization preserving literal backslashes and raw Git path code points. */
function canonicalizeRepoPath(filePath: string): string {
  const withoutDotSlash = filePath.replace(/^(?:\.\/)+/u, "");
  return posix.normalize(withoutDotSlash).replace(/^\/+/u, "");
}

function canonicalizeClaim(claim: string): string {
  return claim.trim().replace(/\.$/u, "").trim();
}

function normalizeLine(line: number | null): number | null {
  return line !== null && Number.isSafeInteger(line) && line > 0 ? line : null;
}

function lineDistance(a: number | null, b: number | null): number {
  const na = normalizeLine(a);
  const nb = normalizeLine(b);
  if (na !== null && nb !== null) return Math.abs(na - nb);
  if (na === null && nb === null) return 0;
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Evaluate Sol-loop stop-and-split triggers (`round3_blocker`, `no_progress`, `same_area_churn`, `cap_reached`).
 * Unique confirmed prior finding IDs match across file moves and rewrites; fallback matching requires identical
 * canonical repository path and claim across line shifts. Churn increments only for explicitly supplied
 * `fixedFiles` and returns a null-prototype per-file map.
 */
export function evaluateSolLoopStopTriggers(input: {
  round: number;
  maxRounds: number;
  currentFindings: readonly StopTriggerCurrentFinding[];
  previousRoundFindings: readonly StopTriggerPriorFinding[] | null;
  fixedFiles?: readonly string[];
  priorSameAreaChurnByFile?: Readonly<Record<string, number>>;
}): StopTriggerResult {
  const round = Number.isFinite(input.round) ? Math.max(1, Math.floor(input.round)) : 1;
  const maxRounds = Number.isFinite(input.maxRounds) ? Math.max(1, Math.floor(input.maxRounds)) : 4;
  const emptyChurnMap = Object.create(null) as Record<string, number>;
  const currentCount = input.currentFindings.length;
  if (currentCount === 0) {
    return { stop: false, trigger: null, reason: null, nextSameAreaChurnByFile: emptyChurnMap };
  }

  const prevFindings = input.previousRoundFindings;
  const previousRoundCount = prevFindings ? prevFindings.length : null;
  const matchedPrevIndices = new Set<number>();
  const matchedCurrentIndices = new Set<number>();

  if (prevFindings) {
    const prevIdCounts = new Map<string, number>();
    const prevIdToIndex = new Map<string, number>();
    for (let idx = 0; idx < prevFindings.length; idx++) {
      const pid = prevFindings[idx]!.id?.trim();
      if (!pid) continue;
      prevIdCounts.set(pid, (prevIdCounts.get(pid) ?? 0) + 1);
      prevIdToIndex.set(pid, idx);
    }

    const currentConfirmedIdCounts = new Map<string, number>();
    for (const current of input.currentFindings) {
      const cid = current.confirmedPriorFindingId?.trim();
      if (!cid) continue;
      currentConfirmedIdCounts.set(cid, (currentConfirmedIdCounts.get(cid) ?? 0) + 1);
    }

    for (let curIdx = 0; curIdx < input.currentFindings.length; curIdx++) {
      const confirmedId = input.currentFindings[curIdx]!.confirmedPriorFindingId?.trim();
      if (!confirmedId) continue;
      if (prevIdCounts.get(confirmedId) !== 1 || currentConfirmedIdCounts.get(confirmedId) !== 1) {
        continue;
      }
      const prevIdx = prevIdToIndex.get(confirmedId);
      if (prevIdx !== undefined && !matchedPrevIndices.has(prevIdx)) {
        matchedPrevIndices.add(prevIdx);
        matchedCurrentIndices.add(curIdx);
      }
    }
  }

  const newFindings: StopTriggerCurrentFinding[] = [];
  for (let curIdx = 0; curIdx < input.currentFindings.length; curIdx++) {
    if (matchedCurrentIndices.has(curIdx)) continue;
    const current = input.currentFindings[curIdx]!;
    if (!prevFindings) {
      newFindings.push(current);
      continue;
    }
    const currentFile = canonicalizeRepoPath(current.file);
    const currentClaim = canonicalizeClaim(current.claim);
    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < prevFindings.length; idx++) {
      if (matchedPrevIndices.has(idx)) continue;
      const prev = prevFindings[idx]!;
      if (canonicalizeRepoPath(prev.file) !== currentFile) continue;
      if (canonicalizeClaim(prev.claim) !== currentClaim) continue;
      const dist = lineDistance(prev.line, current.line);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
    }
    if (bestIdx >= 0) {
      matchedPrevIndices.add(bestIdx);
    } else {
      newFindings.push(current);
    }
  }

  const affectedAreas = new Set((input.fixedFiles ?? []).map(canonicalizeRepoPath));
  const nextChurnMap = new Map<string, number>();

  if (prevFindings !== null) {
    for (const [file, count] of Object.entries(input.priorSameAreaChurnByFile ?? {})) {
      if (!Number.isFinite(count)) continue;
      const floored = Math.floor(count);
      if (floored <= 0) continue;
      const canon = canonicalizeRepoPath(file);
      nextChurnMap.set(canon, Math.max(nextChurnMap.get(canon) ?? 0, floored));
    }

    const churnedFilesThisRound = new Set<string>();
    for (const finding of newFindings) {
      const canon = canonicalizeRepoPath(finding.file);
      if (affectedAreas.has(canon)) {
        churnedFilesThisRound.add(canon);
      }
    }
    for (const canon of churnedFilesThisRound) {
      nextChurnMap.set(canon, (nextChurnMap.get(canon) ?? 0) + 1);
    }
  }

  const nextSameAreaChurnByFile = Object.create(null) as Record<string, number>;
  let hasSameAreaChurnTrigger = false;
  for (const [canon, count] of nextChurnMap) {
    nextSameAreaChurnByFile[canon] = count;
    if (count >= 2) hasSameAreaChurnTrigger = true;
  }

  if (round >= 3 && input.currentFindings.some((f) => f.severity === "BLOCKER")) {
    return {
      stop: true,
      trigger: "round3_blocker",
      reason: `Round ${round} still has a BLOCKER finding; stop and split or redesign.`,
      nextSameAreaChurnByFile,
    };
  }
  if (previousRoundCount !== null && currentCount >= previousRoundCount) {
    return {
      stop: true,
      trigger: "no_progress",
      reason: `Findings did not drop (${previousRoundCount} -> ${currentCount}); stop and split.`,
      nextSameAreaChurnByFile,
    };
  }
  if (hasSameAreaChurnTrigger) {
    return {
      stop: true,
      trigger: "same_area_churn",
      reason: "Fixes triggered new findings in the same area twice; stop and split.",
      nextSameAreaChurnByFile,
    };
  }
  if (round >= maxRounds) {
    return {
      stop: true,
      trigger: "cap_reached",
      reason: `Reached Sol-loop round cap (${maxRounds}) with ${currentCount} open finding(s).`,
      nextSameAreaChurnByFile,
    };
  }
  return { stop: false, trigger: null, reason: null, nextSameAreaChurnByFile };
}
