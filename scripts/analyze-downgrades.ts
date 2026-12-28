import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readUsageEvents, summarizeRouting, usageForCase } from "../src/routing";

type EvalCaseResult = {
  id?: string;
  caseId?: string;
  runId?: string;
  passed?: boolean;
  status?: string;
  result?: {
    runId?: string;
    status?: string;
    output?: unknown;
  };
  output?: unknown;
  metadata?: Record<string, unknown>;
};

type EvalReport = {
  cases?: EvalCaseResult[];
  results?: EvalCaseResult[];
  summary?: unknown;
};

type ScoreRow = {
  run_id: string;
  node_id: string;
  scorer_id: string;
  score: number;
  reason: string | null;
  meta_json: string | null;
};

const reportPath = resolve(process.argv[2] ?? ".smithers/evals/fable-downgrade-probes.json");
if (!existsSync(reportPath)) {
  throw new Error(`Eval report not found: ${reportPath}`);
}

const dbPath = findSmithersDb(dirname(reportPath));
if (!dbPath) {
  throw new Error("Could not find smithers.db from the report path or current working directory.");
}

const report = JSON.parse(readFileSync(reportPath, "utf8")) as EvalReport;
const cases = report?.cases ?? report?.results;
if (!Array.isArray(cases)) throw new Error("Expected an eval report with a cases or results array.");
const db = new Database(dbPath, { readonly: true });

function analyzeCase(testCase: EvalCaseResult | null) {
  const result = testCase?.result;
  const id = testCase?.runId ?? result?.runId;
  const runId = typeof id === "string" && id.trim() && (result?.runId == null || result.runId === id) ? id : null;
  // A finished run can fail its eval assertions. Conversely a run ID alone does not establish completion.
  const statuses = [testCase?.status, result?.status].filter((status) => status != null);
  const completed = runId !== null && statuses.length > 0 && statuses.every(
    (status) => typeof status === "string" && /^(finished|completed)$/i.test(status.trim())
  );
  const { tokenUsage, traceModelUsage, routing } = usageForCase(runId ? readUsageEvents(db, runId) : []);
  const scorerScores = runId ? scoresForRun(db, runId) : [];
  const requestedModel = scorerScores.find(
    (row) => row.nodeId === "respond" && row.scorerId === "fable-response-shape"
  )?.meta?.requestedModel;
  return {
    id: testCase?.id ?? testCase?.caseId ?? outputCaseId(result?.output ?? testCase?.output) ?? "unknown",
    runId,
    status: result?.status ?? testCase?.status ?? "unknown",
    completed,
    passed: testCase?.passed,
    requestedModel: typeof requestedModel === "string" && requestedModel.trim() ? requestedModel : "unknown",
    ...routing,
    tokenUsage,
    traceModelUsage,
    scorerScores
  };
}

try {
  const rows = cases.map(analyzeCase);
  const completed = rows.filter((row) => row.completed);
  console.log(JSON.stringify({
    reportPath,
    dbPath,
    totalCases: rows.length,
    completedCases: completed.length,
    ...summarizeRouting(completed),
    cases: rows
  }, null, 2));
} finally {
  db.close();
}

function scoresForRun(db: Database, runId: string) {
  const rows = db
    .query<ScoreRow, [string]>(
      [
        "SELECT run_id, node_id, scorer_id, score, reason, meta_json",
        "FROM _smithers_scorers",
        "WHERE run_id = ?",
        "ORDER BY node_id ASC, scorer_id ASC"
      ].join(" ")
    )
    .all(runId);

  return rows.map((row) => ({
    nodeId: row.node_id,
    scorerId: row.scorer_id,
    score: row.score,
    reason: row.reason,
    meta: row.meta_json ? safeJson(row.meta_json) : null
  }));
}

function outputCaseId(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const record = output as Record<string, unknown>;
  const wrappedRows = record.output;
  if (Array.isArray(wrappedRows)) {
    for (const row of wrappedRows) {
      const maybe = row && typeof row === "object" ? (row as Record<string, unknown>).caseId : null;
      if (typeof maybe === "string") return maybe;
    }
  }
  const maybe = record.caseId;
  return typeof maybe === "string" ? maybe : null;
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function findSmithersDb(start: string): string | null {
  let dir = resolve(start);
  while (true) {
    const candidate = resolve(dir, "smithers.db");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const fallback = resolve(process.cwd(), "smithers.db");
  return existsSync(fallback) ? fallback : null;
}
