import * as path from "node:path";
import { access, constants, stat } from "node:fs/promises";

export type ServerSource = "configured" | "path" | "bundled";

export interface ResolvedServer {
    command: string;
    label: string;
    source: ServerSource;
}

export interface ServerDiscoveryOptions {
    configured: string;
    bundled: string;
    workspaceRoot?: string;
    pathEnv?: string;
    platform?: NodeJS.Platform;
}

export type ServerResolution =
    | { ok: true; server: ResolvedServer }
    | { ok: false; reason: "configured-missing" | "not-found"; message: string };

export function executableName(name: string, platform: NodeJS.Platform = process.platform): string {
    if (platform === "win32" && !name.toLowerCase().endsWith(".exe")) return `${name}.exe`;
    return name;
}

function hasPathSeparator(value: string): boolean {
    return value.includes("/") || value.includes("\\");
}

async function isExecutableFile(candidate: string, platform: NodeJS.Platform): Promise<boolean> {
    try {
        const info = await stat(candidate);
        if (!info.isFile()) return false;
        if (platform !== "win32") await access(candidate, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

async function configuredExecutable(resolved: string, platform: NodeJS.Platform): Promise<string | undefined> {
    if (await isExecutableFile(resolved, platform)) return resolved;
    const suffixed = executableName(resolved, platform);
    if (suffixed !== resolved && await isExecutableFile(suffixed, platform)) return suffixed;
    return undefined;
}

/** Search PATH directories in order for the first matching executable name. */
export async function findExecutableOnPath(
    names: readonly string[],
    pathEnv: string = process.env.PATH ?? "",
    platform: NodeJS.Platform = process.platform,
): Promise<{ command: string; name: string } | undefined> {
    const delimiter = platform === "win32" ? ";" : ":";
    const directories = pathEnv
        .split(delimiter)
        .map(entry => entry.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
    for (const rawName of names) {
        const fileName = executableName(rawName, platform);
        for (const directory of directories) {
            const candidate = path.resolve(directory, fileName);
            if (await isExecutableFile(candidate, platform)) {
                return { command: candidate, name: rawName };
            }
        }
    }
    return undefined;
}

/** Resolve the Aside language server executable in priority order: configured > PATH (reel-lsp, aside-lsp) > bundled. */
export async function resolveServerCommand(options: ServerDiscoveryOptions): Promise<ServerResolution> {
    const platform = options.platform ?? process.platform;
    const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
    const configured = options.configured.trim();

    if (configured) {
        if (hasPathSeparator(configured)) {
            const resolved = path.isAbsolute(configured)
                ? configured
                : path.resolve(options.workspaceRoot ?? process.cwd(), configured);
            const command = await configuredExecutable(resolved, platform);
            if (command) {
                return { ok: true, server: { command, label: path.basename(command), source: "configured" } };
            }
            return {
                ok: false,
                reason: "configured-missing",
                message: `Configured language server not found at "${resolved}". Check aside.server.path in Settings.`,
            };
        }
        const found = await findExecutableOnPath([configured], pathEnv, platform);
        if (found) {
            return { ok: true, server: { command: found.command, label: found.name, source: "configured" } };
        }
        return {
            ok: false,
            reason: "configured-missing",
            message: `Configured language server "${configured}" was not found on PATH. Check aside.server.path in Settings.`,
        };
    }

    const installed = await findExecutableOnPath(["reel-lsp", "aside-lsp"], pathEnv, platform);
    if (installed) {
        return { ok: true, server: { command: installed.command, label: installed.name, source: "path" } };
    }

    if (await isExecutableFile(options.bundled, platform)) {
        return { ok: true, server: { command: options.bundled, label: path.basename(options.bundled), source: "bundled" } };
    }

    return {
        ok: false,
        reason: "not-found",
        message: "No Aside language server found. Install reel-lsp or aside-lsp on PATH, or set aside.server.path in Settings.",
    };
}

/** Resolve the Reel CLI executable for Aside: Run Project before spawning a build task. */
export async function resolveReelExecutable(
    configured: string,
    workspaceRoot?: string,
    pathEnv: string = process.env.PATH ?? "",
    platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true; command: string } | { ok: false; message: string }> {
    const target = configured.trim() || "reel";
    if (hasPathSeparator(target)) {
        const resolved = path.isAbsolute(target)
            ? target
            : path.resolve(workspaceRoot ?? process.cwd(), target);
        const command = await configuredExecutable(resolved, platform);
        if (command) return { ok: true, command };
        return {
            ok: false,
            message: `Reel CLI executable not found at "${resolved}". Check aside.reel.path in Settings.`,
        };
    }
    const found = await findExecutableOnPath([target], pathEnv, platform);
    if (found) return { ok: true, command: found.command };
    return {
        ok: false,
        message: `Reel CLI "${target}" was not found on PATH. Add the Reel bin directory to PATH or set aside.reel.path in Settings.`,
    };
}
