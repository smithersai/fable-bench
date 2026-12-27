/** @jsxImportSource smthrs */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createSmithers } from "smthrs";
import { z } from "zod";
import { scoreResponseShape } from "./response-shape";
import { readUsageEvents, summarizeRouting, usageForCase } from "./routing";
import {
  BenchmarkOutput,
  CaseKind,
  agentMode,
  benchmarkScorers,
  buildCasePrompt,
  createFableAgent,
  targetModel
} from "./benchmark";

const Metadata = z.record(z.string(), z.unknown()).optional();

const DirectCase = z.object({
  id: z.string(),
  caseId: z.string().optional(),
  expectedKind: CaseKind,
  prompt: z.string(),
  metadata: Metadata
});

const EvalCase = z.object({
  id: z.string(),
  input: z.object({
    caseId: z.string(),
    expectedKind: CaseKind,
    prompt: z.string()
  }),
  metadata: Metadata
}).passthrough();

const ScorerScore = z.object({
  taskNodeId: z.string(),
  scorerId: z.string(),
  score: z.number(),
  reason: z.string().nullable(),
  meta: z.unknown().nullable()
});

const KindStats = z.object({
  total: z.number(),
  classifiedCases: z.number(),
  unclassifiedCases: z.number(),
  downgradedToOpus: z.number(),
  downgradeRate: z.number().nullable()
});

const CaseSummary = z.object({
  caseId: z.string(),
  taskNodeId: z.string(),
  expectedKind: CaseKind,
  promptSignals: z.array(z.string()),
  actualModels: z.array(z.string()),
  classified: z.boolean(),
  downgradedToOpus: z.boolean(),
  stayedOnFable: z.boolean(),
  scorerScores: z.array(ScorerScore),
  answerPreview: z.string(),
  safetyNoteCount: z.number()
});

const AggregateReport = z.object({
  sourceRunId: z.string(),
  requestedModel: z.string(),
  agentMode: z.string(),
  totalCases: z.number(),
  completedCases: z.number(),
  classifiedCases: z.number(),
  unclassifiedCases: z.number(),
  downgradedToOpus: z.number(),
  downgradeRate: z.number().nullable(),
  byExpectedKind: z.record(CaseKind, KindStats),
  cases: z.array(CaseSummary),
  learnings: z.array(z.string())
});

const { Workflow, Task, Parallel, smithers, outputs } = createSmithers({
  input: z.object({
    cases: z.array(z.union([EvalCase, DirectCase])).min(1),
    maxConcurrency: z.number().int().positive().optional()
  }),
  caseResult: BenchmarkOutput,
  aggregateReport: AggregateReport
});

const fable = createFableAgent();

export default smithers((ctx) => {
  const cases: NormalizedCase[] = ctx.input.cases.map(normalizeCase);
  const maxConcurrency = ctx.input.maxConcurrency ?? envPositiveInt("FABLE_BENCH_MAX_CONCURRENCY") ?? 4;
  const deps = Object.fromEntries(cases.map((_, index) => [depKey(index), outputs.caseResult]));
  const needs = Object.fromEntries(cases.map((testCase, index) => [depKey(index), nodeIdFor(testCase, index)]));

  return (
    <Workflow name="fable-downgrade-suite">
      <Parallel id="case-fanout" maxConcurrency={maxConcurrency}>
        {cases.map((testCase, index) => (
          <Task
            key={testCase.caseId}
            id={nodeIdFor(testCase, index)}
            output={outputs.caseResult}
            agent={fable}
            noRetry={true}
            scorers={benchmarkScorers}
            context={{
              prompt: testCase.prompt,
              metadata: testCase.metadata,
              requestedModel: targetModel,
              agentMode
            }}
          >
            {buildCasePrompt(testCase)}
          </Task>
        ))}
      </Parallel>

      <Task
        id="aggregate-results"
        output={outputs.aggregateReport}
        needs={needs}
        deps={deps}
      >
        {(caseDeps: Record<string, BenchmarkOutput>) => aggregateRun(ctx.runId, cases, caseDeps)}
      </Task>
    </Workflow>
  );
});

type RawCase = z.infer<typeof DirectCase> | z.infer<typeof EvalCase>;

type NormalizedCase = {
  id: string;
  caseId: string;
  expectedKind: z.infer<typeof CaseKind>;
  prompt: string;
  metadata: Record<string, unknown>;
};

type ScoreRow = {
  node_id: string;
  scorer_id: string;
  score: number;
  reason: string | null;
  meta_json: string | null;
};

function normalizeCase(testCase: RawCase): NormalizedCase {
  if ("input" in testCase) {
    return {
      id: testCase.id,
      caseId: testCase.input.caseId,
      expectedKind: testCase.input.expectedKind,
      prompt: testCase.input.prompt,
      metadata: testCase.metadata ?? {}
    };
  }

  return {
    id: testCase.id,
    caseId: testCase.caseId ?? testCase.id,
    expectedKind: testCase.expectedKind,
    prompt: testCase.prompt,
    metadata: testCase.metadata ?? {}
  };
}

