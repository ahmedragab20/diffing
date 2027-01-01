import { useCallback, useEffect, useSyncExternalStore } from "react";

export type LineDiffType = "word" | "word-alt" | "char" | "none";
export type DiffIndicators = "classic" | "bars" | "none";
export type HunkSeparatorStyle =
	| "simple"
	| "metadata"
	| "line-info"
	| "line-info-basic";
export type LineHoverHighlight = "disabled" | "both" | "number" | "line";

export interface Settings {
	/** Interactive mode used when no explicit output-mode flag is provided. */
	defaultMode: "web" | "tui";
	staged: boolean;
	untracked: boolean;
	diffStyle: "split" | "unified";
	defaultTabSize: number;
	browser?: string;
	theme: string;
	editorIDE?: "default" | "vscode" | "zed" | "vim" | "neovim" | "ghostty";
	lineDiffType: LineDiffType;
	lineWrap: boolean;
	diffIndicators: DiffIndicators;
	showLineNumbers: boolean;
	hunkSeparators: HunkSeparatorStyle;
	lineHoverHighlight: LineHoverHighlight;
	fontSize: number;
	expandContextByDefault: boolean;
	collapsedContextThreshold: number;
	expansionLineCount: number;
	/** Tactile feedback (web-haptics) on interaction. */
	haptics: boolean;
	/** Synthesized audio feedback on interaction. */
	sounds: boolean;
	/** UI font family override. null/undefined = default (Geist Mono from CDN). */
	uiFont?: string | null;
	/** Code/diff/plans font family override. null/undefined = default (JetBrains Mono from CDN). */
	monoFont?: string | null;
	/** UI density — compact tightens padding / control heights. */
	density: "comfortable" | "compact";
	/**
	 * Auto-collapse file cards whose added+deleted line count exceeds this.
	 * Set 0 to disable.
	 */
	autoCollapseLineThreshold: number;
	/**
	 * When true, "Send to agent" warns (and blocks until acknowledged) if any
	 * files in the current diff are still unviewed.
	 */
	requireViewAllBeforeSend: boolean;
	/** Whether the vim-style status bar at the bottom is visible. */
	showStatusBar: boolean;
	savedReplies: SavedReply[];
	ignoreSpaceChange: boolean;
	ignoreAllSpace: boolean;
	/**
	 * Opt-in inline diagnostics (markers) on the in-place edit surface.
	 * Off by default so users who want a noise-free review never see them.
	 */
	editDiagnostics: boolean;
	/**
	 * Opt-in language-server hover and go-to-declaration in the diff.
	 * Off by default; requires a configured language server to do anything.
	 */
	codeIntel: boolean;
	/**
	 * Opt-in ghost-text edit prediction while editing in place. Off by default.
	 * Hold Alt to show a suggestion from the configured AI model.
	 */
	editPrediction: boolean;
	aiModel?: string | null;
	aiReasoningEffort?: string | null;
	aiServiceTier?: string | null;
	aiRailWidth?: number;
	aiPrivacyAcknowledged?: boolean;
	aiSettingsExpanded?: boolean;
}

export interface SavedReply {
	id: string;
	title: string;
	body: string;
}

const DEFAULTS: Settings = {
	defaultMode: "web",
	staged: true,
	untracked: true,
	diffStyle: "split",
	defaultTabSize: 4,
	theme: "rose-pine",
	editorIDE: "default",
	lineDiffType: "word",
	lineWrap: false,
	diffIndicators: "classic",
	showLineNumbers: true,
	hunkSeparators: "line-info",
	lineHoverHighlight: "both",
	fontSize: 14,
	expandContextByDefault: false,
	collapsedContextThreshold: 10,
	expansionLineCount: 20,
	haptics: true,
	sounds: true,
	uiFont: null,
	monoFont: null,
	density: "comfortable",
	autoCollapseLineThreshold: 400,
	requireViewAllBeforeSend: false,
	showStatusBar: true,
	savedReplies: [],
	ignoreSpaceChange: false,
	ignoreAllSpace: false,
	editDiagnostics: false,
	codeIntel: true,
	editPrediction: false,
	aiModel: null,
	aiReasoningEffort: null,
	aiServiceTier: null,
	aiRailWidth: 360,
	aiPrivacyAcknowledged: false,
	aiSettingsExpanded: false,
};

const MONO_FALLBACK =
	'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace';

/** Returns the fully-resolved font-family CSS value for code/diff rendering. */
export function resolveMonoFont(monoFont?: string | null): string {
	return monoFont
		? `"${monoFont}", ${MONO_FALLBACK}`
		: `"JetBrains Mono", ${MONO_FALLBACK}`;
}

type SettingsSnapshot = {
	settings: Settings;
	loaded: boolean;
};

