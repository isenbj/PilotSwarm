/**
 * limits.resetAt (gap P4, a run that never ends) on the real durable runtime (duroxide PostgreSQL provider) and the real
 * PostgreSQL store, with the production activity and orchestration registrations: a loop whose rounds pass a reset wait
 * runs past limits.maxNodeExecutions, through continue-as-new, while the same loop without it still ends at the limit.
 *
 * No model runs.
 */
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createWorkflow } from "../../src/workflow/service.ts";
import { registerWorkflow } from "../../src/workflow/runtime.ts";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = testTime.ms(120_000);
const ACTOR = { kind: "system", name: "workflow-reset-at-test" };

/** Rounds of check (a script that counts) and a one-second pause, until `rounds`; 2 visits a round, 2 more to end. */
const loop = (limits, rounds) => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: reset-loop, version: "1.0.0" }
initial: check
initialInput: { rounds: 0 }
limits: ${limits}
states:
  check:
    type: script
    source: |
      const rounds = context.input.rounds + 1;
      await setResult(rounds >= ${rounds} ? "stop" : "again", { rounds });
    transition: { next: { again: pause, stop: done } }
  pause:
    type: wait
    seconds: 1
    input: { rounds: "\${input.rounds}" }
    transition: { next: { elapsed: check } }
  done: { type: terminal, outcome: succeeded, output: "\${input}" }
`;

async function harness(env) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const store = catalog.workflowStore();
    const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: "error", workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] } });
    registerWorkflow(runtime, {
        store, catalog,
        enabled: () => true,
        resolveToolBinding: async () => null,
        openToolExecutor: async () => { throw new Error("These workflows call no tools."); },
        authorizeParentNotification: async () => false,
        notifyParent: async () => { throw new Error("These workflows have no parent."); },
        deleteSession: async (sessionId) => catalog.softDeleteSession(sessionId),
        wakeBackstopMs: 500,
    });
    await runtime.start();
    return {
        store,
        host: { catalog, store, duroxideClient: client },
        async stop() { await runtime.shutdown(100); await catalog.close(); },
    };
}

async function finished(h, runId) {
    const deadline = Date.now() + testTime.ms(90_000);
    while (Date.now() < deadline) {
        const run = await h.store.readRun(runId);
        if (run && ["completed", "failed", "cancelled"].includes(run.status)) return run;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`run ${runId} did not finish`);
}

async function start(h, yaml) {
    const created = await createWorkflow(h.host, { workflowSessionId: randomUUID(), parentSessionId: null, yaml,
        actor: ACTOR, operationId: "start", start: { inputs: {} } });
    return finished(h, created.receipt.run.runId);
}

describe("limits.resetAt on the real runtime", () => {
    it("a loop that passes its reset wait runs past maxNodeExecutions; without resetAt it ends at the limit", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            // 6 rounds are 12 visits and the terminal: three times the limit of 4, which one round (pause, check) fits.
            const reset = await start(h, loop("{ maxNodeExecutions: 4, resetAt: [pause] }", 6));
            expect(reset.status, JSON.stringify(reset)).toBe("completed");
            expect(reset.terminalOutcome).toBe("succeeded");
            const visits = await h.store.listNodeExecutions(reset.runId, 100);
            expect(visits.length).toBe(12);
            expect(visits.filter(visit => visit.nodeId === "pause").length).toBe(5);

            const plain = await start(h, loop("{ maxNodeExecutions: 4 }", 6));
            expect(plain.status, JSON.stringify(plain)).toBe("failed");
            expect(plain.terminalError).toMatchObject({ code: "limit_exceeded", message: "The run reached its limit of 4 node executions." });
            expect((await h.store.listNodeExecutions(plain.runId, 100)).length).toBe(4);
        } finally { await h.stop(); }
    });
});
