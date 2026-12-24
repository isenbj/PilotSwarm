/**
 * The CLI's built-in `create` tool and a file whose folder does not exist, through the real Copilot runtime (scripted local
 * inference, no database).
 *
 * The runtime's `create` refuses such a file ("Parent directory ... does not exist. You need to create it before creating
 * the file."), so a model that wrote into a new folder made it with a shell command and sent every file again. The pre-tool
 * hook (session-manager.ts withCreateParentFolders) makes the missing folder first: two parallel create calls into one new
 * nested folder both succeed. Base Agent V1 and V2 (native tasks), both SDK versions, and a Workflow script's own call.
 *
 * Run: npx vitest run test/local/create-parent-folders-cli.test.js
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { captureWorkflowTools } from "../../src/workflow/tool-policy.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";

// A Claude model: the runtime gives GPT models apply_patch instead of create.
const MODEL = "claude-opus-5.5";
const owner = { provider: "test", subject: "create-parent-folders-cli", email: null, displayName: null };

/** A session manager whose scripted model makes `calls` once, then answers; `run` gets it, and every request is counted. */
async function withManager({ native = false, calls = [] }, home, run) {
    const states = new Map();
    const catalog = {
        getSession: async sessionId => ({ sessionId, owner, isSystem: false, parentSessionId: null, rootSessionId: sessionId }),
        getUserRole: async () => ({ role: "user", seenAt: new Date() }),
        recordEvents: async () => {},
        getSessionCapabilities: async id => structuredClone(states.get(id) ?? { revision: 0, selections: [] }),
        saveSessionCapabilities: async (id, expected, next) => {
            if ((states.get(id)?.revision ?? 0) !== expected) return false;
            states.set(id, structuredClone(next));
            return true;
        },
    };
    let called = false;
    const server = await createNativeCopilotProvider(() => {
        if (called) return { content: "Done." };
        called = true;
        return { tools: calls };
    });
    const registry = new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: [MODEL] }] });
    const policy = await createFeaturePolicy();
    const manager = new SessionManager(undefined, null, { nativeSubagents: native ? "sync" : "off", modelProviders: registry, turnTimeoutMs: 30_000 },
        join(home, "session-state"));
    manager.setFeatureFlagCache(policy.cache);
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    try {
        return await run(manager, server);
    } finally {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
    }
}

/** One turn of a new session whose scripted model makes `calls`; the results of its create calls. */
function runTurn({ native, config = {} }, home, calls) {
    return withManager({ native, calls }, home, async manager => {
        const events = [];
        const managed = await manager.getOrCreate(randomUUID(), { model: `fixture:${MODEL}`, workingDirectory: home, ...config }, { turnIndex: 0 });
        await managed.runTurn("write the notes", { onEvent: event => events.push(event) });
        return {
            policy: managed.config.baseAgentPolicy?.version, events,
            created: events.filter(event => event.eventType === "tool.execution_complete" && event.data?.toolName === "create"),
        };
    });
}

async function withHome(run) {
    const home = mkdtempSync(join(tmpdir(), "ps-create-parent-cli-"));
    try {
        await run(home);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

const CASES = [
    { title: "Base V1", native: false, version: "v1" },
    { title: "Base V2", native: true, version: "v2" },
    { title: "Base V1 on SDK 2", native: false, version: "v1", config: { copilotSdkVersion: "v2" } },
];

describe("the CLI's create tool makes a missing parent folder", () => {
    for (const { title, native, version, config } of CASES) {
        it(`${title}: two parallel create calls into one new nested folder both succeed`, { timeout: 90_000 }, () => withHome(async home => {
            const folder = join(home, "notes", "lessons");
            const files = ["one.md", "two.md"].map(name => join(folder, name));
            const { policy, created } = await runTurn({ native, config }, home,
                files.map((path, index) => ({ name: "create", args: { path, file_text: `note ${index + 1}` } })));
            expect(policy).toBe(version);
            expect(created).toHaveLength(2);
            for (const event of created) {
                expect(event.data.success, JSON.stringify(event.data)).toBe(true);
                expect(JSON.stringify(event.data)).not.toContain("Parent directory");
            }
            expect(files.map(file => readFileSync(file, "utf8"))).toEqual(["note 1", "note 2"]);
        }));
    }

    for (const copilotSdkVersion of ["v1", "v2"]) {
        it(`a Workflow script's create call on SDK ${copilotSdkVersion} makes the folder, with no model call`, { timeout: 90_000 }, () => withHome(home =>
            withManager({}, home, async (manager, server) => {
                const config = { model: `fixture:${MODEL}`, workingDirectory: home, copilotSdkVersion };
                const parent = await manager.getOrCreate("parent", config, { turnIndex: 0 });
                const native = parent.getWorkflowToolSession();
                await native.rpc.tools.initializeAndValidate();
                const { tools } = await native.rpc.tools.getCurrentMetadata();
                const grants = captureWorkflowTools(tools.filter(tool => tool.name === "create"));
                // The authority check reads a stored parent; this test is about the tool call only.
                manager.authorizeWorkflowTools = async () => {};
                const executor = await manager.openWorkflowToolExecutor("workflow", { config, tools: grants, excludedTools: [], capabilities: { revision: 0, selections: [] } }, 1, {
                    invocation: { kind: "script", workflowSessionId: "workflow", runId: "run", nodeExecutionId: "node", stateId: "write" },
                });
                const file = join(home, "reports", "week-1", "one.md");
                try {
                    await executor.call("create", { path: file, file_text: "note" });
                } finally {
                    await executor.close();
                }
                expect(readFileSync(file, "utf8")).toBe("note");
                expect(server.requests).toHaveLength(0);
            })));
    }

    it("a session whose tool list leaves create out writes no file", { timeout: 90_000 }, () => withHome(async home => {
        const file = join(home, "notes", "one.md");
        const { created } = await runTurn({ config: { excludedTools: ["create"] } }, home, [{ name: "create", args: { path: file, file_text: "note" } }]);
        expect(created).toHaveLength(1);
        expect(created[0].data.success).toBe(false);
        expect(JSON.stringify(created[0].data)).toContain("Tool 'create' does not exist.");
        // The runtime runs the pre-tool hook before it looks the tool up, so an empty folder can stay behind.
        expect(existsSync(file)).toBe(false);
    }));
});
