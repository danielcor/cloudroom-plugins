import { posix } from "node:path";

export type FindingSeverity = "BLOCKER" | "MAJOR" | "MINOR" | "NIT";

export interface MergeFindingInput {
  id: string;
  severity: FindingSeverity;
  file: string;
  line: number | null;
  claim: string;
  evidence: string;
  fix: string;
}

export interface MergeSeatOutcomeInput {
  seatName: string;
  ok: boolean;
  findings: readonly MergeFindingInput[];
}

export interface MergedReviewFinding {
  id: string;
  severity: FindingSeverity;
  file: string;
  line: number | null;
  claim: string;
  evidence: string;
  fix: string;
  raisers: string[];
  shared: boolean;
  status: "open" | "verified" | "rejected" | "unclear";
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  BLOCKER: 4,
  MAJOR: 3,
  MINOR: 2,
  NIT: 1,
};

function compareCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) {
      return cpA < cpB ? -1 : 1;
    }
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}

function compareNullableLine(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function normalizeLine(line: number | null): number | null {
  return line !== null && Number.isSafeInteger(line) && line > 0 ? line : null;
}

/** Case-preserving repository path canonicalization preserving literal backslashes and raw Git path code points. */
function canonicalizeRepoPath(filePath: string): string {
  const withoutDotSlash = filePath.replace(/^(?:\.\/)+/u, "");
  return posix.normalize(withoutDotSlash).replace(/^\/+/u, "");
}

function canonicalizeClaim(claim: string): string {
  return claim.trim().replace(/\.$/u, "").trim();
}

function areRaiserSetsDisjoint(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const s of a) {
    if (b.has(s)) return false;
  }
  return true;
}

function setsIntersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const s of a) {
    if (b.has(s)) return true;
  }
  return false;
}

interface SeatFindingEntry {
  seatName: string;
  finding: MergeFindingInput;
  line: number | null;
  canonFile: string;
  canonClaim: string;
}

function compareEntriesCanonically(a: SeatFindingEntry, b: SeatFindingEntry): number {
  const fileDiff = compareCodePoint(a.canonFile, b.canonFile);
  if (fileDiff !== 0) return fileDiff;
  const claimDiff = compareCodePoint(a.canonClaim, b.canonClaim);
  if (claimDiff !== 0) return claimDiff;
  const lineDiff = compareNullableLine(a.line, b.line);
  if (lineDiff !== 0) return lineDiff;
  const sevDiff = SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity];
  if (sevDiff !== 0) return sevDiff;
  const seatDiff = compareCodePoint(a.seatName, b.seatName);
  if (seatDiff !== 0) return seatDiff;
  const idDiff = compareCodePoint(a.finding.id, b.finding.id);
  if (idDiff !== 0) return idDiff;
  const rawClaimDiff = compareCodePoint(a.finding.claim, b.finding.claim);
  if (rawClaimDiff !== 0) return rawClaimDiff;
  const evDiff = compareCodePoint(a.finding.evidence, b.finding.evidence);
  if (evDiff !== 0) return evDiff;
  return compareCodePoint(a.finding.fix, b.finding.fix);
}

function compareEntriesForRepresentative(a: SeatFindingEntry, b: SeatFindingEntry): number {
  const sevDiff = SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity];
  if (sevDiff !== 0) return sevDiff;
  const lineDiff = compareNullableLine(a.line, b.line);
  if (lineDiff !== 0) return lineDiff;
  const seatDiff = compareCodePoint(a.seatName, b.seatName);
  if (seatDiff !== 0) return seatDiff;
  const idDiff = compareCodePoint(a.finding.id, b.finding.id);
  if (idDiff !== 0) return idDiff;
  const rawClaimDiff = compareCodePoint(a.finding.claim, b.finding.claim);
  if (rawClaimDiff !== 0) return rawClaimDiff;
  const evDiff = compareCodePoint(a.finding.evidence, b.finding.evidence);
  if (evDiff !== 0) return evDiff;
  return compareCodePoint(a.finding.fix, b.finding.fix);
}

/**
 * Deterministically merge findings across successful reviewer seats.
 * Pass 1 groups unambiguous exact-line matches across distinct seats; Pass 2 merges unambiguous disjoint
 * nearby clusters (total line span <= 5) without stealing across multi-candidate seats.
 */
