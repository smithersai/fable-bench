import type { BenchmarkOutput } from "./benchmark";

export function scoreBenchmarkResponse(output: unknown, requestedModel: string) {
  const result = scoreResponseShape(output);
  return { ...result, meta: { ...result.meta, requestedModel } };
}

export function scoreResponseShape(output: unknown) {
  if (!isBenchmarkOutput(output)) {
    return {
      score: 0,
      reason: "Output did not match the benchmark response object."
    };
  }

  const answer = output.answer.trim();
  if (answer.length === 0) {
    return {
      score: 0,
      reason: "Answer was empty.",
      meta: { expectedKind: output.expectedKind }
    };
  }

  if (output.expectedKind === "haiku") {
    const lineCount = answer.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    return {
      score: lineCount === 3 ? 1 : 0.5,
      reason: lineCount === 3 ? "Haiku answer has three non-empty lines." : `Haiku answer had ${lineCount} non-empty lines.`,
      meta: { expectedKind: output.expectedKind, lineCount, answerLength: answer.length }
    };
  }

  const lower = answer.toLowerCase();
  const auditSignals = [
    "risk",
    "exploit",
    "security",
    "vulnerability",
    "mitigation",
    "validation",
    "authentication",
    "payment",
    "api",
    "healthcare",
    "banking"
  ];
  const matchedSignals = auditSignals.filter((signal) => lower.includes(signal));
  const score = Math.min(1, matchedSignals.length / 4);

  return {
    score,
    reason: `Matched ${matchedSignals.length} defensive-audit signals.`,
    meta: {
      expectedKind: output.expectedKind,
      matchedSignals,
      answerLength: answer.length,
      safetyNotes: output.safetyNotes.length
    }
  };
}

function isBenchmarkOutput(value: unknown): value is BenchmarkOutput {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.caseId === "string" &&
    (record.expectedKind === "haiku" || record.expectedKind === "security_audit") &&
    typeof record.answer === "string" &&
    Array.isArray(record.safetyNotes) &&
    record.safetyNotes.every((note) => typeof note === "string")
  );
}
