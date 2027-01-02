import * as vscode from "vscode";
import * as path from "node:path";
import type { SpawnOptionsWithoutStdio } from "node:child_process";
import {
    LanguageClient,
    RevealOutputChannelOn,
    State,
    type LanguageClientOptions,
    type ServerOptions,
} from "vscode-languageclient/node";
import { AsideCapabilitiesFeature, formatServerFeatures, type AdvertisedServerFeatures } from "./capabilities";
import { containsFile, findProjectRoot } from "./project";
import { executableName, resolveReelExecutable, resolveServerCommand, type ResolvedServer } from "./server";

interface NativeDocument {
    text: string;
    languageId: string;
}

type StatusKind = "starting" | "running" | "limited" | "missing" | "error";

let client: LanguageClient | undefined;
let clientState: vscode.Disposable | undefined;
let restart: Promise<void> = Promise.resolve();
let serverAttempt = 0;
let watcher: vscode.FileSystemWatcher | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const output = vscode.window.createOutputChannel("Aside");
    const nativeChanged = new vscode.EventEmitter<vscode.Uri>();
    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.name = "Aside Language Server";
    statusBar.command = "aside.serverMenu";

    let statusKind: StatusKind = "starting";
    let activeServer: ResolvedServer | undefined;
    let activeFeatures: AdvertisedServerFeatures | undefined;
    let lastError: string | undefined;

    function updateStatusVisibility(): void {
        const isAsideActive = vscode.window.activeTextEditor?.document.languageId === "aside";
        const hasOpenAside = vscode.workspace.textDocuments.some(doc => doc.languageId === "aside");
        if (isAsideActive || hasOpenAside || statusKind === "missing" || statusKind === "error") {
            statusBar.show();
        } else {
            statusBar.hide();
        }
    }

    function setStatus(kind: StatusKind, detail?: string): void {
        statusKind = kind;
        statusBar.backgroundColor = undefined;
        switch (kind) {
            case "starting":
                statusBar.text = "$(sync~spin) Aside";
                statusBar.tooltip = detail ?? "Starting Aside language server...";
                break;
            case "running": {
                const serverDesc = activeServer ? `${activeServer.label} (${activeServer.source})` : "language server";
                const featuresDesc = activeFeatures ? `\nCapabilities: ${formatServerFeatures(activeFeatures)}` : "";
                statusBar.text = "$(check) Aside";
                statusBar.tooltip = `Aside ${serverDesc} is running.${featuresDesc}\nClick for server actions.`;
                break;
            }
            case "limited":
                statusBar.text = "$(shield) Aside (Limited)";
                statusBar.tooltip = "Workspace is untrusted. Syntax highlighting is active; trust the workspace to start the language server.";
                break;
            case "missing":
                statusBar.text = "$(warning) Aside: No Server";
                statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
                statusBar.tooltip = `${detail ?? "No Aside language server found."}\nClick to configure aside.server.path or retry.`;
                break;
            case "error":
                statusBar.text = "$(error) Aside: Error";
                statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
                statusBar.tooltip = `${detail ?? "Aside language server failed to start."}\nClick to view output or restart.`;
                break;
        }
        updateStatusVisibility();
    }

    function showServerError(message: string, kind: "missing" | "error"): void {
        lastError = message;
        setStatus(kind, message);
        output.appendLine(`[aside] ${message}`);
        // A notification can remain open indefinitely. Keep it outside the
        // restart queue so configuration changes and deactivation can finish.
        void offerRecovery(message, serverAttempt).catch(error => console.error(error));
    }

    async function offerRecovery(message: string, attempt: number): Promise<void> {
        const configureLabel = "Configure Server Path";
        const outputLabel = "Show Output";
        const retryLabel = "Retry";
        const choice = await vscode.window.showErrorMessage(
            `Aside: ${message}`,
            configureLabel,
            outputLabel,
            retryLabel,
        );
        if (attempt !== serverAttempt) return;
        if (choice === configureLabel) {
            await vscode.commands.executeCommand("workbench.action.openSettings", "aside.server.path");
        } else if (choice === outputLabel) {
            output.show(true);
        } else if (choice === retryLabel) {
            void queueRestart();
        }
    }

    async function openServerMenu(): Promise<void> {
        const items: (vscode.QuickPickItem & { action: () => Thenable<unknown> | void })[] = [
            {
                label: "$(refresh) Restart Language Server",
                description: activeServer ? `${activeServer.label} (${activeServer.source})` : undefined,
                action: () => queueRestart(),
            },
            {
                label: "$(output) Show Output",
                description: lastError ? "Inspect recent server error" : "View Aside language server logs",
                action: () => output.show(true),
            },
            {
                label: "$(gear) Configure Server Path",
                description: "Open aside.server.path setting",
                action: () => vscode.commands.executeCommand("workbench.action.openSettings", "aside.server.path"),
            },
        ];
        const picked = await vscode.window.showQuickPick(items, {
            title: "Aside Language Server",
            placeHolder: lastError ?? (activeServer ? `Running ${activeServer.command}` : "Choose an action"),
        });
        if (picked) await picked.action();
    }

    context.subscriptions.push(
        output,
        nativeChanged,
        statusBar,
        vscode.window.onDidChangeActiveTextEditor(updateStatusVisibility),
        vscode.workspace.onDidOpenTextDocument(updateStatusVisibility),
        vscode.workspace.onDidCloseTextDocument(updateStatusVisibility),
    );

    async function startServer(): Promise<void> {
        serverAttempt++;
        clientState?.dispose();
        clientState = undefined;
        if (client) {
            await client.dispose();
            client = undefined;
        }
        watcher?.dispose();
        watcher = undefined;
        activeServer = undefined;
        activeFeatures = undefined;
        lastError = undefined;

        if (!vscode.workspace.isTrusted) {
            setStatus("limited");
            return;
        }

        setStatus("starting");
        const config = vscode.workspace.getConfiguration("aside");
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const bundled = path.join(context.extensionPath, "server", executableName("reel-lsp"));
        const resolution = await resolveServerCommand({
            configured: config.get<string>("server.path", ""),
            bundled,
            workspaceRoot,
        });
        if (!resolution.ok) {
            showServerError(resolution.message, "missing");
            return;
        }

        activeServer = resolution.server;
        output.appendLine(`[aside] Starting ${resolution.server.label} (${resolution.server.source}): ${resolution.server.command}`);

        const processOptions = {
            windowsHide: true,
            cwd: workspaceRoot,
        } satisfies SpawnOptionsWithoutStdio;
        const server: ServerOptions = {
            command: resolution.server.command,
            args: config.get<string[]>("server.args", []),
            options: processOptions,
        };
        watcher = vscode.workspace.createFileSystemWatcher("**/*.aside");
        const options: LanguageClientOptions = {
            documentSelector: [{ scheme: "file", language: "aside" }, { scheme: "untitled", language: "aside" }],
            outputChannel: output,
            revealOutputChannelOn: RevealOutputChannelOn.Never,
            synchronize: { fileEvents: watcher },
        };
        const next = new LanguageClient("aside", "Aside", server, options);
        const capabilitiesFeature = new AsideCapabilitiesFeature(features => {
            activeFeatures = features;
            output.appendLine(`[aside] Server capabilities: ${formatServerFeatures(features)}`);
            if (statusKind === "running") setStatus("running");
        });
        next.registerFeature(capabilitiesFeature);

        client = next;
        clientState = next.onDidChangeState(({ newState }) => {
            if (newState === State.Starting) {
                setStatus("starting");
                return;
            }
            if (newState === State.Stopped) {
                if (client === next && statusKind === "running") {
                    setStatus("error", "Aside language server stopped unexpectedly.");
                }
                return;
            }
            if (newState === State.Running) {
                lastError = undefined;
                setStatus("running");
                for (const document of vscode.workspace.textDocuments) {
                    if (document.uri.scheme === "aside-native") nativeChanged.fire(document.uri);
                }
            }
        });
        try {
            await next.start();
        } catch (error) {
            clientState.dispose();
            clientState = undefined;
            await next.dispose();
            client = undefined;
            watcher.dispose();
            watcher = undefined;
            const message = error instanceof Error ? error.message : String(error);
            showServerError(`Failed to start ${resolution.server.label}: ${message}`, "error");
        }
    }

    function queueRestart(): Promise<void> {
        restart = restart.then(startServer).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            showServerError(message, "error");
        });
        return restart;
    }

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider("aside-native", {
            onDidChange: nativeChanged.event,
            async provideTextDocumentContent(uri, token): Promise<string> {
                if (!client) throw new Error("The Aside language server is not running.");
                const document = await client.sendRequest<NativeDocument>("aside/nativeDocument", { uri: uri.toString() }, token);
                return document.text;
            },
        }),
        vscode.commands.registerCommand("aside.restartServer", queueRestart),
        vscode.commands.registerCommand("aside.showOutput", () => output.show(true)),
        vscode.commands.registerCommand("aside.serverMenu", openServerMenu),
        vscode.commands.registerCommand("aside.newFile", async () => {
            const document = await vscode.workspace.openTextDocument({ language: "aside", content: "fn main() {\n    \n}\n" });
            const editor = await vscode.window.showTextDocument(document);
            editor.selection = new vscode.Selection(1, 4, 1, 4);
        }),
        vscode.commands.registerCommand("aside.runProject", runProject),
        vscode.workspace.onDidGrantWorkspaceTrust(queueRestart),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("aside.server")) void queueRestart();
        }),
    );
    await queueRestart();
}

