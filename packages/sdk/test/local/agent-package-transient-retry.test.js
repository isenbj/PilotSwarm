/**
 * A short-lived filesystem error while an agent package is moved into the
 * cache must not quarantine that package until the registry changes.
 *
 * On Windows, antivirus or a search indexer often holds a newly unpacked file
 * for a moment, so the move of the unpacked directory into place fails with
 * EPERM, EACCES or EBUSY. The installer retries the move, and when it still
 * fails it marks the package `retryable`. The worker then installs it again
 * on its next poll instead of treating the epoch as converged; before, every
 * session bound to the package failed until the registry epoch moved or the
 * worker restarted. While the fault stays, the wait between two installs
 * doubles.
 *
 * The same lock can also make the delete of the unpacked directory fail. Such
 * a directory is deleted again on later installs, and a package stops being
 * unpacked again while it left two of them, so retries cannot fill the disk.
 *
 * Run: npm exec --workspace=packages/sdk -- vitest run test/local/agent-package-transient-retry.test.js
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const installation = vi.hoisted(() => ({ results: [], calls: 0 }));
vi.mock("../../src/agent-package-installer.js", async (importOriginal) => ({
    ...await importOriginal(),
    installAgentPackages: async () => {
        const result = installation.results[Math.min(installation.calls, installation.results.length - 1)];
        installation.calls += 1;
        return result;
    },
}));
import { installAgentPackageEntry } from "../../src/agent-package-installer.ts";
import { packAgentPackage } from "../../src/agent-package-format.ts";
import { pinnedAgentPackageId } from "../../src/agent-package-pins.ts";
import { PilotSwarmWorker } from "../../src/worker.ts";

const roots = [];
afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    installation.results = [];
    installation.calls = 0;
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-transient-"));
    roots.push(root);
    return root;
}

/** One small package tarball served by an artifact store stub, and its install entry. */
function packagedEntry(root) {
    const source = path.join(root, "source");
    fs.mkdirSync(path.join(source, "agents"), { recursive: true });
    fs.writeFileSync(path.join(source, "plugin.json"), JSON.stringify({ name: "triager", version: "1.0.0" }));
    fs.writeFileSync(path.join(source, "agents", "triager.agent.md"), "---\nname: triager\ndescription: fixture\n---\nPROMPT\n");
    const packed = packAgentPackage(source);
    const entry = {
        packageId: "pkg-triager", name: "triager", scope: "shared", owner: null,
        semver: "1.0.0", sha256: packed.sha256, sizeBytes: packed.targz.length,
        artifactFilename: "triager@1.0.0.tar.gz", manifest: {},
    };
    const artifactStore = { async downloadArtifact() { return { body: packed.targz }; } };
    return { entry, artifactStore };
}

/** Make renames into `cacheDir` fail with `code`, `times` times (Infinity: always). */
function failRenamesInto(cacheDir, code, times) {
    const realRename = fs.renameSync.bind(fs);
    let failures = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (path.dirname(path.resolve(String(to))) === path.resolve(cacheDir) && failures < times) {
            failures += 1;
            throw Object.assign(new Error(`${code}: operation not permitted, rename '${from}' -> '${to}'`), { code });
        }
        return realRename(from, to);
    });
    // The installer reads fs through a namespace import, which sees the spy only once synced.
    syncBuiltinESMExports();
    return spy;
}

/** Make every delete of an extraction directory in `cacheDir` fail with `code`, as when its files are still held. */
function failTmpDeletesIn(cacheDir, code) {
    const realRm = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
        const resolved = path.resolve(String(target));
        if (path.dirname(resolved) === path.resolve(cacheDir) && path.basename(resolved).startsWith(".tmp-")) {
            throw Object.assign(new Error(`${code}: operation not permitted, rmdir '${resolved}'`), { code });
        }
        return realRm(target, options);
    });
    syncBuiltinESMExports();
    return spy;
}

function leftoverTmpDirs(cacheDir) {
    return fs.readdirSync(cacheDir).filter((name) => name.startsWith(".tmp-"));
}

