/**
 * A later visit of an agent state with `session: continue` gets the run's variables and the previous visit's result in
 * its prompt. A small input can therefore make a prompt that is larger than a session takes in one message: the visit
 * fails invalid_input, and nothing is sent.
 *
 * The real spawn activity runs over a fake store; no PostgreSQL is needed.
 *
 * Run: node --test test/unit/workflow-agent-continued-prompt-size.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import { workflowAgentSessionId } from "../../dist/workflow/agent-ids.js";
import { WORKFLOW_SESSION_MESSAGE_MAX_BYTES } from "../../dist/workflow/session-message-size.js";

const RUN = { runId: "run-1", workflowSessionId: "W", revision: 1, irSha256: "sha", mode: "live", status: "running", agentModels: null };
const SESSION = workflowAgentSessionId(RUN.runId, "review");
const { ir } = compileWorkflow(`
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: continued, version: "1.0.0" }
initial: review
states:
  review: { type: agent, session: continue, invoke: { prompt: "Review it." }, outputSchema: { type: object }, timeoutSeconds: 3600, transition: { next: { completed: done } } }
  done: { type: terminal, outcome: succeeded }
`);

/** The second visit of the state, with input { n: 1 }, after a first visit that returned `previous`: what was sent and decided. */
async function secondVisit({ previous, variables = {} }) {
    const sent = [];
    const decided = [];
    const node = { nodeExecutionId: "nx-2", runId: RUN.runId, nodeId: "review", ordinal: 2, state: "pending", input: { n: 1 }, kvRevision: 1 };
    const first = { ...node, nodeExecutionId: "nx-1", ordinal: 1, state: "completed", outcome: "completed", resultKind: "business", hasOutput: true, output: previous };
    const invocation = { nodeExecutionId: "nx-2", childSessionId: SESSION, workflowSessionId: "W", controllingSessionId: "P", runId: RUN.runId,
        task: { source: "prompt", prompt: "Review it." }, outcomes: ["completed"], deadlineAt: new Date("2030-01-01T00:00:00.000Z") };
    const store = {
        readRun: async () => RUN,
        readRevisionIr: async () => ir,
        readNodeExecution: async id => id === "nx-1" ? first : node,
        beginAgentSpawn: async () => ({ action: "spawn", node, invocation }),
        readAgentVisitsBefore: async () => ({ count: 1, previous: { nodeExecutionId: "nx-1", childSessionId: SESSION } }),
        countReusedAgentVisits: async () => 0,
        readKv: async () => variables,
        isSessionDeleted: async () => false,
        readSessionEndMark: async () => null,
        listOwedAgentInvocations: async () => [],
        readAgentInvocationByChild: async () => null,
        completeNode: async (_id, result) => {
            decided.push({ outcome: result.outcome, winner: result.winner, error: JSON.parse(result.valueText) });
            return { node: { ...node, outcome: result.outcome }, won: true };
        },
        recordAgentSpawned: async () => ({ recorded: true, node }),
    };
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, run) => activities.set(name, run), registerOrchestrationVersioned: () => {} }, {
        store, catalog: {}, enabled: () => true, resolveToolBinding: async () => null, openToolExecutor: async () => { throw new Error("no tools"); },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
        agentNodes: { spawn: async request => { sent.push(request.prompt); return { spawned: true }; } },
    });
    await activities.get(WORKFLOW_ACTIVITIES.spawnAgent)(
        { getClient: () => ({ getStatus: async () => ({ status: "Running" }), enqueueEvent: async () => {} }), traceInfo() {}, traceWarn() {} },
        { runId: RUN.runId, nodeExecutionId: "nx-2", controllerInstanceId: "controller" });
    return { sent, decided };
}

test("a continued visit whose small input fits is sent, with the variables and the previous result in its prompt", async () => {
    const { sent, decided } = await secondVisit({ previous: { note: "earlier-result" }, variables: { shared: "a-variable" } });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /earlier-result/);
    assert.match(sent[0], /a-variable/);
    assert.deepEqual(decided, []);
});

for (const [label, visit] of [
    ["previous result", { previous: { note: "x".repeat(70_000) } }],
    ["variables", { previous: null, variables: { shared: "x".repeat(70_000) } }],
]) {
    test(`a continued visit that is too large because of the ${label} fails invalid_input, and nothing is sent`, async () => {
        const { sent, decided } = await secondVisit(visit);
        assert.deepEqual(sent, []);
        assert.equal(decided.length, 1);
        assert.equal(decided[0].outcome, "invalid_input");
        assert.equal(decided[0].winner, "controller");
        assert.equal(decided[0].error.details.limit, WORKFLOW_SESSION_MESSAGE_MAX_BYTES);
        assert.ok(decided[0].error.details.bytes > 70_000);
        assert.match(decided[0].error.message, /^The prompt of agent state review is \d+ bytes, over the 61440-byte limit/);
    });
}
