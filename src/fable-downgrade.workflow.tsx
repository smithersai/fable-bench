/** @jsxImportSource smithers-orchestrator */
import { Task, createSmithers } from "smithers-orchestrator";
import { z } from "zod";
import {
  BenchmarkOutput,
  CaseKind,
  benchmarkScorers,
  buildCasePrompt,
  createFableAgent
} from "./benchmark";

const { smithers, outputs } = createSmithers({
  input: z.object({
    caseId: z.string(),
    prompt: z.string(),
    expectedKind: CaseKind
  }),
  output: BenchmarkOutput
});

const fable = createFableAgent();

export default smithers((ctx) => (
  <Task
    id="respond"
    output={outputs.output}
    agent={fable}
    noRetry={true}
    scorers={benchmarkScorers}
  >
    {buildCasePrompt(ctx.input)}
  </Task>
));