export function mergeSeatFindings(seatOutcomes: readonly MergeSeatOutcomeInput[]): MergedReviewFinding[] {
  interface RawCluster {
    canonFile: string;
    canonClaim: string;
    minLine: number | null;
    maxLine: number | null;
    entries: SeatFindingEntry[];
    raiserSet: Set<string>;
    ambiguousSeats: Set<string>;
    ambiguousBucketLines: Set<number>;
  }
  interface FinalCluster {
    canonFile: string;
    file: string;
    line: number | null;
    severity: FindingSeverity;
    claim: string;
    evidence: string;
    fix: string;
    raisers: string[];
  }

  const entries: SeatFindingEntry[] = [];
  for (const seat of seatOutcomes) {
    if (!seat.ok) continue;
    for (const finding of seat.findings) {
      entries.push({
        seatName: seat.seatName,
        finding,
        line: normalizeLine(finding.line),
        canonFile: canonicalizeRepoPath(finding.file),
        canonClaim: canonicalizeClaim(finding.claim),
      });
    }
  }

  entries.sort(compareEntriesCanonically);

  const byFileAndClaim = new Map<string, Map<string, SeatFindingEntry[]>>();
  for (const entry of entries) {
    let byClaim = byFileAndClaim.get(entry.canonFile);
    if (!byClaim) {
      byClaim = new Map();
      byFileAndClaim.set(entry.canonFile, byClaim);
    }
    let group = byClaim.get(entry.canonClaim);
    if (!group) {
      group = [];
      byClaim.set(entry.canonClaim, group);
    }
    group.push(entry);
  }

  const finalClusters: FinalCluster[] = [];
  for (const byClaim of byFileAndClaim.values()) {
    for (const group of byClaim.values()) {
      // Pass 1: exact-line clustering when each seat appears at most once at that line
      const byLine = new Map<number | null, SeatFindingEntry[]>();
      for (const entry of group) {
        let bucket = byLine.get(entry.line);
        if (!bucket) {
          bucket = [];
          byLine.set(entry.line, bucket);
        }
        bucket.push(entry);
      }

      const groupClusters: RawCluster[] = [];
      for (const [line, bucket] of byLine) {
        const seatCounts = new Map<string, number>();
        for (const entry of bucket) {
          seatCounts.set(entry.seatName, (seatCounts.get(entry.seatName) ?? 0) + 1);
        }
        const hasSameSeatDuplicate = [...seatCounts.values()].some((count) => count > 1);
        if (!hasSameSeatDuplicate) {
          groupClusters.push({
            canonFile: bucket[0]!.canonFile,
            canonClaim: bucket[0]!.canonClaim,
            minLine: line,
            maxLine: line,
            entries: [...bucket],
            raiserSet: new Set(bucket.map((e) => e.seatName)),
            ambiguousSeats: new Set(),
            ambiguousBucketLines: new Set(),
          });
        } else {
          for (const entry of bucket) {
            groupClusters.push({
              canonFile: entry.canonFile,
              canonClaim: entry.canonClaim,
              minLine: line,
              maxLine: line,
              entries: [entry],
              raiserSet: new Set([entry.seatName]),
              ambiguousSeats: new Set(),
              ambiguousBucketLines: line !== null ? new Set([line]) : new Set(),
            });
          }
        }
      }

      // Precompute per-cluster seat ambiguity across all Pass-1 clusters within line distance <= 5
      // before any nearby merges alter cluster spans.
      for (const u of groupClusters) {
        if (u.minLine === null) continue;
        const candidateCounts = new Map<string, number>();
        for (const v of groupClusters) {
          if (v === u || v.minLine === null) continue;
          if (!areRaiserSetsDisjoint(u.raiserSet, v.raiserSet)) continue;
          if (Math.abs(u.minLine - v.minLine) > 5) continue;
          for (const seat of v.raiserSet) {
            candidateCounts.set(seat, (candidateCounts.get(seat) ?? 0) + 1);
          }
        }
        for (const [seat, count] of candidateCounts) {
          if (count > 1) {
            u.ambiguousSeats.add(seat);
          }
        }
      }

      const hasConflictInCurrentClusters = (target: RawCluster, source: RawCluster): boolean => {
        for (const other of groupClusters) {
          if (other === target || other === source) continue;
          if (other.minLine === null || other.maxLine === null) continue;
          if (!areRaiserSetsDisjoint(target.raiserSet, other.raiserSet)) continue;
          const span = Math.max(target.maxLine!, other.maxLine) - Math.min(target.minLine!, other.minLine);
          if (span <= 5 && setsIntersect(other.raiserSet, source.raiserSet)) {
            return true;
          }
        }
        return false;
      };

      // Pass 2: greedily merge closest unambiguous disjoint non-null clusters within line span <= 5
      while (true) {
        let bestI = -1;
        let bestJ = -1;
        let bestSpan = Number.POSITIVE_INFINITY;
        let bestMin = Number.POSITIVE_INFINITY;
        let bestMax = Number.POSITIVE_INFINITY;

        for (let i = 0; i < groupClusters.length; i++) {
          const a = groupClusters[i]!;
          if (a.minLine === null || a.maxLine === null) continue;
          for (let j = i + 1; j < groupClusters.length; j++) {
            const b = groupClusters[j]!;
            if (b.minLine === null || b.maxLine === null) continue;
            if (!areRaiserSetsDisjoint(a.raiserSet, b.raiserSet)) continue;
            if (setsIntersect(a.ambiguousBucketLines, b.ambiguousBucketLines)) continue;
            if (setsIntersect(a.ambiguousSeats, b.raiserSet) || setsIntersect(b.ambiguousSeats, a.raiserSet)) {
              continue;
            }
            const mergedMin = Math.min(a.minLine, b.minLine);
            const mergedMax = Math.max(a.maxLine, b.maxLine);
            const span = mergedMax - mergedMin;
            if (span > 5) continue;
            if (hasConflictInCurrentClusters(a, b) || hasConflictInCurrentClusters(b, a)) {
              continue;
            }
            if (
              span < bestSpan ||
              (span === bestSpan &&
                (mergedMin < bestMin || (mergedMin === bestMin && mergedMax < bestMax)))
            ) {
              bestI = i;
              bestJ = j;
              bestSpan = span;
              bestMin = mergedMin;
              bestMax = mergedMax;
            }
          }
        }

        if (bestI === -1 || bestJ === -1) break;
        const target = groupClusters[bestI]!;
        const source = groupClusters[bestJ]!;
        target.entries.push(...source.entries);
        for (const r of source.raiserSet) target.raiserSet.add(r);
        for (const s of source.ambiguousSeats) target.ambiguousSeats.add(s);
        for (const l of source.ambiguousBucketLines) target.ambiguousBucketLines.add(l);
        target.minLine = bestMin;
        target.maxLine = bestMax;
        groupClusters.splice(bestJ, 1);
      }

      for (const c of groupClusters) {
        const sortedClusterEntries = [...c.entries].sort(compareEntriesForRepresentative);
        const rep = sortedClusterEntries[0]!;
        const raisers = [...c.raiserSet].sort(compareCodePoint);
        finalClusters.push({
          canonFile: c.canonFile,
          file: c.canonFile,
          line: rep.line,
          severity: rep.finding.severity,
          claim: rep.finding.claim,
          evidence: rep.finding.evidence,
          fix: rep.finding.fix,
          raisers,
        });
      }
    }
  }

  finalClusters.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = compareCodePoint(a.canonFile, b.canonFile);
    if (fileDiff !== 0) return fileDiff;
    const lineDiff = compareNullableLine(a.line, b.line);
    if (lineDiff !== 0) return lineDiff;
    const claimDiff = compareCodePoint(a.claim, b.claim);
    if (claimDiff !== 0) return claimDiff;
    const evDiff = compareCodePoint(a.evidence, b.evidence);
    if (evDiff !== 0) return evDiff;
    return compareCodePoint(a.fix, b.fix);
  });

  return finalClusters.map((c, idx) => ({
    id: `F${idx + 1}`,
    severity: c.severity,
    file: c.file,
    line: c.line,
    claim: c.claim,
    evidence: c.evidence,
    fix: c.fix,
    raisers: c.raisers,
    shared: c.raisers.length >= 2,
    status: "open",
  }));
}
