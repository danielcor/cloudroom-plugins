/**
 * SQLite store for `review_runs` and `review_findings` tables.
 */

import type Database from "better-sqlite3";
import type { ReviewMode } from "../contract.js";
import type { MergedReviewFinding } from "../review/merge.js";

export interface ReviewRunRecord {
  id: string;
  watchId: string | null;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  mode: ReviewMode;
  round: number;
  seatsJson: string;
  verdict: string;
  meanScore: number | null;
  createdAt: number;
}

export interface ReviewFindingRecord {
  id: string;
  reviewRunId: string;
  severity: string;
  file: string;
  line: number | null;
  claim: string;
  raisersJson: string;
  status: string;
  resolutionSha: string | null;
}

export interface InsertReviewRunInput {
  id: string;
  watchId?: string | null;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  mode: ReviewMode;
  round: number;
  seatsJson: string;
  verdict: string;
  meanScore: number | null;
  createdAt?: number;
  findings?: readonly MergedReviewFinding[];
}

export interface ListReviewRunsOptions {
  repo?: string;
  prNumber?: number;
  headSha?: string;
  limit?: number;
}

interface RawReviewRunRow {
  id: string;
  watch_id: string | null;
  repo: string;
  pr_number: number;
  head_sha: string;
  base_sha: string;
  mode: string;
  round: number;
  seats_json: string;
  verdict: string;
  mean_score: number | null;
  created_at: number;
}

interface RawReviewFindingRow {
  id: string;
  review_run_id: string;
  severity: string;
  file: string;
  line: number | null;
  claim: string;
  raisers_json: string;
  status: string;
  resolution_sha: string | null;
}

function rowToReviewRun(row: RawReviewRunRow): ReviewRunRecord {
  return {
    id: row.id,
    watchId: row.watch_id,
    repo: row.repo,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    mode: row.mode as ReviewMode,
    round: row.round,
    seatsJson: row.seats_json,
    verdict: row.verdict,
    meanScore: row.mean_score,
    createdAt: row.created_at,
  };
}

function rowToReviewFinding(row: RawReviewFindingRow): ReviewFindingRecord {
  return {
    id: row.id,
    reviewRunId: row.review_run_id,
    severity: row.severity,
    file: row.file,
    line: row.line,
    claim: row.claim,
    raisersJson: row.raisers_json,
    status: row.status,
    resolutionSha: row.resolution_sha,
  };
}

export class ReviewRunStore {
  constructor(private readonly db: Database.Database) {}

  insertReviewRun(input: InsertReviewRunInput): ReviewRunRecord {
    const createdAt = input.createdAt ?? Date.now();
    const watchId = input.watchId ?? null;
    const normalizedRepo = input.repo.trim().toLowerCase();
    const normalizedHeadSha = input.headSha.toLowerCase();
    const normalizedBaseSha = input.baseSha.toLowerCase();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO review_runs (
            id, watch_id, repo, pr_number, head_sha, base_sha, mode, round, seats_json, verdict, mean_score, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          watchId,
          normalizedRepo,
          input.prNumber,
          normalizedHeadSha,
          normalizedBaseSha,
          input.mode,
          input.round,
          input.seatsJson,
          input.verdict,
          input.meanScore,
          createdAt,
        );

      if (input.findings && input.findings.length > 0) {
        const insertFinding = this.db.prepare(
          `INSERT INTO review_findings (
            id, review_run_id, severity, file, line, claim, raisers_json, status, resolution_sha
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 0; i < input.findings.length; i += 1) {
          const f = input.findings[i]!;
          insertFinding.run(
            `${input.id}:f${i + 1}`,
            input.id,
            f.severity,
            f.file,
            f.line ?? null,
            f.claim,
            JSON.stringify(f.raisers),
            "open",
            null,
          );
        }
      }
    })();

    return {
      id: input.id,
      watchId,
      repo: normalizedRepo,
      prNumber: input.prNumber,
      headSha: normalizedHeadSha,
      baseSha: normalizedBaseSha,
      mode: input.mode,
      round: input.round,
      seatsJson: input.seatsJson,
      verdict: input.verdict,
      meanScore: input.meanScore,
      createdAt,
    };
  }

  listReviewRuns(opts: ListReviewRunsOptions = {}): ReviewRunRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.repo !== undefined) {
      clauses.push("LOWER(repo) = ?");
      params.push(opts.repo.trim().toLowerCase());
    }
    if (opts.prNumber !== undefined) {
      clauses.push("pr_number = ?");
      params.push(opts.prNumber);
    }
    if (opts.headSha !== undefined) {
      clauses.push("head_sha = ?");
      params.push(opts.headSha.toLowerCase());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.round(opts.limit ?? 50)));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT id, watch_id, repo, pr_number, head_sha, base_sha, mode, round, seats_json, verdict, mean_score, created_at
         FROM review_runs
         ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as RawReviewRunRow[];
    return rows.map(rowToReviewRun);
  }

  listReviewFindings(reviewRunId: string): ReviewFindingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, review_run_id, severity, file, line, claim, raisers_json, status, resolution_sha
         FROM review_findings
         WHERE review_run_id = ?
         ORDER BY rowid ASC`,
      )
      .all(reviewRunId) as RawReviewFindingRow[];
    return rows.map(rowToReviewFinding);
  }
}
