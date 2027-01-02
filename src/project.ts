import * as path from "node:path";
import { stat } from "node:fs/promises";

async function isFile(file: string): Promise<boolean> {
    try {
        const info = await stat(file);
        return info.isFile();
    } catch (error: unknown) {
        if (typeof error === "object" && error !== null && "code" in error
            && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
        throw error;
    }
}

/** Find the nearest conventional project without scanning its resource tree. */
export async function findProjectRoot(directory: string): Promise<string | undefined> {
    let current = path.resolve(directory);
    while (true) {
        if (await isFile(path.join(current, "src", "main.aside"))) return current;
        const parent = path.dirname(current);
        if (parent === current) return undefined;
        current = parent;
    }
}

/** File globs synchronized with aside-lsp so script edits and resource asset changes refresh diagnostics. */
export const WATCHED_FILE_GLOBS = ["**/*.aside", "**/resources/**"] as const;

export interface TaskDisposable {
    dispose(): unknown;
}

export interface TaskProcessEndEvent<TExecution> {
    readonly execution: TExecution;
    readonly exitCode: number | undefined;
}

export interface TaskEndEvent<TExecution> {
    readonly execution: TExecution;
}

export interface TaskRunner<TTask, TExecution> {
    executeTask(task: TTask): Thenable<TExecution>;
    onDidEndTaskProcess(listener: (event: TaskProcessEndEvent<TExecution>) => unknown): TaskDisposable;
    onDidEndTask(listener: (event: TaskEndEvent<TExecution>) => unknown): TaskDisposable;
}

/**
 * Execute a VS Code task and wait for its completion without missing fast exits.
 * Registers process-end and task-end listeners before launching the task, buffers
 * events that arrive before executeTask resolves, and always disposes both listeners.
 */
export async function executeTaskAndWait<TTask, TExecution>(
    tasks: TaskRunner<TTask, TExecution>,
    task: TTask,
): Promise<boolean> {
    let settled = false;
    let execution: TExecution | undefined;
    const pendingProcessEnds = new Map<TExecution, number | undefined>();
    const pendingTaskEnds = new Set<TExecution>();

    let resolveOutcome!: (success: boolean) => void;
    const outcome = new Promise<boolean>(resolve => {
        resolveOutcome = resolve;
    });

    let processListener: TaskDisposable | undefined;
    let taskListener: TaskDisposable | undefined;

    const cleanup = () => {
        processListener?.dispose();
        processListener = undefined;
        taskListener?.dispose();
        taskListener = undefined;
        pendingProcessEnds.clear();
        pendingTaskEnds.clear();
    };

    const finish = (success: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveOutcome(success);
    };

    try {
        processListener = tasks.onDidEndTaskProcess(event => {
            if (execution === undefined) {
                pendingProcessEnds.set(event.execution, event.exitCode);
                return;
            }
            if (event.execution === execution) finish(event.exitCode === 0);
        });

        taskListener = tasks.onDidEndTask(event => {
            if (execution === undefined) {
                pendingTaskEnds.add(event.execution);
                return;
            }
            if (event.execution === execution) finish(false);
        });

        execution = await tasks.executeTask(task);
    } catch (error) {
        settled = true;
        cleanup();
        throw error;
    }

    if (pendingProcessEnds.has(execution)) {
        finish(pendingProcessEnds.get(execution) === 0);
    } else if (pendingTaskEnds.has(execution)) {
        finish(false);
    } else {
        pendingProcessEnds.clear();
        pendingTaskEnds.clear();
    }

    return outcome;
}

/** Select saved file buffers owned by a project, including nested source files. */
export function containsFile(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}
