/**
 * limits.resetAt (gap P4, a run that never ends): a looping Workflow names the wait states where its count of visits
 * starts again, so limits.maxNodeExecutions bounds one round instead of the whole run.
 *
 * - The compiler accepts only distinct outer-graph wait states, and stores the field only when it is set (an IR without
 *   it, and its hash, are as before); a stored IR reads it back and refuses a bad one.
 * - The live controller, driven against a fake store and context (no database, as workflow-idle-wake-can): without
 *   resetAt a loop still ends at its limit; with it, the same loop runs through many rounds and continue-as-new; a round
 *   longer than the limit still fails, with a message that says the count restarted; and the visit numbers of branches
 *   that ended are dropped at the reset, so the state carried by continue-as-new does not grow.
 *
 * Run: node --test test/unit/workflow-reset-at.test.mjs (after npm run build)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow, parseWorkflowIr } from "../../dist/workflow/compiler.js";
import { workflowController, WORKFLOW_COMMAND_POLL_MS, WORKFLOW_CONTROLLER_VERSION } from "../../dist/workflow/runtime.js";

const loopYaml = (limits, extra = "") => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: monitor, version: "1.0.0" }
initial: check
initialInput: { rounds: 0 }
limits: ${limits}
states:
  check:
    type: script
    source: |
      await setResult("again", { rounds: context.input.rounds + 1 });
    transition: { next: { again: pause, failure: failed } }
  pause:
    type: wait
    seconds: 3600
    transition: { next: { elapsed: check, failure: failed } }
${extra}  failed: { type: terminal, outcome: failed, output: "\${runtime.error}" }
`;

const errors = result => result.diagnostics.filter(item => item.severity === "error").map(item => `${item.code} ${item.path}`);

test("compile: limits.resetAt names outer wait states and is stored only when set", () => {
    const plain = compileWorkflow(loopYaml("{ maxNodeExecutions: 50 }"));
    assert.ok(plain.valid, JSON.stringify(plain.diagnostics));
    assert.deepEqual(plain.ir.limits, { maxNodeExecutions: 50 });

    const reset = compileWorkflow(loopYaml("{ maxNodeExecutions: 50, resetAt: [pause] }"));
    assert.ok(reset.valid, JSON.stringify(reset.diagnostics));
    assert.deepEqual(reset.ir.limits, { maxNodeExecutions: 50, resetAt: ["pause"] });
    assert.notEqual(reset.irSha256, plain.irSha256);
    assert.deepEqual(parseWorkflowIr(JSON.parse(JSON.stringify(reset.ir))).limits, { maxNodeExecutions: 50, resetAt: ["pause"] });
    assert.deepEqual(parseWorkflowIr(JSON.parse(JSON.stringify(plain.ir))).limits, { maxNodeExecutions: 50 });
});

test("compile: limits.resetAt refuses what is not a distinct wait state outside a parallel body", () => {
    const body = `  fan:
    type: parallel
    forEach: "\${input.items}"
    body:
      initial: hold
      states:
        hold: { type: wait, seconds: 1, transition: { next: { elapsed: leave } } }
        leave: { type: terminal, outcome: succeeded }
    transition: { next: { joined: check, blocked: failed, failure: failed } }
`;
    for (const [limits, path] of [
        ["{ resetAt: [] }", "limits.resetAt"],
        ["{ resetAt: pause }", "limits.resetAt"],
        ["{ resetAt: [pause, pause] }", "limits.resetAt"],
        ["{ resetAt: [missing] }", "limits.resetAt[0]"],
        ["{ resetAt: [pause, check] }", "limits.resetAt[1]"],
        ["{ resetAt: [hold] }", "limits.resetAt[0]"],
    ]) {
        const result = compileWorkflow(loopYaml(limits, body));
        assert.equal(result.valid, false, limits);
        assert.deepEqual(errors(result), [`WORKFLOW_FIELD_INVALID ${path}`], limits);
    }
    const ir = JSON.parse(JSON.stringify(compileWorkflow(loopYaml("{ resetAt: [pause] }")).ir));
    ir.limits.resetAt = ["check"];
    assert.throws(() => parseWorkflowIr(ir), /stored IR resetAt is invalid/);
});

// ── The controller against a fake store ──

const NOW = 1_794_000_000_000;
const RUN = "run-1";
const START = { v: 1, workflowSessionId: "wf-1", runId: RUN };
const planOf = (maxNodeExecutions, reset) => ({
    name: "monitor", version: "1.0.0", initial: "check", maxNodeExecutions, wakeBackstopMs: 30_000, catchAll: null,
    nodes: {
        check: { type: "script", next: { again: "pause", stop: "done" } },
        pause: { type: "wait", next: { elapsed: "check" } },
        done: { type: "terminal", next: {} },
    },
    ...(reset ? { reset: { at: ["pause"], maxNodeExecutions } } : {}),
});

/**
 * Run the live controller until it returns, following each continue-as-new with a new execution of the same store.
 * `check` answers `stop` at its visit `rounds`, else `again`; every wait is due at once.
 */
