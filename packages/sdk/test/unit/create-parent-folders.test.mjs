import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCreateParentFolders } from "../../dist/session-manager.js";

// The bundled Copilot runtime's `create` tool refuses a file whose folder does not exist; the pre-tool hook makes the
// folder first, where the session's permission handler approves every write.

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