describe("agent package install: short-lived filesystem errors", () => {
    it("retries the move into place on EPERM and installs the package", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);
        const rename = failRenamesInto(cacheDir, "EPERM", 2);

        const installed = await installAgentPackageEntry(entry, cacheDir, artifactStore);

        expect(installed.error).toBeUndefined();
        expect(installed.status).toBe("ok");
        expect(rename).toHaveBeenCalledTimes(3);
        expect(fs.existsSync(path.join(installed.dir, ".pilotswarm-meta.json"))).toBe(true);
        expect(fs.existsSync(path.join(installed.dir, "agents", "triager.agent.md"))).toBe(true);
        expect(leftoverTmpDirs(cacheDir)).toEqual([]);
    });

    it("marks a move that keeps failing with EPERM as retryable and leaves no temp directory", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);
        failRenamesInto(cacheDir, "EPERM", Infinity);

        const installed = await installAgentPackageEntry(entry, cacheDir, artifactStore);

        expect(installed.status).toBe("error");
        expect(installed.error).toContain("EPERM");
        expect(installed.retryable).toBe(true);
        expect(fs.existsSync(installed.dir)).toBe(false);
        expect(leftoverTmpDirs(cacheDir)).toEqual([]);
    });

    it("uses the copy a concurrent installer put into place, after one failed move", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);
        const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            fs.cpSync(from, to, { recursive: true });
            throw Object.assign(new Error("ENOTEMPTY: directory not empty, rename"), { code: "ENOTEMPTY" });
        });
        syncBuiltinESMExports();

        const installed = await installAgentPackageEntry(entry, cacheDir, artifactStore);

        expect(installed.error).toBeUndefined();
        expect(installed.status).toBe("ok");
        expect(rename).toHaveBeenCalledTimes(1);
        expect(leftoverTmpDirs(cacheDir)).toEqual([]);
    });

    it("deletes an extraction directory it could not delete after a failure on a later install", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);
        const rename = failRenamesInto(cacheDir, "EPERM", Infinity);
        const cleanup = failTmpDeletesIn(cacheDir, "EPERM");

        const first = await installAgentPackageEntry(entry, cacheDir, artifactStore);
        expect(first.retryable).toBe(true);
        expect(first.error).toContain("rename");
        expect(leftoverTmpDirs(cacheDir)).toHaveLength(1);
        const second = await installAgentPackageEntry(entry, cacheDir, artifactStore);
        expect(second.retryable).toBe(true);
        expect(leftoverTmpDirs(cacheDir)).toHaveLength(2);

        rename.mockRestore();
        cleanup.mockRestore();
        syncBuiltinESMExports();
        const recovered = await installAgentPackageEntry(entry, cacheDir, artifactStore);

        expect(recovered.status).toBe("ok");
        expect(leftoverTmpDirs(cacheDir)).toEqual([]);
    });

    it("deletes those extraction directories again when the cache path ends with a separator", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache") + path.sep;
        const { entry, artifactStore } = packagedEntry(root);
        const rename = failRenamesInto(cacheDir, "EPERM", Infinity);
        const cleanup = failTmpDeletesIn(cacheDir, "EPERM");

        await installAgentPackageEntry(entry, cacheDir, artifactStore);
        await installAgentPackageEntry(entry, cacheDir, artifactStore);
        expect(leftoverTmpDirs(cacheDir)).toHaveLength(2);

        rename.mockRestore();
        cleanup.mockRestore();
        syncBuiltinESMExports();
        const recovered = await installAgentPackageEntry(entry, cacheDir, artifactStore);

        expect(recovered.error).toBeUndefined();
        expect(recovered.status).toBe("ok");
        expect(leftoverTmpDirs(cacheDir)).toEqual([]);
    });

    it("stops unpacking a package again while it already left two extraction directories it cannot delete", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);
        const download = vi.spyOn(artifactStore, "downloadArtifact");
        failRenamesInto(cacheDir, "EPERM", Infinity);
        failTmpDeletesIn(cacheDir, "EPERM");

        let installed;
        for (let attempt = 0; attempt < 4; attempt += 1) {
            installed = await installAgentPackageEntry(entry, cacheDir, artifactStore);
        }

        expect(installed.status).toBe("error");
        expect(installed.retryable).toBe(true);
        expect(installed.error).toContain("cannot be deleted yet");
        expect(download).toHaveBeenCalledTimes(2);
        expect(leftoverTmpDirs(cacheDir)).toHaveLength(2);
    });

    it("deletes an old extraction directory left by a stopped process, but not a recent one", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);
        fs.mkdirSync(path.join(cacheDir, ".tmp-stale", "agents"), { recursive: true });
        fs.mkdirSync(path.join(cacheDir, ".tmp-active"), { recursive: true });
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
        fs.utimesSync(path.join(cacheDir, ".tmp-stale"), twoHoursAgo, twoHoursAgo);

        const installed = await installAgentPackageEntry(entry, cacheDir, artifactStore);

        expect(installed.status).toBe("ok");
        expect(leftoverTmpDirs(cacheDir)).toEqual([".tmp-active"]);
    });

    it("does not mark a deterministic failure (sha mismatch) as retryable", async () => {
        const root = tempRoot();
        const cacheDir = path.join(root, "cache");
        const { entry, artifactStore } = packagedEntry(root);

        const installed = await installAgentPackageEntry({ ...entry, sha256: "0".repeat(64) }, cacheDir, artifactStore);

        expect(installed.status).toBe("error");
        expect(installed.error).toContain("AGENT_PACKAGE_SHA_MISMATCH");
        expect(installed.retryable).toBeUndefined();
    });
});

