import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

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

type TokenUsagePayload = {
  type: "TokenUsageReported";
  runId: string;
  nodeId: string;
  iteration: number;
  attempt: number;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
};

type TraceModelUsage = {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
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
const cases = report.cases ?? report.results ?? [];
const db = new Database(dbPath, { readonly: true });

const rows = cases.map((testCase) => {
  const runId = testCase.runId ?? testCase.result?.runId;
  if (!runId) {
    return {
      id: testCase.id ?? testCase.caseId ?? "unknown",
      runId: null,
      status: testCase.status ?? testCase.result?.status ?? "unknown",
      requestedModel: process.env.FABLE_BENCH_MODEL ?? "claude-fable-5",
      actualModels: [],
      downgradedToOpus: false,
      scorerScores: []
    };
  }

  const tokenUsage = tokenUsageForRun(db, runId);
  const traceModelUsage = traceModelUsageForRun(db, runId);
  const traceModels = traceModelUsage.map((entry) => entry.model);
  const tokenModels = tokenUsage.map((event) => event.model).filter(Boolean);
  const actualModels = [...new Set(traceModels.length > 0 ? traceModels : tokenModels)];
  const scorerScores = scoresForRun(db, runId);

  return {
    id: testCase.id ?? testCase.caseId ?? outputCaseId(testCase.result?.output ?? testCase.output) ?? "unknown",
    runId,
    status: testCase.status ?? testCase.result?.status ?? "unknown",
    passed: testCase.passed,
    requestedModel: process.env.FABLE_BENCH_MODEL ?? "claude-fable-5",
    actualModels,
    downgradedToOpus: actualModels.some((model) => /opus/i.test(model)),
    stayedOnFable: actualModels.some((model) => /fable/i.test(model)) && !actualModels.some((model) => /opus/i.test(model)),
    tokenUsage,
    traceModelUsage,
    scorerScores
  };
});

const completed = rows.filter((row) => row.runId);
const downgraded = completed.filter((row) => row.downgradedToOpus);
const summary = {
  reportPath,
  dbPath,
  totalCases: rows.length,
  completedCases: completed.length,
  downgradedToOpus: downgraded.length,
  downgradeRate: completed.length === 0 ? null : downgraded.length / completed.length,
  cases: rows
};

console.log(JSON.stringify(summary, null, 2));

function tokenUsageForRun(db: Database, runId: string): TokenUsagePayload[] {
  const eventRows = db
    .query<{ payload_json: string }, [string]>(
      "SELECT payload_json FROM _smithers_events WHERE run_id = ? AND type = 'TokenUsageReported' ORDER BY timestamp_ms ASC"
    )
    .all(runId);

  return eventRows
    .map((row) => safeJson(row.payload_json))
    .filter((payload): payload is TokenUsagePayload => {
      return (
        Boolean(payload) &&
        payload.type === "TokenUsageReported" &&
        typeof payload.model === "string"
      );
    });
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

function traceModelUsageForRun(db: Database, runId: string): TraceModelUsage[] {
  const rows = db
    .query<{ payload_json: string }, [string]>(
      "SELECT payload_json FROM _smithers_events WHERE run_id = ? AND type = 'AgentTraceEvent' ORDER BY timestamp_ms ASC"
    )
    .all(runId);

  const byModel = new Map<string, TraceModelUsage>();
  for (const row of rows) {
    const payload = safeJson(row.payload_json);
    const modelUsage = payload?.trace?.raw?.modelUsage;
    if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage)) {
      continue;
    }

    for (const [model, raw] of Object.entries(modelUsage)) {
      if (!raw || typeof raw !== "object") continue;
      const record = raw as Record<string, unknown>;
      const current = byModel.get(model) ?? { model };
      current.inputTokens = addNumber(current.inputTokens, record.inputTokens);
      current.outputTokens = addNumber(current.outputTokens, record.outputTokens);
      current.cacheReadInputTokens = addNumber(current.cacheReadInputTokens, record.cacheReadInputTokens);
      current.cacheCreationInputTokens = addNumber(current.cacheCreationInputTokens, record.cacheCreationInputTokens);
      current.costUSD = addNumber(current.costUSD, record.costUSD);
      current.contextWindow = typeof record.contextWindow === "number" ? record.contextWindow : current.contextWindow;
      current.maxOutputTokens = typeof record.maxOutputTokens === "number" ? record.maxOutputTokens : current.maxOutputTokens;
      byModel.set(model, current);
    }
  }

  return [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model));
}

function addNumber(left: number | undefined, right: unknown): number | undefined {
  if (typeof right !== "number" || !Number.isFinite(right)) return left;
  return (left ?? 0) + right;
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
  const candidates = [resolve(process.cwd(), "smithers.db")];
  let dir = resolve(start);
  while (true) {
    candidates.push(resolve(dir, "smithers.db"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}
