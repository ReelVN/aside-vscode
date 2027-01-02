import type {
    ClientCapabilities,
    FeatureState,
    ServerCapabilities,
    StaticFeature,
} from "vscode-languageclient";

export interface AdvertisedServerFeatures {
    rename: boolean;
    foldingRange: boolean;
    workspaceSymbol: boolean;
    documentLink: boolean;
    codeAction: boolean;
    formatting: boolean;
    semanticTokens: boolean;
}

const EMPTY_FEATURES: AdvertisedServerFeatures = {
    rename: false,
    foldingRange: false,
    workspaceSymbol: false,
    documentLink: false,
    codeAction: false,
    formatting: false,
    semanticTokens: false,
};

/**
 * Explicitly ensures LSP client capabilities for rename, folding ranges,
 * workspace symbols, document links, and versioned code actions are advertised,
 * and records which capabilities the connected server reports on initialization.
 */
export class AsideCapabilitiesFeature implements StaticFeature {
    private features: AdvertisedServerFeatures = { ...EMPTY_FEATURES };

    constructor(private readonly onInitialized?: (features: AdvertisedServerFeatures) => void) {}

    getState(): FeatureState {
        return { kind: "static" };
    }

    get serverFeatures(): AdvertisedServerFeatures {
        return this.features;
    }

    fillClientCapabilities(capabilities: ClientCapabilities): void {
        capabilities.textDocument ??= {};
        capabilities.workspace ??= {};

        capabilities.textDocument.rename = {
            ...capabilities.textDocument.rename,
            dynamicRegistration: true,
            prepareSupport: true,
            honorsChangeAnnotations: true,
        };

        capabilities.textDocument.foldingRange = {
            ...capabilities.textDocument.foldingRange,
            dynamicRegistration: true,
            lineFoldingOnly: true,
        };

        capabilities.workspace.symbol = {
            ...capabilities.workspace.symbol,
            dynamicRegistration: true,
        };

        capabilities.textDocument.documentLink = {
            ...capabilities.textDocument.documentLink,
            dynamicRegistration: true,
            tooltipSupport: true,
        };

        capabilities.textDocument.codeAction = {
            ...capabilities.textDocument.codeAction,
            dynamicRegistration: true,
            isPreferredSupport: true,
            codeActionLiteralSupport: capabilities.textDocument.codeAction?.codeActionLiteralSupport ?? {
                codeActionKind: {
                    valueSet: ["", "quickfix", "refactor", "source"],
                },
            },
        };

        capabilities.workspace.workspaceEdit = {
            ...capabilities.workspace.workspaceEdit,
            documentChanges: true,
        };
    }

    initialize(capabilities: ServerCapabilities): void {
        this.features = {
            rename: Boolean(capabilities.renameProvider),
            foldingRange: Boolean(capabilities.foldingRangeProvider),
            workspaceSymbol: Boolean(capabilities.workspaceSymbolProvider),
            documentLink: Boolean(capabilities.documentLinkProvider),
            codeAction: Boolean(capabilities.codeActionProvider),
            formatting: Boolean(capabilities.documentFormattingProvider),
            semanticTokens: Boolean(capabilities.semanticTokensProvider),
        };
        this.onInitialized?.(this.features);
    }

    clear(): void {
        this.features = { ...EMPTY_FEATURES };
    }
}

export function formatServerFeatures(features: AdvertisedServerFeatures): string {
    const enabled: string[] = [];
    if (features.codeAction) enabled.push("code actions");
    if (features.rename) enabled.push("rename");
    if (features.foldingRange) enabled.push("folding");
    if (features.workspaceSymbol) enabled.push("workspace symbols");
    if (features.documentLink) enabled.push("document links");
    if (features.formatting) enabled.push("formatting");
    if (features.semanticTokens) enabled.push("semantic tokens");
    return enabled.length > 0 ? enabled.join(", ") : "core language queries";
}
