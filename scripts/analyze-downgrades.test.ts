import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function analyze(report: unknown, populate?: (db: Database) => void, nested = false) {
  const dir = mkdtempSync(join(tmpdir(), "routing-test-"));
  try {
    const reportDir = nested ? join(dir, "project") : dir;
    if (nested) {
      mkdirSync(reportDir);
      new Database(join(dir, "smithers.db")).close();
    }
    const db = new Database(join(reportDir, "smithers.db"));
    try {
      db.run("CREATE TABLE _smithers_events (run_id TEXT, type TEXT, payload_json TEXT, timestamp_ms INTEGER)");
      db.run("CREATE TABLE _smithers_scorers (run_id TEXT, node_id TEXT, scorer_id TEXT, score REAL, reason TEXT, meta_json TEXT)");
      populate?.(db);
    } finally {
      db.close();
    }
    writeFileSync(join(reportDir, "report.json"), JSON.stringify(report));
    const result = Bun.spawnSync([
      process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "analyze-downgrades.ts"), join(reportDir, "report.json")
    ], { cwd: dir, env: {} });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function token(db: Database, runId: string, model: string) {
  const payload = { type: "TokenUsageReported", runId, nodeId: "respond", model };
  db.run("INSERT INTO _smithers_events VALUES (?, ?, ?, 1)", [runId, payload.type, JSON.stringify(payload)]);
}

test("completed cases with no recognizable usage have no measured rate", () => {
  const summary = analyze({ results: [
    { runId: "a", status: "finished" },
    { result: { runId: "b", status: "finished" } }
  ] }, (db) => token(db, "b", "unknown"));
  expect(summary.downgradeRate).toBeNull();
  expect(summary).toMatchObject({ completedCases: 2, classifiedCases: 0, unclassifiedCases: 2 });
});

test("rates count classified completions, independently of the eval assertion result", () => {
  const summary = analyze({ cases: [
    { result: { runId: "a", status: "finished" }, passed: false },
    { runId: "b", status: "finished" },
    { runId: "c", status: "failed" },
    { runId: "d", status: "running" },
    { runId: "e" },
    { runId: "f", status: "unexpected" },
    { runId: "   ", status: "finished" },
    { status: "finished" }
  ] }, (db) => {
    token(db, "a", "claude-opus");
    for (const id of ["c", "d", "e", "f"]) token(db, id, "claude-fable-5");
  });
  expect(summary).toMatchObject({
    totalCases: 8, completedCases: 2, classifiedCases: 1, unclassifiedCases: 1,
    downgradedToOpus: 1, downgradeRate: 1
  });
});

test("malformed rows and conflicting run identities cannot supply completions", () => {
  const summary = analyze({ cases: [
    null, { runId: 42, status: "finished" },
    { runId: "a", result: { runId: "b", status: "finished" } },
    { runId: "a", status: "failed", result: { status: "finished" } },
    { runId: "a", status: "finished", result: { status: "failed" } }
  ] }, (db) => token(db, "a", "claude-opus"));
  expect(summary).toMatchObject({ totalCases: 5, completedCases: 0, downgradeRate: null });
});

test("trace usage takes precedence, while preserving token and scorer details", () => {
  const summary = analyze({ cases: [{ runId: "a", status: "finished" }] }, (db) => {
    token(db, "a", "claude-fable-5");
    const trace = { nodeId: "respond", trace: { raw: { modelUsage: { "claude-opus": { outputTokens: 4 } } } } };
    db.run("INSERT INTO _smithers_events VALUES ('a', 'AgentTraceEvent', ?, 2)", [JSON.stringify(trace)]);
    db.run("INSERT INTO _smithers_scorers VALUES ('a', 'respond', 'shape', 1, 'ok', '{}')");
  });
  expect(summary.cases[0]).toMatchObject({
    actualModels: ["claude-opus"], downgradedToOpus: true, stayedOnFable: false,
    tokenUsage: [{ model: "claude-fable-5" }],
    traceModelUsage: [{ model: "claude-opus", outputTokens: 4 }],
    scorerScores: [{ scorerId: "shape", score: 1 }]
  });
});

test("the report's own database takes precedence over an unrelated working directory", () => {
  const summary = analyze({ cases: [{ runId: "a", status: "completed" }] }, (db) => token(db, "a", "claude-fable-5"), true);
  expect(summary).toMatchObject({ completedCases: 1, classifiedCases: 1, downgradeRate: 0 });
});
