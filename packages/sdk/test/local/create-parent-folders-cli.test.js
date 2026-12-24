/**
 * The CLI's built-in `create` tool and a file whose folder does not exist, through the real Copilot runtime (scripted local
 * inference, no database).
 *
 * The bundled runtime's `create` refuses such a file ("Parent directory ... does not exist. You need to create it before
 * creating the file."), so a model that wrote into a new folder made it with a shell command and sent every file again.
 * The pre-tool hook (session-manager.ts withCreateParentFolders) makes the missing folder first: two parallel create calls
 * into one new nested folder both succeed. Base Agent V1 and V2 (native tasks) both.
 *
 * Run: npx vitest run test/local/create-parent-folders-cli.test.js
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";

// A Claude model: the runtime gives GPT models apply_patch instead of create.
const MODEL = "claude-opus-5.5";
const owner = { provider: "test", subject: "create-parent-folders-cli", email: null, displayName: null };

/** One turn of a new session whose scripted model makes `calls` once, then answers; the turn's events. */
async function runTurn({ native }, home, calls) {
    const sessionId = randomUUID();
    let state = { revision: 0, selections: [] };
    const row = { sessionId, owner, isSystem: false, parentSessionId: null, rootSessionId: sessionId };
    const catalog = {
        getSession: async id => (id === sessionId ? row : null),
        getUserRole: async () => ({ role: "user", seenAt: new Date() }),
        recordEvents: async () => {},
        getSessionCapabilities: async () => structuredClone(state),
        saveSessionCapabilities: async (_id, expected, next) => {
            if (state.revision !== expected) return false;
            state = structuredClone(next);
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
    const events = [];
    try {
        const managed = await manager.getOrCreate(sessionId, { model: `fixture:${MODEL}`, workingDirectory: home }, { turnIndex: 0 });
        await managed.runTurn("write the notes", { onEvent: event => events.push(event) });
        return { policy: managed.config.baseAgentPolicy?.version, events };
    } finally {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
    }
}

describe("the CLI's create tool makes a missing parent folder", () => {
    for (const native of [false, true]) {
        it(`Base ${native ? "V2" : "V1"}: two parallel create calls into one new nested folder both succeed`, { timeout: 90_000 }, async () => {
            const home = mkdtempSync(join(tmpdir(), "ps-create-parent-cli-"));
            try {
                const folder = join(home, "notes", "lessons");
                const files = ["one.md", "two.md"].map(name => join(folder, name));
                const { policy, events } = await runTurn({ native }, home,
                    files.map((path, index) => ({ name: "create", args: { path, file_text: `note ${index + 1}` } })));
                expect(policy).toBe(native ? "v2" : "v1");
                const done = events.filter(event => event.eventType === "tool.execution_complete" && event.data?.toolName === "create");
                expect(done).toHaveLength(2);
                for (const event of done) {
                    expect(event.data.success, JSON.stringify(event.data)).toBe(true);
                    expect(JSON.stringify(event.data)).not.toContain("Parent directory");
                }
                expect(files.map(file => readFileSync(file, "utf8"))).toEqual(["note 1", "note 2"]);
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        });
    }
});
