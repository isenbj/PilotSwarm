import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, withCreateParentFolders } from "../../dist/session-manager.js";
import { approvePermissionForSession } from "../../dist/permissions.js";
import { ToolsSandboxProviderRegistry } from "../../dist/index.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

// The Copilot runtime's `create` tool refuses a file whose folder does not exist; the pre-tool hook makes the folder first,
// where the tool writes on this worker and the session's permission handler approves every write.

function scratch(t) {
    const root = mkdtempSync(join(tmpdir(), "ps-create-parent-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

test("create into a missing nested folder makes the folder and returns the inner result unchanged", async (t) => {
    const root = scratch(t);
    const inner = { onPreToolUse: async () => ({ permissionDecision: "allow" }), onPostToolUse: async () => undefined };
    const hooks = withCreateParentFolders(inner, true);
    assert.equal(hooks.onPostToolUse, inner.onPostToolUse);
    const folder = join(root, "a", "b");
    const calls = [1, 2].map(n => hooks.onPreToolUse({ toolName: "create", toolArgs: { path: join(folder, `${n}.md`), file_text: "x" } }));
    for (const result of await Promise.all(calls)) assert.deepEqual(result, { permissionDecision: "allow" });
    assert.equal(existsSync(folder), true);
});

test("the path an earlier hook gives is the one whose folder is made", async (t) => {
    const root = scratch(t);
    const moved = join(root, "moved", "note.md");
    const result = { modifiedArgs: { path: moved, file_text: "x" } };
    const hooks = withCreateParentFolders({ onPreToolUse: async () => result }, true);
    assert.equal(await hooks.onPreToolUse({ toolName: "create", toolArgs: { path: join(root, "asked", "note.md"), file_text: "x" } }), result);
    assert.equal(existsSync(join(root, "moved")), true);
    assert.equal(existsSync(join(root, "asked")), false);
});

test("a denied call, another tool, a relative path and a session without the hook make no folder", async (t) => {
    const root = scratch(t);
    const deny = { permissionDecision: "deny", permissionDecisionReason: "no" };
    const denied = withCreateParentFolders({ onPreToolUse: async () => deny }, true);
    assert.equal(await denied.onPreToolUse({ toolName: "create", toolArgs: { path: join(root, "denied", "f.md") } }), deny);
    assert.equal(existsSync(join(root, "denied")), false);

    const hooks = withCreateParentFolders(undefined, true);
    assert.equal(await hooks.onPreToolUse({ toolName: "edit", toolArgs: { path: join(root, "edit", "f.md") } }), undefined);
    assert.equal(existsSync(join(root, "edit")), false);
    assert.equal(await hooks.onPreToolUse({ toolName: "create", toolArgs: { path: join("relative-folder", "f.md") } }), undefined);
    assert.equal(existsSync("relative-folder"), false);

    const inner = { onPreToolUse: async () => undefined };
    assert.equal(withCreateParentFolders(inner, false), inner);
});

/** Whether a new session's own pre-tool hook makes the folder of a create call. `sandbox` routes its file tools into a sandbox. */
async function sessionMakesFolder(t, { sandbox = false, config = {} } = {}) {
    const root = scratch(t);
    const manager = new SessionManager(undefined, null, {}, join(root, "state"));
    manager.setFactStore({ readFacts: async () => [], storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    if (sandbox) {
        const provider = {
            id: "provider", listProfiles: async () => [], acquire: async () => { throw new Error("unused"); },
            releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        };
        const providers = new ToolsSandboxProviderRegistry();
        providers.register(provider);
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        authority.registerDedicatedSandbox({
            sandboxId: "sandbox", ownerId: "entra:user", providerId: provider.id, profileId: "profile", profileRevision: "1",
            workspaceRef: "ws:notes", workspaceRevision: "1",
        });
        authority.bindSession({ sessionId: "session", lifetimeId: "lifetime", kind: "dedicated", sandboxId: "sandbox" });
        const create = { name: "create", description: "Create a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } };
        manager.setToolsSandboxRuntime({
            providers, authority, journal, writerLeases,
            describeWorkspace: async () => ({
                workspaceRef: "ws:notes", revision: "1",
                folders: [{ name: "work", sourceRef: "source", checkoutRef: "checkout", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            }),
            resolveSessionOpenCapabilities: async () => ({ capabilities: {
                tools: ["create"], builtInTools: [create], builtInToolsDigest: "c".repeat(64), sandboxOs: "linux", mcpServers: [], supportsScripts: false,
            } }),
        });
    }
    manager._getClient = async () => ({});
    manager._listWorkerCliBuiltInNames = async () => ["create"];
    let hooks;
    manager._createCopilotSession = async (_client, options) => {
        mkdirSync(join(root, "state", options.sessionId), { recursive: true });
        hooks = options.hooks;
        const definitions = Array.isArray(options.tools) ? options.tools : (options.tools?.definitions ?? []);
        const excluded = new Set(options.excludedTools ?? options.tools?.excludedTools ?? []);
        const tools = definitions.filter(tool => !excluded.has(tool.name) && !excluded.has(`custom:${tool.name}`))
            .map(tool => ({ name: tool.name, parameters: tool.parameters ?? { type: "object", properties: {} } }));
        return {
            on: () => () => {}, destroy: async () => {}, disconnect: async () => {}, abort: async () => {},
            rpc: { tools: { getCurrentMetadata: async () => ({ tools }) } },
        };
    };
    await manager.getOrCreate("session", config, { turnIndex: 0 });
    const folder = join(root, "notes");
    await hooks.onPreToolUse({ toolName: "create", sessionId: "session", toolArgs: { path: join(folder, "one.md"), file_text: "x" } }, { sessionId: "session" });
    return existsSync(folder);
}

test("a session makes the folder with PilotSwarm's own permission handler, not with the host's and not for a sandbox", async (t) => {
    assert.equal(await sessionMakesFolder(t), true);
    assert.equal(await sessionMakesFolder(t, { config: { onPermissionRequest: approvePermissionForSession } }), true);
    assert.equal(await sessionMakesFolder(t, { config: { onPermissionRequest: async () => ({ kind: "approve-once" }) } }), false);
    assert.equal(await sessionMakesFolder(t, { sandbox: true }), false);
});
