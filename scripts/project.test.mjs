import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";

const execFileAsync = promisify(execFile);

const result = await build({ entryPoints: ["src/project.ts"], bundle: true, write: false, platform: "node", format: "esm" });
const { findProjectRoot, containsFile, WATCHED_FILE_GLOBS, executeTaskAndWait } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);

async function fixture(t) {
    const parent = path.resolve(tmpdir());
    const root = await mkdtemp(path.join(parent, "aside-project-"));
    t.after(async () => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith("aside-project-"));
        await rm(root, { recursive: true });
    });
    return root;
}

test("nested source files belong to the ancestor with src/main.aside", async t => {
    const root = await fixture(t);
    await mkdir(path.join(root, "src", "ui"), { recursive: true });
    await mkdir(path.join(root, "resources"));
    await writeFile(path.join(root, "src", "main.aside"), "fn main(){}\n");
    await writeFile(path.join(root, "src", "ui", "main.aside"), "fn main(){}\n");
    assert.equal(await findProjectRoot(path.join(root, "src", "ui")), root);
    assert.equal(await findProjectRoot(path.join(root, "src")), root);
    assert.equal(await findProjectRoot(root), root);
    assert.ok(containsFile(root, path.join(root, "src", "ui", "page.aside")));
    assert.ok(!containsFile(root, path.join(`${root}-other`, "main.aside")));
});

test("root-level main files do not establish projects and nearest src entries win", async t => {
    const root = await fixture(t);
    await writeFile(path.join(root, "main.aside"), "fn main(){}\n");
    assert.equal(await findProjectRoot(root), undefined);
    const nested = path.join(root, "作品 with spaces");
    await mkdir(path.join(nested, "src", "story"), { recursive: true });
    await writeFile(path.join(nested, "src", "main.aside"), "fn main(){}\n");
    assert.equal(await findProjectRoot(path.join(nested, "src", "story")), nested);
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "main.aside"), "fn main(){}\n");
    assert.equal(await findProjectRoot(root), root);
    assert.equal(await findProjectRoot(path.join(nested, "src", "story")), nested);
});

test("standalone files do not create a project or scan neighboring source trees", async t => {
    const root = await fixture(t);
    await mkdir(path.join(root, "other", "src"), { recursive: true });
    await writeFile(path.join(root, "other", "src", "main.aside"), "fn main(){}\n");
    assert.equal(await findProjectRoot(root), undefined);
    assert.equal(await findProjectRoot(path.join(root, "other", "src")), path.join(root, "other"));
});

test("LSP file watcher globs include Aside scripts and resources directory", () => {
    assert.deepEqual([...WATCHED_FILE_GLOBS], ["**/*.aside", "**/resources/**"]);
});

function createFakeTaskRunner(executeImpl) {
    const events = [];
    const processListeners = new Set();
    const taskListeners = new Set();
    let disposedProcess = 0;
    let disposedTask = 0;

    return {
        events,
        get activeListeners() {
            return processListeners.size + taskListeners.size;
        },
        get disposedProcess() {
            return disposedProcess;
        },
        get disposedTask() {
            return disposedTask;
        },
        emitProcessEnd(execution, exitCode) {
            for (const listener of [...processListeners]) listener({ execution, exitCode });
        },
        emitTaskEnd(execution) {
            for (const listener of [...taskListeners]) listener({ execution });
        },
        runner: {
            executeTask(task) {
                events.push("executeTask");
                return executeImpl(task);
            },
            onDidEndTaskProcess(listener) {
                events.push("onDidEndTaskProcess");
                processListeners.add(listener);
                return {
                    dispose() {
                        if (processListeners.delete(listener)) disposedProcess++;
                    },
                };
            },
            onDidEndTask(listener) {
                events.push("onDidEndTask");
                taskListeners.add(listener);
                return {
                    dispose() {
                        if (taskListeners.delete(listener)) disposedTask++;
                    },
                };
            },
        },
    };
}

test("executeTaskAndWait registers listeners before executeTask and resolves on process exit", async () => {
    const exec = { id: "build-1" };
    const other = { id: "other-task" };
    const fake = createFakeTaskRunner(async () => exec);

    const promise = executeTaskAndWait(fake.runner, "Build");
    // Wait a microtask so executeTask resolves.
    await Promise.resolve();
    assert.deepEqual(fake.events, ["onDidEndTaskProcess", "onDidEndTask", "executeTask"]);

    // Unrelated task ending must not settle the promise.
    fake.emitProcessEnd(other, 1);
    fake.emitTaskEnd(other);
    assert.equal(fake.activeListeners, 2);

    fake.emitProcessEnd(exec, 0);
    assert.equal(await promise, true);
    assert.equal(fake.activeListeners, 0);
    assert.equal(fake.disposedProcess, 1);
    assert.equal(fake.disposedTask, 1);
});