describe("worker package refresh: a retryable quarantine is installed again on the next poll", () => {
    /** A package directory with one agent, as the installer would leave it. */
    function installedPackage(root, overrides) {
        const dir = path.join(root, "pkg");
        fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
        fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "triager", version: "1.0.0" }));
        fs.writeFileSync(path.join(dir, "agents", "triager.agent.md"),
            "---\nschemaVersion: 1\nversion: 1.0.0\nname: triager\ndescription: fixture\n---\nTRIAGER_PROMPT\n");
        return { packageId: "pkg-triager", name: "triager", semver: "1.0.0", sha256: "a".repeat(64), scope: "shared",
            owner: null, manifest: {}, dir, workerModulePath: null, status: "ok", ...overrides };
    }

    async function withWorker(fn, agentPackages = {}) {
        const root = tempRoot();
        const worker = new PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true,
            sessionStateDir: path.join(root, "sessions"), agentPackages: { cacheDir: path.join(root, "cache"), ...agentPackages } });
        try {
            worker._catalog = { agentRegistryEpoch: async () => 3, workerHeartbeat: async () => {} };
            worker.artifactStore = {};
            await fn(worker, root);
        } finally {
            await worker.sessionManager.shutdown();
        }
    }

    it("installs a package quarantined by EPERM again at the same epoch, and loads its agents", async () => {
        await withWorker(async (worker, root) => {
            const ok = installedPackage(root);
            const quarantined = { ...ok, status: "error", error: "EPERM: operation not permitted, rename", retryable: true };
            installation.results = [
                { epoch: 3, packages: [quarantined], pluginDirs: [] },
                { epoch: 3, packages: [ok], pluginDirs: [ok.dir] },
            ];

            await worker.refreshAgentPackages({ force: true });
            expect(worker.loadedAgents.map((agent) => agent.name)).not.toContain("triager");

            await worker.refreshAgentPackages();
            expect(installation.calls).toBe(2);
            expect(worker.loadedAgents.map((agent) => agent.name)).toContain("triager");

            // Converged: the next poll at the same epoch does not install again.
            await worker.refreshAgentPackages();
            expect(installation.calls).toBe(2);
        });
    });

    it("leaves a deterministic quarantine alone until the epoch changes", async () => {
        await withWorker(async (worker, root) => {
            const broken = { ...installedPackage(root), status: "error", error: "AGENT_PACKAGE_SHA_MISMATCH" };
            installation.results = [{ epoch: 3, packages: [broken], pluginDirs: [] }];

            await worker.refreshAgentPackages({ force: true });
            await worker.refreshAgentPackages();
            expect(installation.calls).toBe(1);
        });
    });

    /** Polls every `everyMs` from `from` to `to` (seconds); the seconds at which a poll installed. */
    async function poll(worker, clock, from, to, every = 20) {
        const installs = [];
        for (let second = from; second <= to; second += every) {
            clock.mockReturnValue(second * 1000);
            const before = installation.calls;
            await worker.refreshAgentPackages();
            if (installation.calls > before) installs.push(second);
        }
        return installs;
    }

    it("doubles the wait while the fault stays, up to five minutes, and starts again when the registry changes", async () => {
        await withWorker(async (worker, root) => {
            const ok = installedPackage(root);
            const failing = (epoch) => ({ epoch, pluginDirs: [],
                packages: [{ ...ok, status: "error", error: "EACCES: permission denied, mkdtemp", retryable: true }] });
            const clock = vi.spyOn(Date, "now");
            installation.results = [failing(3)];
            expect(await poll(worker, clock, 0, 1200)).toEqual([0, 20, 60, 140, 300, 600, 900, 1200]);

            worker._catalog.agentRegistryEpoch = async () => 4;
            installation.results = [failing(4)];
            expect(await poll(worker, clock, 1220, 1400)).toEqual([1220, 1240, 1280, 1360]);

            installation.results = [{ epoch: 4, packages: [ok], pluginDirs: [ok.dir] }];
            expect(await poll(worker, clock, 1420, 3000)).toEqual([1520]);
            expect(worker.loadedAgents.map((agent) => agent.name)).toContain("triager");
        });
    });

    it("with polling off, every refresh of the host installs again while the fault stays", async () => {
        await withWorker(async (worker, root) => {
            const failed = { ...installedPackage(root), status: "error", error: "EBUSY", retryable: true };
            installation.results = [{ epoch: 3, packages: [failed], pluginDirs: [] }];
            for (let refresh = 0; refresh < 4; refresh += 1) await worker.refreshAgentPackages();
            expect(installation.calls).toBe(4);
        }, { refreshIntervalMs: 0 });
    });

    it("installs an earlier version kept for pinned sessions again on the next poll", async () => {
        await withWorker(async (worker, root) => {
            const { entry, artifactStore } = packagedEntry(root);
            const live = installedPackage(root);
            const pinnedId = pinnedAgentPackageId(live.packageId, entry.sha256);
            installation.results = [{ epoch: 3, packages: [live], pluginDirs: [live.dir] }];
            worker.artifactStore = artifactStore;
            worker._retainedPackageRevisions.set(pinnedId, { ...entry, packageId: pinnedId, pinnedOf: live.packageId });
            const rename = failRenamesInto(path.join(root, "cache-pinned"), "EBUSY", Infinity);

            await worker.refreshAgentPackages({ force: true });
            expect(worker._pinnedRevisionLoaded(pinnedId)).toBe(false);

            rename.mockRestore();
            syncBuiltinESMExports();
            await worker.refreshAgentPackages();
            expect(worker._pinnedRevisionLoaded(pinnedId)).toBe(true);
            await worker.refreshAgentPackages();
            expect(installation.calls).toBe(2);
        });
    });
});
