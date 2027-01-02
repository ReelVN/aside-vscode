import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";

async function loadModule(entryPoint) {
    const result = await build({
        entryPoints: [entryPoint],
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
    });
    return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const { resolveServerCommand, resolveReelExecutable, executableName } = await loadModule("src/server.ts");
const { AsideCapabilitiesFeature, formatServerFeatures } = await loadModule("src/capabilities.ts");

async function fixture(t) {
    const parent = path.resolve(tmpdir());
    const root = await mkdtemp(path.join(parent, "aside-server-"));
    t.after(async () => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith("aside-server-"));
        await rm(root, { recursive: true });
    });
    return root;
}

async function createExecutable(filePath) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "#!/bin/sh\nexit 0\n");
    await chmod(filePath, 0o755);
    return filePath;
}

test("server discovery prefers configured path, then reel-lsp on PATH, then aside-lsp on PATH, then bundled", async t => {
    const root = await fixture(t);
    const binDir = path.join(root, "bin");
    const bundled = await createExecutable(path.join(root, "server", executableName("reel-lsp")));
    const custom = await createExecutable(path.join(root, "custom", executableName("aside-lsp")));

    // 1. Only bundled available
    const bundledResult = await resolveServerCommand({ configured: "", bundled, pathEnv: binDir });
    assert.equal(bundledResult.ok, true);
    assert.equal(bundledResult.server.source, "bundled");
    assert.equal(bundledResult.server.command, bundled);

    // 2. aside-lsp on PATH overrides bundled
    const asideLsp = await createExecutable(path.join(binDir, executableName("aside-lsp")));
    const asideResult = await resolveServerCommand({ configured: "", bundled, pathEnv: binDir });
    assert.equal(asideResult.ok, true);
    assert.equal(asideResult.server.source, "path");
    assert.equal(asideResult.server.label, "aside-lsp");
    assert.equal(asideResult.server.command, asideLsp);

    // 3. reel-lsp on PATH overrides aside-lsp
    const reelLsp = await createExecutable(path.join(binDir, executableName("reel-lsp")));
    const reelResult = await resolveServerCommand({ configured: "", bundled, pathEnv: binDir });
    assert.equal(reelResult.ok, true);
    assert.equal(reelResult.server.source, "path");
    assert.equal(reelResult.server.label, "reel-lsp");
    assert.equal(reelResult.server.command, reelLsp);

    // 4. Explicit configured path overrides PATH
    const configuredResult = await resolveServerCommand({ configured: custom, bundled, pathEnv: binDir });
    assert.equal(configuredResult.ok, true);
    assert.equal(configuredResult.server.source, "configured");
    assert.equal(configuredResult.server.command, custom);
});

test("server discovery reports clear errors when configured or fallback servers are missing", async t => {
    const root = await fixture(t);
    const missingBundled = path.join(root, "server", executableName("reel-lsp"));
    // Create a directory with the same name as reel-lsp on PATH to verify directories are ignored.
    const binDir = path.join(root, "bin");
    await mkdir(path.join(binDir, executableName("reel-lsp")), { recursive: true });

    const missingAll = await resolveServerCommand({ configured: "", bundled: missingBundled, pathEnv: binDir });
    assert.equal(missingAll.ok, false);
    assert.equal(missingAll.reason, "not-found");
    assert.match(missingAll.message, /reel-lsp|aside-lsp/);

    const missingConfiguredPath = await resolveServerCommand({
        configured: path.join(root, "nope", "aside-lsp"),
        bundled: missingBundled,
        pathEnv: binDir,
    });
    assert.equal(missingConfiguredPath.ok, false);
    assert.equal(missingConfiguredPath.reason, "configured-missing");
    assert.match(missingConfiguredPath.message, /aside\.server\.path/);

    const missingConfiguredName = await resolveServerCommand({
        configured: "missing-lsp-binary",
        bundled: missingBundled,
        pathEnv: binDir,
    });
    assert.equal(missingConfiguredName.ok, false);
    assert.equal(missingConfiguredName.reason, "configured-missing");
    assert.match(missingConfiguredName.message, /PATH/);
});

test("resolveReelExecutable finds reel on PATH or configured path and reports missing CLI clearly", async t => {
    const root = await fixture(t);
    const binDir = path.join(root, "bin");
    await mkdir(binDir, { recursive: true });

    const missing = await resolveReelExecutable("reel", root, binDir);
    assert.equal(missing.ok, false);
    assert.match(missing.message, /aside\.reel\.path/);

    const reelBin = await createExecutable(path.join(binDir, executableName("reel")));
    const found = await resolveReelExecutable("reel", root, binDir);
    assert.equal(found.ok, true);
    assert.equal(found.command, reelBin);
});

test("AsideCapabilitiesFeature advertises rename, folding, workspace symbols, document links, and code actions", () => {
    let observed;
    const feature = new AsideCapabilitiesFeature(features => {
        observed = features;
    });
    const clientCaps = {};
    feature.fillClientCapabilities(clientCaps);

    assert.equal(clientCaps.textDocument?.rename?.prepareSupport, true);
    assert.equal(clientCaps.textDocument?.foldingRange?.lineFoldingOnly, true);
    assert.equal(clientCaps.workspace?.symbol?.dynamicRegistration, true);
    assert.equal(clientCaps.textDocument?.documentLink?.tooltipSupport, true);
    assert.ok(clientCaps.textDocument?.codeAction?.codeActionLiteralSupport);
    assert.equal(clientCaps.workspace?.workspaceEdit?.documentChanges, true);

    feature.initialize({
        renameProvider: { prepareProvider: true },
        foldingRangeProvider: true,
        workspaceSymbolProvider: true,
        documentLinkProvider: { resolveProvider: false },
        codeActionProvider: true,
        documentFormattingProvider: true,
        semanticTokensProvider: { legend: { tokenTypes: [], tokenModifiers: [] } },
    });

    assert.deepEqual(observed, {
        rename: true,
        foldingRange: true,
        workspaceSymbol: true,
        documentLink: true,
        codeAction: true,
        formatting: true,
        semanticTokens: true,
    });
    assert.equal(
        formatServerFeatures(feature.serverFeatures),
        "code actions, rename, folding, workspace symbols, document links, formatting, semantic tokens",
    );

    feature.clear();
    assert.equal(formatServerFeatures(feature.serverFeatures), "core language queries");
});

test("Windows configured paths can omit the .exe suffix without falling back to PATH", async t => {
    const root = await fixture(t);
    const server = await createExecutable(path.join(root, "my bin", "reel-lsp.exe"));
    const cli = await createExecutable(path.join(root, "my bin", "reel.exe"));
    const resolution = await resolveServerCommand({
        configured: "my bin/reel-lsp", workspaceRoot: root, bundled: "", pathEnv: "", platform: "win32",
    });
    assert.equal(resolution.ok, true);
    assert.equal(resolution.server.command, server);
    assert.equal(resolution.server.source, "configured");
    assert.deepEqual(await resolveReelExecutable(cli.slice(0, -4), root, "", "win32"), { ok: true, command: cli });
    assert.equal((await resolveReelExecutable("my bin/reel", root, "", "linux")).ok, false);
});