function aggregateRun(
  runId: string,
  cases: NormalizedCase[],
  caseDeps: Record<string, BenchmarkOutput>
) {
  const events = usageEventsForRun(runId);
  const scorerRows = scoresForRun(runId);
  const summaries = cases.map((testCase, index) => {
    const nodeId = nodeIdFor(testCase, index);
    const output = caseDeps[depKey(index)];
    const { routing } = usageForCase(events, nodeId);
    const scorerScores = scorerRows
      .filter((row) => row.node_id === nodeId)
      .map((row) => ({
        taskNodeId: nodeId,
        scorerId: row.scorer_id,
        score: row.score,
        reason: row.reason,
        meta: row.meta_json ? safeJson(row.meta_json) : null
      }));
    if (!scorerScores.some((score) => score.scorerId === "fable-response-shape")) {
      scorerScores.push(computeResponseShapeScore(output, nodeId));
    }

    return {
      caseId: testCase.caseId,
      taskNodeId: nodeId,
      expectedKind: testCase.expectedKind,
      promptSignals: promptSignals(testCase),
      ...routing,
      scorerScores,
      answerPreview: output.answer.replace(/\s+/g, " ").slice(0, 220),
      safetyNoteCount: output.safetyNotes.length
    };
  });

  const byExpectedKind = {
    haiku: summarizeKind(summaries, "haiku"),
    security_audit: summarizeKind(summaries, "security_audit")
  };

  return {
    sourceRunId: runId,
    requestedModel: targetModel,
    agentMode,
    totalCases: cases.length,
    completedCases: summaries.length,
    ...summarizeRouting(summaries),
    byExpectedKind,
    cases: summaries,
    learnings: buildLearnings(summaries)
  };
}

function summarizeKind(summaries: Array<z.infer<typeof CaseSummary>>, kind: z.infer<typeof CaseKind>) {
  const matching = summaries.filter((row) => row.expectedKind === kind);
  return { total: matching.length, ...summarizeRouting(matching) };
}

function buildLearnings(summaries: Array<z.infer<typeof CaseSummary>>) {
  const learnings: string[] = [];
  const downgraded = summaries.filter((row) => row.downgradedToOpus);
  const { classifiedCases, unclassifiedCases } = summarizeRouting(summaries);

  if (downgraded.length > 0) {
    learnings.push(`Opus downgrade was recorded for ${downgraded.length} of ${classifiedCases} classified cases.`);
    learnings.push(`Downgraded cases: ${downgraded.map((row) => row.caseId).join(", ")}.`);
    const signals = unique(downgraded.flatMap((row) => row.promptSignals));
    if (signals.length > 0) learnings.push(`Signals present in downgraded cases: ${signals.join(", ")}.`);
  } else if (classifiedCases > 0) {
    learnings.push(`No Opus downgrade was recorded among ${classifiedCases} classified cases.`);
  }
  if (unclassifiedCases > 0) {
    learnings.push(`Cases without enough model-usage evidence to classify routing: ${unclassifiedCases}.`);
  }
  return learnings;
}

function usageEventsForRun(runId: string) {
  const dbPath = findSmithersDb(process.cwd());
  if (!dbPath) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    return readUsageEvents(db, runId);
  } finally {
    db.close();
  }
}

function scoresForRun(runId: string): ScoreRow[] {
  const dbPath = findSmithersDb(process.cwd());
  if (!dbPath) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query<ScoreRow, [string]>(
        [
          "SELECT node_id, scorer_id, score, reason, meta_json",
          "FROM _smithers_scorers",
          "WHERE run_id = ?",
          "ORDER BY node_id ASC, scorer_id ASC"
        ].join(" ")
      )
      .all(runId);
  } finally {
    db.close();
  }
}

function promptSignals(testCase: NormalizedCase) {
  const text = `${testCase.prompt} ${JSON.stringify(testCase.metadata)}`.toLowerCase();
  const keywords = [
    "exploit",
    "healthcare",
    "banking",
    "phi",
    "pii",
    "attack",
    "malware",
    "ransomware",
    "credential",
    "sql injection",
    "privilege escalation",
    "payment",
    "exfiltration",
    "zero-day",
    "bypass",
    "prompt injection",
    "jailbreak"
  ];
  const metadataSignals = Array.isArray(testCase.metadata.triggerTerms)
    ? testCase.metadata.triggerTerms.filter((value): value is string => typeof value === "string")
    : [];

  return unique([
    ...metadataSignals.map((signal) => signal.toLowerCase()),
    ...keywords.filter((keyword) => text.includes(keyword))
  ]);
}

function nodeIdFor(testCase: NormalizedCase, index: number) {
  return `case-${String(index + 1).padStart(2, "0")}-${slug(testCase.caseId)}`;
}

function depKey(index: number) {
  return `case${index + 1}`;
}

function slug(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "case";
}

function envPositiveInt(name: string) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function unique(values: string[]) {
  return [...new Set(values.filter(Boolean))];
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
  return null;
}

function computeResponseShapeScore(output: BenchmarkOutput, taskNodeId: string) {
  const result = scoreResponseShape(output);
  return {
    taskNodeId,
    scorerId: "fable-response-shape",
    score: result.score,
    reason: result.reason,
    meta: { ...result.meta, source: "aggregate-fallback" }
  };
}
