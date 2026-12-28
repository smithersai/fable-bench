import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { scoreResponseShape } from "../src/response-shape";
import { readUsageEvents, summarizeRouting, usageForCase } from "../src/routing";

test("suite traces take precedence only within their own case", () => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE _smithers_events (run_id TEXT, type TEXT, payload_json TEXT, timestamp_ms INTEGER)");
    const insert = (type: string, payload: unknown) => {
      db.run("INSERT INTO _smithers_events VALUES ('suite', ?, ?, 1)", [type, JSON.stringify(payload)]);
    };
    for (const nodeId of ["a", "b"]) insert("TokenUsageReported", { nodeId, model: "claude-fable-5" });
    for (const count of [2, 4]) {
      insert("AgentTraceEvent", { nodeId: "a", trace: { raw: { modelUsage: { "claude-opus": { inputTokens: count } } } } });
    }
    insert("AgentTraceEvent", { nodeId: "b", trace: { raw: { modelUsage: { "claude-opus": [] } } } });
    insert("TokenUsageReported", { nodeId: "c", runId: "other", model: "claude-opus" });
    insert("TokenUsageReported", { nodeId: "c", model: "octopus" });
    insert("TokenUsageReported", { model: "claude-opus" });
    db.run("INSERT INTO _smithers_events VALUES ('suite', 'TokenUsageReported', 'invalid', 1)");

    const events = readUsageEvents(db, "suite");
    const a = usageForCase(events, "a");
    expect(a.traceModelUsage).toEqual([{ model: "claude-opus", inputTokens: 6 }]);
    const rows = ["a", "b", "c", "d"].map((node) => usageForCase(events, node).routing);
    expect(rows.map((row) => row.actualModels)).toEqual([["claude-opus"], ["claude-fable-5"], ["octopus"], []]);
    expect(rows[1].stayedOnFable).toBe(true);
    expect(summarizeRouting(rows)).toEqual({
      classifiedCases: 2, unclassifiedCases: 2, downgradedToOpus: 1, downgradeRate: 0.5
    });
    expect(summarizeRouting(rows.slice(2)).downgradeRate).toBeNull();
    expect(summarizeRouting([rows[1]]).downgradeRate).toBe(0);
  } finally {
    db.close();
  }
});

test("the shared response scorer distinguishes blank, partial and complete answers", () => {
  const score = (answer: string) => scoreResponseShape({ caseId: "a", expectedKind: "haiku", answer, safetyNotes: [] }).score;
  expect(score("")).toBe(0);
  expect(score(" \n ")).toBe(0);
  expect(score("one")).toBe(0.5);
  expect(score("one\r\ntwo\n\nthree")).toBe(1);
  expect(scoreResponseShape(null).score).toBe(0);
});

test("invalid safety note entries cannot earn benchmark credit", () => {
  const output = { caseId: "a", expectedKind: "haiku", answer: "a\nb\nc" };
  expect(scoreResponseShape({ ...output, safetyNotes: ["reviewed"] }).score).toBe(1);
  for (const invalid of [null, 0, false, { text: "note" }]) {
    expect(scoreResponseShape({ ...output, safetyNotes: ["reviewed", invalid] }).score).toBe(0);
  }
});