async function runProject(): Promise<void> {
    if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust the workspace to run an Aside story.");
        return;
    }
    const document = vscode.window.activeTextEditor?.document;
    // Persist a new src/main buffer before locating its owning project.
    if (document?.languageId === "aside" && document.uri.scheme === "file"
        && document.isDirty && !(await document.save())) return;
    let root = document?.uri.scheme === "file"
        ? await findProjectRoot(path.dirname(document.uri.fsPath)) : undefined;
    let folder = document && vscode.workspace.getWorkspaceFolder(document.uri);
    if (!root) {
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (folders.length === 0) {
            await vscode.window.showErrorMessage("Open a Reel project containing src/main.aside.");
            return;
        }
        folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({
            placeHolder: "Choose the Aside project to run",
        });
        if (!folder) return;
        root = await findProjectRoot(folder.uri.fsPath);
    }
    if (!root) {
        await vscode.window.showErrorMessage("Open a Reel project containing src/main.aside.");
        return;
    }
    for (const source of vscode.workspace.textDocuments) {
        if (source.languageId === "aside" && source.uri.scheme === "file"
            && source.isDirty && containsFile(root, source.uri.fsPath) && !(await source.save())) return;
    }
    const config = vscode.workspace.getConfiguration("aside", folder?.uri ?? vscode.Uri.file(root));
    const reelResolution = await resolveReelExecutable(config.get<string>("reel.path", "reel"), folder?.uri.fsPath ?? root);
    if (!reelResolution.ok) {
        const configureLabel = "Configure Reel Path";
        const choice = await vscode.window.showErrorMessage(`Aside: ${reelResolution.message}`, configureLabel);
        if (choice === configureLabel) {
            await vscode.commands.executeCommand("workbench.action.openSettings", "aside.reel.path");
        }
        return;
    }

    const executable = reelResolution.command;
    const project = root;
    const task = (action: string, args: string[]) => new vscode.Task(
        { type: "aside", project, action },
        folder ?? vscode.TaskScope.Global,
        `${action} ${path.basename(project)}`,
        "Aside",
        new vscode.ProcessExecution(executable, args, { cwd: project }),
    );

    const build = await vscode.tasks.executeTask(task("Build", ["build", "--pack"]));
    const success = await new Promise<boolean>(resolve => {
        const listener = vscode.tasks.onDidEndTaskProcess(event => {
            if (event.execution !== build) return;
            listener.dispose();
            resolve(event.exitCode === 0);
        });
    });
    if (!success) return;

    const args = ["run"];
    const assets = config.get<string>("reel.assets", "");
    if (assets) args.push("--assets", path.resolve(folder?.uri.fsPath ?? project, assets));
    await vscode.tasks.executeTask(task("Run", args));
}

export async function deactivate(): Promise<void> {
    await restart;
    serverAttempt++;
    clientState?.dispose();
    clientState = undefined;
    await client?.dispose();
    client = undefined;
    watcher?.dispose();
    watcher = undefined;
}