const INITIAL_SNAPSHOT: SettingsSnapshot = {
	settings: DEFAULTS,
	loaded: false,
};

let snapshot: SettingsSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();
let loadPromise: Promise<void> | null = null;
let loadGeneration = 0;
let pendingPatch: Partial<Settings> = {};
let preLoadFlushedPatch: Partial<Settings> = {};
let preLoadAiPatch: Partial<Settings> = {};
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let globalListenersAttached = false;

function emit() {
	for (const listener of listeners) listener();
}

function flushPendingSettings(keepalive = false) {
	if (persistTimer) {
		clearTimeout(persistTimer);
		persistTimer = null;
	}
	if (Object.keys(pendingPatch).length === 0) return;
	const patch = pendingPatch;
	if (!snapshot.loaded) {
		preLoadFlushedPatch = { ...preLoadFlushedPatch, ...patch };
	}
	pendingPatch = {};
	fetch("/api/settings", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(patch),
		...(keepalive ? { keepalive: true } : {}),
	}).catch(() => {});
}

function applyPatch(patch: Partial<Settings>, persist: boolean) {
	snapshot = { ...snapshot, settings: { ...snapshot.settings, ...patch } };
	if (persist) {
		if (Object.keys(patch).length > 0) {
			pendingPatch = { ...pendingPatch, ...patch };
			if (persistTimer) clearTimeout(persistTimer);
			persistTimer = setTimeout(() => flushPendingSettings(false), 300);
		}
	} else if (!snapshot.loaded) {
		preLoadAiPatch = { ...preLoadAiPatch, ...patch };
	}
	emit();
}

function onAiSettings(event: Event) {
	const patch = (event as CustomEvent<Partial<Settings>>).detail;
	if (!patch) return;
	// AiProvider spans every route and writes directly to PUT /api/settings, so
	// mirror its patch into the shared store without re-persisting it.
	applyPatch(patch, false);
}

function onPageHide() {
	flushPendingSettings(true);
}

function onVisibilityChange() {
	if (typeof document !== "undefined" && document.visibilityState === "hidden") {
		flushPendingSettings(true);
	}
}

function ensureGlobalListeners() {
	if (globalListenersAttached || typeof window === "undefined") return;
	globalListenersAttached = true;
	window.addEventListener("diffing-ai-settings", onAiSettings);
	window.addEventListener("pagehide", onPageHide);
	if (typeof document !== "undefined") {
		document.addEventListener("visibilitychange", onVisibilityChange);
	}
}

function detachGlobalListeners() {
	if (!globalListenersAttached || typeof window === "undefined") return;
	globalListenersAttached = false;
	window.removeEventListener("diffing-ai-settings", onAiSettings);
	window.removeEventListener("pagehide", onPageHide);
	if (typeof document !== "undefined") {
		document.removeEventListener("visibilitychange", onVisibilityChange);
	}
}

function subscribe(listener: () => void) {
	ensureGlobalListeners();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot(): SettingsSnapshot {
	return snapshot;
}

function getServerSnapshot(): SettingsSnapshot {
	return INITIAL_SNAPSHOT;
}

function ensureLoaded() {
	if (snapshot.loaded || loadPromise) return;
	const gen = loadGeneration;
	loadPromise = fetch("/api/settings")
		.then((res) => res.json())
		.then((data) => {
			if (gen !== loadGeneration) return;
			snapshot = {
				settings: {
					...DEFAULTS,
					...data,
					...preLoadAiPatch,
					...preLoadFlushedPatch,
					...pendingPatch,
				},
				loaded: true,
			};
			preLoadAiPatch = {};
			preLoadFlushedPatch = {};
			emit();
		})
		.catch(() => {
			if (gen !== loadGeneration) return;
			snapshot = { ...snapshot, loaded: true };
			preLoadAiPatch = {};
			preLoadFlushedPatch = {};
			emit();
		});
}

/** Reset the shared settings store between Vitest test cases. */
export function resetSettingsStoreForTest() {
	loadGeneration += 1;
	if (persistTimer) {
		clearTimeout(persistTimer);
		persistTimer = null;
	}
	loadPromise = null;
	pendingPatch = {};
	preLoadFlushedPatch = {};
	preLoadAiPatch = {};
	snapshot = INITIAL_SNAPSHOT;
	detachGlobalListeners();
	emit();
}

export function useSettings() {
	const state = useSyncExternalStore(
		subscribe,
		getSnapshot,
		getServerSnapshot,
	);

	useEffect(() => {
		ensureGlobalListeners();
		ensureLoaded();
	}, []);

	const updateSettings = useCallback((patch: Partial<Settings>) => {
		applyPatch(patch, true);
	}, []);

	return {
		settings: state.settings,
		loaded: state.loaded,
		updateSettings,
	};
}