function run(plan, { rounds, input = START }) {
    const activities = [];
    const nodeOf = new Map();
    let checks = 0;
    let next = 0;
    const cans = [];
    const ctx = {
        instanceId: "session-wf-1",
        setCustomStatus() {}, traceInfo() {}, traceWarn() {}, traceError() {}, traceDebug() {},
        utcNow: () => ({ kind: "now" }),
        scheduleTimer: ms => ({ kind: "timer", ms }),
        dequeueEvent: queue => ({ kind: "dequeue", queue }),
        race: (left, right) => ({ kind: "race", left, right }),
        continueAsNewVersioned: (canInput, version) => ({ kind: "can", input: canInput, version }),
        startOrchestrationVersioned: () => ({ kind: "start" }),
        scheduleActivityTyped: (name, activityInput) => ({ kind: "activity", name, input: activityInput,
            withTag(tag) { return { kind: "activity", name, input: activityInput, tag }; } }),
    };
    const answer = task => {
        switch (task.kind) {
            case "now": return NOW;
            case "timer": case "start": return undefined;
            case "race":
                assert.equal(task.right.ms, WORKFLOW_COMMAND_POLL_MS, "the loop never waits idle: every result is ready");
                return { index: 1 };
            case "activity": {
                const name = task.name.split(".").at(-1);
                activities.push({ name, input: task.input });
                switch (name) {
                    case "begin": return { status: "running", irSha256: "sha-1", initial: plan.initial, outcome: null };
                    case "plan": return plan;
                    case "enter": {
                        const id = `nx-${(next += 1).toString(16)}`;
                        nodeOf.set(id, task.input.nodeId);
                        if (task.input.nodeId === "done") return { admitted: true, nodeExecutionId: id, state: "completed" };
                        if (task.input.nodeId === "check") checks += 1;
                        return { admitted: true, nodeExecutionId: id, state: "pending", deadlineMs: task.input.nodeId === "pause" ? NOW : null };
                    }
                    case "elapse": return { notDue: [] };
                    case "collect": return { collected: task.input.nodeExecutionIds.map(id => ({
                        nodeExecutionId: id, resultKind: "business",
                        outcome: nodeOf.get(id) === "pause" ? "elapsed" : checks >= rounds ? "stop" : "again",
                    })) };
                    case "finish": return task.input.failure
                        ? { runId: RUN, status: "failed", outcome: null }
                        : { runId: RUN, status: "completed", outcome: "succeeded" };
                    default: return null;
                }
            }
            default: throw new Error(`unexpected task ${JSON.stringify(task)}`);
        }
    };
    let current = input;
    for (let execution = 0; execution < 1_000; execution += 1) {
        const gen = workflowController(ctx, current, WORKFLOW_CONTROLLER_VERSION);
        let value;
        let can = null;
        for (;;) {
            const yielded = gen.next(value);
            if (yielded.done) {
                const failure = activities.find(item => item.name === "finish" && item.input.failure)?.input.failure ?? null;
                return { result: yielded.value, failure, cans, enters: activities.filter(item => item.name === "enter").length };
            }
            if (yielded.value?.kind === "can") { can = yielded.value; break; }
            value = answer(yielded.value);
        }
        cans.push(can.input.state);
        current = can.input;
    }
    throw new Error("the run did not end");
}

test("controller: without resetAt a loop still ends at limits.maxNodeExecutions", () => {
    const ended = run(planOf(9, false), { rounds: 100 });
    assert.equal(ended.result.status, "failed");
    assert.equal(ended.enters, 9);
    assert.deepEqual(ended.failure, { nodeId: "pause", nodeExecutionId: null, code: "limit_exceeded",
        message: "The run reached its limit of 9 node executions." });
});

test("controller: with resetAt the same loop runs on through many rounds and continue-as-new", () => {
    const ended = run(planOf(9, true), { rounds: 400 });
    assert.equal(ended.failure, null);
    assert.deepEqual(ended.result, { runId: RUN, status: "completed", outcome: "succeeded" });
    assert.equal(ended.enters, 400 * 2);
    assert.ok(ended.cans.length >= 20, `continued as new ${ended.cans.length} times`);
    // The count carried by continue-as-new keeps the total and where the last round began.
    for (const state of ended.cans) assert.ok(state.steps - state.resetSteps <= 2, JSON.stringify(state));
});

test("controller: with resetAt a round longer than the limit still fails, and says the count restarted", () => {
    // A round is two visits (pause, check): a limit of 2 leaves no room for the next pause; 3 does.
    const short = run(planOf(2, true), { rounds: 100 });
    assert.equal(short.result.status, "failed");
    assert.deepEqual(short.failure, { nodeId: "pause", nodeExecutionId: null, code: "limit_exceeded",
        message: "The run reached its limit of 2 node executions since it last entered a limits.resetAt wait." });
    assert.equal(run(planOf(3, true), { rounds: 100 }).failure, null);
});

test("controller: a reset drops the visit numbers of branches that ended", () => {
    const state = {
        irSha256: "sha-1", steps: 40, catchAllEntered: false,
        ordinals: { "root/check": 10, "root/pause": 9, "nx-a1#0/classify": 3, "nx-a1#1/classify": 2, "nx-b2#0/record": 1 },
        cursors: [{ scopeId: "root", nodeId: "check", predecessorId: "nx-99", arrivalRoute: "elapsed", pending: null, deadlineMs: null }],
    };
    const ended = run(planOf(1_000, true), { rounds: 30, input: { ...START, state } });
    assert.equal(ended.failure, null);
    const after = ended.cans[0];
    assert.deepEqual(Object.keys(after.ordinals).sort(), ["root/check", "root/pause"]);
    assert.ok(after.steps > 40 && after.resetSteps >= 40, JSON.stringify(after));

    // Without resetAt nothing is dropped and nothing new is carried.
    const plain = run(planOf(1_000, false), { rounds: 30, input: { ...START, state } });
    assert.ok(Object.hasOwn(plain.cans[0].ordinals, "nx-a1#0/classify"));
    assert.equal(plain.cans[0].resetSteps, undefined);
});
