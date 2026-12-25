/**
 * An agent state's input too large for one message to its session is passed by reference:
 * - workflowAgentPromptWithinLimit keeps a prompt that fits as it is, and otherwise builds it again with the input replaced by
 *   `{ inputByReference: { nodeExecutionId, bytes, sha256, tool } }` and words that say how to read it; only a prompt still
 *   over the limit (its task, schemas or other fields are too large) fails invalid_input.
 * - A named agent's startup tool is queued with its prompt: the runtime also builds the prompt by reference
 *   (referenceFallback), and the host sends that one when the inline prompt does not fit with the tool.
 * - read_workflow_node_input (readWorkflowNodeInputFromTool) returns the input of the caller's own agent state as its
 *   canonical JSON text in pages that join back to the input, with the same bytes and sha256 as the reference.
 *
 * Run: node --test test/unit/workflow-agent-input-reference.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    WORKFLOW_AGENT_INPUT_WORDS, workflowAgentCyclePrompt, workflowAgentPrompt, workflowAgentPromptWithinLimit,
} from "../../dist/workflow/runtime.js";
import {
    READ_WORKFLOW_NODE_INPUT_TOOL, WORKFLOW_NODE_INPUT_PAGE_CHARS, readWorkflowNodeInputFromTool, workflowAgentInputReference,
} from "../../dist/workflow/agent-node-service.js";
import { canonicalJson } from "../../dist/workflow/json.js";
import { WORKFLOW_SESSION_MESSAGE_MAX_BYTES, workflowSessionMessageBytes } from "../../dist/workflow/session-message-size.js";
import { workflowAgentPromptSender, createWorkflowAgentNodeHost } from "../../dist/workflow/agent-host.js";

const MESSAGE = { clientMessageId: "wf:run-1:nx-2", sender: workflowAgentPromptSender("wf") };
const INVOCATION = {
    workflowSessionId: "wf", runId: "run-1", nodeExecutionId: "nx-2", stateId: "review", controllingSessionId: "parent",
    task: { source: "prompt", prompt: "Review input.diff." },
    input: { diff: "small" }, inputSchema: null, outputSchema: null, outcomes: ["done"], schemas: {}, deadlineAt: "2026-11-06T03:00:00.000Z",
};
// Over the limit, with text whose JSON escapes and non-ASCII characters make bytes differ from characters.
const BIG = { diff: "line \"quoted\" é😀\n".repeat(4_000), files: ["a.ts", "b.ts"] };

function sized(invocation, build = reference => workflowAgentPrompt({ ...invocation, ...(reference ? { inputReference: reference } : {}) })) {
    return workflowAgentPromptWithinLimit("The prompt of agent state review", invocation.nodeExecutionId, invocation.input, MESSAGE, build);
}

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

test("a prompt that fits one message keeps its input inline", () => {
    const result = sized(INVOCATION);
    assert.equal(result.inputReference, null);
    assert.equal(result.prompt, workflowAgentPrompt(INVOCATION));
    assert.deepEqual(JSON.parse(result.prompt.split("\n")[1]).input, INVOCATION.input);
});

test("an input too large for one message is passed by reference, and the prompt fits", () => {
    const invocation = { ...INVOCATION, input: BIG };
    assert.ok(workflowSessionMessageBytes(workflowAgentPrompt(invocation), MESSAGE) > WORKFLOW_SESSION_MESSAGE_MAX_BYTES, "inline it is over");
    const result = sized(invocation);
    assert.ok(!("tooLarge" in result), "the state does not fail");
    const text = canonicalJson(BIG);
    assert.deepEqual(result.inputReference, {
        nodeExecutionId: "nx-2", bytes: Buffer.byteLength(text, "utf8"), sha256: sha256(text), tool: READ_WORKFLOW_NODE_INPUT_TOOL,
    });
    assert.ok(workflowSessionMessageBytes(result.prompt, MESSAGE) <= WORKFLOW_SESSION_MESSAGE_MAX_BYTES);
    const lines = result.prompt.split("\n");
    assert.equal(lines.length, 4, "system line, one JSON line, the task line, the task");
    assert.deepEqual(JSON.parse(lines[1]).input, { inputByReference: result.inputReference });
    assert.ok(lines[0].includes(WORKFLOW_AGENT_INPUT_WORDS + " "), "the input words stay");
    assert.ok(lines[0].includes(`${READ_WORKFLOW_NODE_INPUT_TOOL} tool (node_execution_id nx-2;`));
    assert.ok(lines[0].includes(`sha256 ${result.inputReference.sha256}`));
    assert.ok(lines[0].endsWith("]"));
    assert.equal(lines[3], "Review input.diff.");
});

test("a later cycle's prompt passes a large input by reference too", () => {
    const cycle = { cycle: 2, previous: { outcome: "done", resultKind: "business", output: { ok: true }, error: null },
        variables: { topic: "x" }, changedVariables: [] };
    const invocation = { ...INVOCATION, input: BIG };
    const result = sized(invocation, reference => workflowAgentCyclePrompt({ ...invocation, ...cycle, ...(reference ? { inputReference: reference } : {}) }));
    assert.ok(result.inputReference);
    const json = JSON.parse(result.prompt.split("\n")[1]);
    assert.deepEqual(json.input, { inputByReference: result.inputReference });
    assert.deepEqual(json.previousResult, cycle.previous);
    assert.ok(result.prompt.split("\n")[0].includes(READ_WORKFLOW_NODE_INPUT_TOOL));
});

test("a prompt still over the limit with its input by reference fails invalid_input's words", () => {
    const invocation = { ...INVOCATION, input: BIG, task: { source: "prompt", prompt: "x".repeat(WORKFLOW_SESSION_MESSAGE_MAX_BYTES) } };
    const result = sized(invocation);
    assert.ok("tooLarge" in result);
    assert.equal(result.tooLarge.limit, WORKFLOW_SESSION_MESSAGE_MAX_BYTES);
    assert.ok(result.tooLarge.bytes > WORKFLOW_SESSION_MESSAGE_MAX_BYTES);
    assert.match(result.tooLarge.message,
        /^The prompt of agent state review, with its input passed by reference, is \d+ bytes, over the 61440-byte limit of one message/);
});

test("a named agent whose startup tool pushes an inline prompt over the limit gets its input by reference, and the reference is recorded", async () => {
    const task = { source: "agent", name: "starter", package: null, version: null };
    const base = { ...INVOCATION, task, input: { diff: "" } };
    // An input whose inline prompt is 5 bytes under the limit without the startup tool, and over it with the tool.
    const pad = WORKFLOW_SESSION_MESSAGE_MAX_BYTES - 5 - workflowSessionMessageBytes(workflowAgentPrompt(base), MESSAGE);
    const invocation = { ...base, input: { diff: "x".repeat(pad) } };
    const withTool = { ...MESSAGE, requiredTool: "startup_lookup" };
    assert.equal(workflowSessionMessageBytes(workflowAgentPrompt(invocation), MESSAGE), WORKFLOW_SESSION_MESSAGE_MAX_BYTES - 5);
    assert.ok(workflowSessionMessageBytes(workflowAgentPrompt(invocation), withTool) > WORKFLOW_SESSION_MESSAGE_MAX_BYTES);

    const result = workflowAgentPromptWithinLimit("The prompt of agent state review", "nx-2", invocation.input, MESSAGE,
        reference => workflowAgentPrompt({ ...invocation, ...(reference ? { inputReference: reference } : {}) }), { referenceFallback: true });
    assert.equal(result.inputReference, null, "inline it fits as the runtime measures it");
    assert.equal(result.prompt, workflowAgentPrompt(invocation));
    assert.deepEqual(result.byReference.inputReference, workflowAgentInputReference("nx-2", invocation.input));
    assert.equal(result.byReference.prompt, workflowAgentPrompt({ ...invocation, inputReference: result.byReference.inputReference }));
    // Without referenceFallback (an inline prompt task) nothing more is built.
    assert.equal(sized(invocation).byReference, undefined);

    const created = [];
    const sessions = { P: { parentSessionId: null, owner: null }, wf: { parentSessionId: "P", sessionKind: "workflow" } };
    const host = createWorkflowAgentNodeHost({
        getSession: async id => sessions[id] ?? null,
        resolveAgent: async name => (name === "starter" ? { name, tools: ["startup_lookup"], initialRequiredTool: "startup_lookup" } : null),
        createChild: async spec => { created.push(spec); },
    });
    const spawned = await host.spawn({
        childSessionId: "agent-1", workflowSessionId: "wf", controllingSessionId: "P", runId: "run-1", nodeExecutionId: "nx-2", stateId: "review",
        task, deadlineAt: INVOCATION.deadlineAt, clientMessageId: MESSAGE.clientMessageId,
        prompt: result.prompt, promptByReference: result.byReference.prompt,
    });
    assert.deepEqual(spawned, { spawned: true, inputByReference: true });
    assert.equal(created.length, 1);
    assert.equal(created[0].prompt, result.byReference.prompt);
    assert.ok(workflowSessionMessageBytes(created[0].prompt, withTool) <= WORKFLOW_SESSION_MESSAGE_MAX_BYTES);
    assert.deepEqual(JSON.parse(created[0].prompt.split("\n")[1]).input, { inputByReference: result.byReference.inputReference });
});

test("a named agent's later cycle that fits inline only without its startup tool is sent inline to the session that took its turn", async () => {
    const task = { source: "agent", name: "starter", package: null, version: null };
    const cycleOf = variables => ({ cycle: 2, previous: { outcome: "done", resultKind: "business", output: { ok: true }, error: null },
        variables, changedVariables: ["notes"] });
    const invocation = { ...INVOCATION, task, input: {} };
    const build = variables => reference => workflowAgentCyclePrompt({ ...invocation, ...cycleOf(variables), ...(reference ? { inputReference: reference } : {}) });
    // Variables that make the cycle's inline prompt 5 bytes under the limit; its prompt by reference is larger (the input is empty).
    const pad = WORKFLOW_SESSION_MESSAGE_MAX_BYTES - 5 - workflowSessionMessageBytes(build({ notes: "" })(null), MESSAGE);
    const variables = { notes: "x".repeat(pad) };
    const withTool = { ...MESSAGE, requiredTool: "startup_lookup" };
    const result = workflowAgentPromptWithinLimit("The prompt of agent state review", "nx-2", invocation.input, MESSAGE, build(variables),
        { referenceFallback: true });
    assert.equal(workflowSessionMessageBytes(result.prompt, MESSAGE), WORKFLOW_SESSION_MESSAGE_MAX_BYTES - 5);
    assert.ok(workflowSessionMessageBytes(result.prompt, withTool) > WORKFLOW_SESSION_MESSAGE_MAX_BYTES);
    assert.ok(workflowSessionMessageBytes(result.byReference.prompt, MESSAGE) > WORKFLOW_SESSION_MESSAGE_MAX_BYTES);

    const spawnOnce = async sessionTurnRan => {
        const created = [];
        const sessions = { P: { parentSessionId: null, owner: null }, wf: { parentSessionId: "P", sessionKind: "workflow" },
            "agent-1": { parentSessionId: "wf", turnHigh: 0 } };
        const host = createWorkflowAgentNodeHost({
            getSession: async id => sessions[id] ?? null,
            resolveAgent: async name => (name === "starter" ? { name, tools: ["startup_lookup"], initialRequiredTool: "startup_lookup" } : null),
            createChild: async spec => { created.push(spec); },
        });
        const spawned = await host.spawn({
            childSessionId: "agent-1", workflowSessionId: "wf", controllingSessionId: "P", runId: "run-1", nodeExecutionId: "nx-2", stateId: "review",
            task, deadlineAt: INVOCATION.deadlineAt, clientMessageId: MESSAGE.clientMessageId,
            prompt: result.prompt, promptByReference: result.byReference.prompt, ...(sessionTurnRan ? { sessionTurnRan: true } : {}),
        });
        return { spawned, created };
    };
    // The session continues after a visit whose agent reported; and after one whose turn ran with no report.
    for (const sessionTurnRan of [true, false]) {
        const { spawned, created } = await spawnOnce(sessionTurnRan);
        assert.deepEqual(spawned, { spawned: true });
        assert.equal(created.length, 1);
        assert.equal(created[0].prompt, result.prompt);
        assert.equal(created[0].initialRequiredTool, undefined);
    }
});

function fakeStore({ input = BIG, child = "agent-1", nodeType = "agent" } = {}) {
    const invocation = { nodeExecutionId: "nx-2", childSessionId: child };
    return {
        async readAgentInvocation(id) { return id === "nx-2" ? invocation : null; },
        async readAgentInvocationByChild(session) { return session === child ? invocation : null; },
        async readNodeExecution(id) { return id === "nx-2" ? { nodeExecutionId: "nx-2", nodeType, input } : null; },
    };
}

async function readAll(context, args = {}) {
    const pages = [];
    let offset = 0;
    for (;;) {
        const page = JSON.parse(await readWorkflowNodeInputFromTool({ node_execution_id: "nx-2", ...args, offset }, context));
        assert.equal(page.ok, true, JSON.stringify(page));
        pages.push(page);
        if (page.nextOffset === null) return pages;
        assert.ok(page.nextOffset > offset);
        offset = page.nextOffset;
    }
}

test("read_workflow_node_input pages the caller's own input back, with the reference's bytes and sha256", async () => {
    const context = { callerSessionId: "agent-1", store: fakeStore() };
    const pages = await readAll(context);
    assert.ok(pages.length > 1, "more than one page");
    assert.ok(pages.every(page => page.text.length <= WORKFLOW_NODE_INPUT_PAGE_CHARS));
    const text = pages.map(page => page.text).join("");
    assert.deepEqual(JSON.parse(text), BIG);
    const reference = workflowAgentInputReference("nx-2", BIG);
    assert.equal(pages[0].bytes, reference.bytes);
    assert.equal(pages[0].sha256, reference.sha256);
    assert.equal(sha256(text), reference.sha256);
    assert.equal(pages[0].totalChars, text.length);
    // Without node_execution_id: the turn's visit, else the caller's own agent state.
    const byTurn = JSON.parse(await readWorkflowNodeInputFromTool({}, { ...context, turnVisit: "nx-2" }));
    const byChild = JSON.parse(await readWorkflowNodeInputFromTool({}, context));
    assert.equal(byTurn.text, pages[0].text);
    assert.equal(byChild.text, pages[0].text);
});

test("a page never splits a surrogate pair", async () => {
    const input = { s: "😀".repeat(50) };
    const context = { callerSessionId: "agent-1", store: fakeStore({ input }) };
    const pages = await readAll(context, { max_chars: 8 });
    for (const page of pages) assert.equal(Buffer.from(page.text, "utf8").toString("utf8"), page.text, "well-formed text");
    assert.deepEqual(JSON.parse(pages.map(page => page.text).join("")), input);
});

test("read_workflow_node_input reads only the caller's own agent state and refuses bad arguments", async () => {
    const failure = async (args, context) => JSON.parse(await readWorkflowNodeInputFromTool(args, context)).error.code;
    assert.equal(await failure({ node_execution_id: "nx-2" }, { callerSessionId: "agent-2", store: fakeStore() }), "AGENT_NODE_NOT_FOUND");
    assert.equal(await failure({}, { callerSessionId: "agent-2", store: fakeStore() }), "AGENT_NODE_NOT_FOUND");
    assert.equal(await failure({ node_execution_id: "nx-9" }, { callerSessionId: "agent-1", store: fakeStore() }), "AGENT_NODE_NOT_FOUND");
    assert.equal(await failure({}, { callerSessionId: "agent-1", store: fakeStore({ nodeType: "script" }) }), "AGENT_NODE_NOT_FOUND");
    const own = { callerSessionId: "agent-1", store: fakeStore({ input: { a: 1 } }) };
    assert.equal(await failure({ offset: 99 }, own), "WORKFLOW_COMMAND_INVALID");
    assert.equal(await failure({ offset: -1 }, own), "WORKFLOW_COMMAND_INVALID");
    assert.equal(await failure({ max_chars: 0 }, own), "WORKFLOW_COMMAND_INVALID");
    assert.equal(await failure({ max_chars: WORKFLOW_NODE_INPUT_PAGE_CHARS + 1 }, own), "WORKFLOW_COMMAND_INVALID");
    assert.equal(await failure({ node_execution_id: 7 }, own), "WORKFLOW_COMMAND_INVALID");
    const whole = JSON.parse(await readWorkflowNodeInputFromTool({}, own));
    assert.deepEqual({ text: whole.text, nextOffset: whole.nextOffset }, { text: "{\"a\":1}", nextOffset: null });
});