test("executeTaskAndWait handles synchronous process exit before executeTask resolves", async () => {
    const exec = { id: "fast-build" };
    const fake = createFakeTaskRunner(async () => {
        fake.emitProcessEnd(exec, 0);
        return exec;
    });

    assert.equal(await executeTaskAndWait(fake.runner, "Build"), true);
    assert.equal(fake.activeListeners, 0);
    assert.equal(fake.disposedProcess, 1);
    assert.equal(fake.disposedTask, 1);
});

test("executeTaskAndWait resolves false on non-zero exit or onDidEndTask fallback without hanging", async () => {
    const failedExec = { id: "failed-build" };
    const failedFake = createFakeTaskRunner(async () => {
        fakeEmitSoon(() => failedFake.emitProcessEnd(failedExec, 2));
        return failedExec;
    });
    assert.equal(await executeTaskAndWait(failedFake.runner, "Build"), false);
    assert.equal(failedFake.activeListeners, 0);

    // Task terminates without firing onDidEndTaskProcess (e.g. spawn failure or cancellation).
    const abortedExec = { id: "aborted-build" };
    const abortedFake = createFakeTaskRunner(async () => {
        fakeEmitSoon(() => abortedFake.emitTaskEnd(abortedExec));
        return abortedExec;
    });
    assert.equal(await executeTaskAndWait(abortedFake.runner, "Build"), false);
    assert.equal(abortedFake.activeListeners, 0);

    // Immediate onDidEndTask before executeTask resolves.
    const immediateAbortExec = { id: "immediate-abort" };
    const immediateAbortFake = createFakeTaskRunner(async () => {
        immediateAbortFake.emitTaskEnd(immediateAbortExec);
        return immediateAbortExec;
    });
    assert.equal(await executeTaskAndWait(immediateAbortFake.runner, "Build"), false);
    assert.equal(immediateAbortFake.activeListeners, 0);
});

test("executeTaskAndWait disposes listeners when executeTask rejects", async () => {
    const fake = createFakeTaskRunner(async () => {
        throw new Error("spawn failed");
    });
    await assert.rejects(() => executeTaskAndWait(fake.runner, "Build"), /spawn failed/);
    assert.equal(fake.activeListeners, 0);
    assert.equal(fake.disposedProcess, 1);
    assert.equal(fake.disposedTask, 1);
});

test("bundle-server script includes reel-render and reel-webp in ThirdPartyNotices.txt", async t => {
    const root = await fixture(t);
    const workDir = path.join(root, "work");
    const reelRepo = path.join(root, "reel");
    const binary = path.join(root, "reel-lsp");
    await mkdir(workDir, { recursive: true });
    await writeFile(binary, "#!/bin/sh\n");

    const crates = [
        ["aside-syntax", "LICENSE-MIT", "aside-syntax license"],
        ["reel-ui", "LICENSE", "reel-ui license"],
        ["reel-text", "PROVENANCE.md", "reel-text provenance"],
        ["reel-audio", "LICENSE-APACHE", "reel-audio license"],
        ["reel-render", "LICENSE-MIT-SWASH", "reel-render swash license"],
        ["reel-webp", "NOTICE", "reel-webp notice"],
    ];
    for (const [crate, file, content] of crates) {
        await mkdir(path.join(reelRepo, "crates", crate), { recursive: true });
        await writeFile(path.join(reelRepo, "crates", crate, file), content);
    }

    const scriptPath = path.resolve("scripts/bundle-server.mjs");
    await execFileAsync(process.execPath, [scriptPath, binary, reelRepo], { cwd: workDir });

    const notices = await readFile(path.join(workDir, "server", "ThirdPartyNotices.txt"), "utf8");
    for (const [crate, , content] of crates) {
        assert.ok(notices.includes(crate), `Missing crate heading: ${crate}`);
        assert.ok(notices.includes(content), `Missing crate notice content: ${content}`);
    }
});

function fakeEmitSoon(fn) {
    queueMicrotask(fn);
}

test("a failure to register the second listener releases the first", async () => {
    const fake = createFakeTaskRunner(() => assert.fail("should not launch"));
    fake.runner.onDidEndTask = () => { throw new Error("cannot listen"); };
    await assert.rejects(() => executeTaskAndWait(fake.runner, "Build"), /cannot listen/);
    assert.equal(fake.activeListeners, 0);
    assert.equal(fake.disposedProcess, 1);
});
