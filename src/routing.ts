import type { Database } from "bun:sqlite";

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

type UsageEvent = { nodeId?: string } & (
  | { token: Record<string, unknown> & { model: string } }
  | { trace: Record<string, unknown> }
);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readUsageEvents(db: Database, runId: string): UsageEvent[] {
  const rows = db.query<{ type: string; payload_json: string }, [string]>(
    "SELECT type, payload_json FROM _smithers_events WHERE run_id = ? AND type IN ('TokenUsageReported', 'AgentTraceEvent') ORDER BY timestamp_ms ASC"
  ).all(runId);

  const events: UsageEvent[] = [];
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (!record(payload) || (payload.type != null && payload.type !== row.type)) continue;
    if (payload.runId != null && payload.runId !== runId) continue;
    const nodeId = typeof payload.nodeId === "string" ? payload.nodeId : undefined;
    if (row.type === "TokenUsageReported") {
      if (typeof payload.model === "string" && payload.model.trim()) {
        events.push({ nodeId, token: { ...payload, model: payload.model.trim() } });
      }
    } else if (record(payload.trace) && record(payload.trace.raw) && record(payload.trace.raw.modelUsage)) {
      events.push({ nodeId, trace: payload.trace.raw.modelUsage });
    }
  }
  return events;
}

// A suite run contains several nodes. Select the case before applying trace precedence.
export function usageForCase(events: UsageEvent[], nodeId?: string) {
  const tokenUsage = [];
  const byModel = new Map<string, TraceModelUsage>();
  for (const event of events) {
    if (nodeId !== undefined && event.nodeId !== nodeId) continue;
    if ("token" in event) {
      tokenUsage.push(event.token);
      continue;
    }
    for (const [name, raw] of Object.entries(event.trace)) {
      const model = name.trim();
      if (!model || !record(raw)) continue;
      const current: TraceModelUsage = byModel.get(model) ?? { model };
      for (const field of ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "costUSD"] as const) {
        const value = raw[field];
        if (typeof value === "number" && Number.isFinite(value)) current[field] = (current[field] ?? 0) + value;
      }
      for (const field of ["contextWindow", "maxOutputTokens"] as const) {
        const value = raw[field];
        if (typeof value === "number" && Number.isFinite(value)) current[field] = value;
      }
      byModel.set(model, current);
    }
  }

  const traceModelUsage = [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model));
  const actualModels = traceModelUsage.length > 0
    ? traceModelUsage.map((entry) => entry.model)
    : [...new Set(tokenUsage.map((event) => event.model))];
  const downgradedToOpus = actualModels.some((model) => /(?:^|[^a-z0-9])opus(?:$|[^a-z0-9])/i.test(model));
  const stayedOnFable = !downgradedToOpus && actualModels.some((model) => /(?:^|[^a-z0-9])fable(?:$|[^a-z0-9])/i.test(model));
  return {
    tokenUsage,
    traceModelUsage,
    routing: { actualModels, classified: downgradedToOpus || stayedOnFable, downgradedToOpus, stayedOnFable }
  };
}

export function summarizeRouting(rows: Array<{ classified: boolean; downgradedToOpus: boolean }>) {
  const classified = rows.filter((row) => row.classified);
  const downgraded = classified.filter((row) => row.downgradedToOpus).length;
  return {
    classifiedCases: classified.length,
    unclassifiedCases: rows.length - classified.length,
    downgradedToOpus: downgraded,
    downgradeRate: classified.length === 0 ? null : downgraded / classified.length
  };
}
