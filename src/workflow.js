import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep
} from "@future-agi/omega-core";
import { liveOrScripted } from "@future-agi/omega-core/testing";
import { createTools } from "./agents/tools.js";
import { writeJsonAtomic } from "./store.js";

/** Step id → the agent that owns it and the ledger status it leaves the finding in. */
export const STEPS = {
  fix: { agent: "fixer", status: "fixed" },
  verify: { agent: "gatekeeper", status: "tested" },
  scan: { agent: "gatekeeper", status: "scanned" },
  open_pr: { agent: "gatekeeper", status: "pr_opened" }
};

/** One finding's journey: Fixer → Gatekeeper (tests → SonarQube → draft PR). One step per superstep. */
export function findingWorkflow() {
  return defineWorkflow({
    id: "swirl-finding",
    name: "Swirl: fix one swallowed error",
    steps: [
      inputStep(),
      toolStep("fix", "fix_finding", { arguments: { key: "{{input.key}}" } }),
      toolStep("verify", "run_tests", { arguments: { key: "{{input.key}}" } }),
      toolStep("scan", "sonar_check", { arguments: { key: "{{input.key}}" } }),
      toolStep("open_pr", "open_pr", { arguments: { key: "{{input.key}}" } }),
      outputStep("result", { inputFrom: "nodes.open_pr.content" })
    ]
  }).workflow;
}

export const checkpointPath = (config, key) => join(config.checkpointDir, `${key.replaceAll(/[^\w-]/g, "_")}.json`);

export function readCheckpoint(config, key) {
  const file = checkpointPath(config, key);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/**
 * The runner for one finding. onEvent is awaited by Omega before the next superstep starts, so each
 * checkpoint is on disk (atomically) before any further side effect can happen.
 */
export function createRunner(config, findingsByKey, { key, onStepDone }) {
  const tools = new ToolRegistry();
  for (const definition of createTools(config, findingsByKey)) tools.register(definition);
  // Every step is a tool step, so no model is ever called; the runtime still wants a registry.
  const model = liveOrScripted({ scripted: { id: "swirl-no-model", turns: [() => { throw new Error("Swirl workflows never call a model"); }] }, maxCalls: 1 });
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });

  const seen = new Set(readCheckpoint(config, key)?.checkpoint.completedNodeIds ?? []);
  const onEvent = async (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeJsonAtomic(checkpointPath(config, key), { key, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
    for (const nodeId of event.checkpoint.completedNodeIds) {
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      if (STEPS[nodeId]) await onStepDone(nodeId, event.checkpoint);
    }
  };
  // Durable tool journal: a tool call that completed is recorded, so a resume replays its result
  // instead of calling the tool (Tirion, GitHub, SonarQube) a second time.
  const journal = {
    store: new FileOmegaDurableTaskJournalStore(join(config.journalDir, `${key.replaceAll(/[^\w-]/g, "_")}.json`)),
    runId: `swirl-${key}`
  };
  return new AgentWorkflowRunner({ runtime, agents: [], onEvent, journal });
}

/** Run a finding's workflow, or resume it from its saved checkpoint after a crash. */
export async function runFinding(config, findingsByKey, finding, { onStepDone }) {
  const workflow = findingWorkflow();
  const saved = readCheckpoint(config, finding.key);
  if (saved?.checkpoint.phase === "finished") {
    // Killed after the workflow finished but before the ledger caught up: nothing left to run.
    return { resumed: true, alreadyFinished: true, output: { status: "succeeded", output: finishedOutput(saved.checkpoint) } };
  }
  const runner = createRunner(config, findingsByKey, { key: finding.key, onStepDone });
  if (saved) {
    return { resumed: true, output: await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint }) };
  }
  return { resumed: false, output: await runner.run(workflow, { input: { key: finding.key } }) };
}

function finishedOutput(checkpoint) {
  const nodes = checkpoint.state?.nodes ?? {};
  return nodes.result?.content ?? nodes.open_pr?.content ?? null;
}

/** Which step a resumed finding will pick up at, for the log ("resumed at step=scan"). */
export function nextStepOf(config, key) {
  const saved = readCheckpoint(config, key);
  return saved?.checkpoint.nextNodeIds?.[0] ?? "fix";
}
