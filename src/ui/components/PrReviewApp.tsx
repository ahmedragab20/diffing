import { CommentActionsProvider, type CommentActions } from "./CommentActionsProvider";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ComponentProps,
} from "react";
import {
  getFiletypeFromFileName,
  parsePatchFiles,
  preloadHighlighter,
} from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs";
import { useWorkerPool } from "@pierre/diffs/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  GitCompare,
  GitPullRequest,
  MessageCircle,
} from "lucide-react";
import type { ReviewComment } from "../../lib/types";
import type { PrExistingComment, PrSession } from "../../lib/pr-session";
import { useDiff, type BinaryFileInfo } from "../hooks/useDiff";
import {
  usePrCommentSync,
  usePrComments,
  usePrSession,
  useRefreshPrSession,
  type SubmitPrReviewResult,
} from "../hooks/usePrSession";
import {
  resolveMonoFont,
  useSettings,
  type Settings,
} from "../hooks/useSettings";
import { useApplyFonts } from "../hooks/useApplyFonts";
import { useViewed } from "../hooks/useViewed";
import { useScrollToNextFile } from "../hooks/useScrollToNextFile";
import { cancelDiffNavigation, navigateToFile } from "../lib/diffNavigation";
import { useDiffSearch, buildFileSearchCorpus } from "../hooks/useDiffSearch";
import { useFileSearch } from "../hooks/useFileSearch";
import { useViewportActiveFileTracking } from "../hooks/useViewportActiveFile";
import { HapticsProvider } from "../hooks/useHaptics";
import { useDiffReviewKeymaps } from "../hooks/useDiffReviewKeymaps";
import { useSearchSession } from "../hooks/useSearchSession";
import { buildChangedLineKeys, buildDiffFileSet } from "../lib/diffIndex";
import { reconcileDiffFiles } from "../lib/reconcileDiffFiles";
import {
  parseExtensionFilter,
  matchesExtensionFilter,
  normalizeExtensions,
} from "../lib/extensionFilter";
import type { FileTreeChipFilter } from "./FileTree";
import type { Scope } from "../lib/searchTypes";
import { getUiStateItem, setUiStateItem } from "../utils/uiState";
import { SHIKI_THEME_MAP, scrollToLine } from "../utils";
import { navigate } from "../router";
import { DiffViewer, sortFilesByName } from "./DiffViewer";
import { FileTree } from "./FileTree";
import { CommentTracker } from "./CommentTracker";
import { FontPickerModal } from "./FontPickerModal";
import { PrReviewToolbar } from "./PrReviewToolbar";
import { PrReviewActivity } from "./PrReviewActivity";
import { PrConversationInbox } from "./PrConversationInbox";
import { PrReviewSummaryBanner } from "./PrReviewSummaryBanner";
import { PrReviewSection } from "./PrReviewSection";
import { PrCommitNavigator } from "./PrCommitNavigator";
import { usePrCommits } from "../hooks/usePrCommits";
import { commentsMissingFromPatch } from "../../lib/pr-conversation-inbox";
import { buildPrTimeline } from "../../lib/pr-timeline";
import { PrConversationTimeline } from "./PrConversationTimeline";
import { PrSubmittedToast } from "./PrSubmittedToast";
import { SearchPalette } from "./SearchPalette";
import { ShortcutsHelpModal } from "./ShortcutsHelpModal";
import { ThemeModal } from "./ThemeModal";
import { VimStatusBar } from "./VimStatusBar";
import { AiAssistantRail, type AiAssistantRailHandle } from "../ai/AiAssistantRail";
import { diffReviewContextForAi } from "../ai/diffContext";
import {
  askAboutActiveFile,
  openAskAiNewConversation,
  restoreAiRailFocus,
  toggleAskAiRail,
} from "../ai/aiRailToggle";
import type { AiDiffSelection } from "../../lib/ai/types";
import type { CodeIntelSource } from "../../lib/code-intel-source";
import { useCodeIntelCapabilities } from "../hooks/useCodeIntel";
import { DefinitionPeek } from "./DefinitionPeek";

const EMPTY_TAB_SIZE_MAP: Record<string, number> = {};
const EMPTY_BINARY_FILES = new Map<string, BinaryFileInfo>();

/**
 * Keep the previous per-file list when its items are unchanged so a comment
 * landing on one file doesn't hand every other memoized card a fresh array.
 * Pierre compares `lineAnnotations` by reference and force-rebuilds the whole
 * diff DOM on any new identity, so this is what keeps untouched files still.
 */
function reuseUnchangedLists<T>(
  prev: Map<string, T[]>,
  next: Map<string, T[]>,
  same: (a: T, b: T) => boolean,
): Map<string, T[]> {
  for (const [key, list] of next) {
    const before = prev.get(key);
    if (
      before &&
      before.length === list.length &&
      before.every((item, index) => same(item, list[index]))
    )
      next.set(key, before);
  }
  return next;
}

/** GitHub-specific variant of the main review shell. */
export function PrReviewApp() {
  const poolManager = useWorkerPool();
  const queryClient = useQueryClient();
  const { settings, loaded, updateSettings } = useSettings();
  const codeIntelCapabilities = useCodeIntelCapabilities();
  const [, startTransition] = useTransition();
  const {
    session,
    loaded: sessionLoaded,
    error: sessionError,
  } = usePrSession();
  const refreshPr = useRefreshPrSession();
  usePrCommentSync(sessionLoaded && !!session);
  const {
    comments,
    addComment,
    removeComment,
    addReply,
    resolveComment,
    unresolveComment,
    editComment,
  } = usePrComments(sessionLoaded && !!session);
  const {
    patch: fullPatch,
    prHeadSha,
    prMergeBaseSha,
    loading: fullLoading,
    refreshing: fullRefreshing,
    error: fullError,
    retry: retryFullDiff,
  } = useDiff({ staged: false, untracked: false }, sessionLoaded && !!session);
  const fullReview = useViewed();
  const commitReview = usePrCommits(session);
  const { selectedSha } = commitReview;
  const patch = selectedSha ? commitReview.patch : fullPatch;
  const loading = selectedSha ? commitReview.diffLoading : fullLoading;
  const error = selectedSha ? commitReview.diffError?.message : fullError;
  const { viewedFiles, setViewed } = selectedSha ? commitReview : fullReview;
  const visibleComments = selectedSha ? [] : comments;

  const [activeFile, setActiveFile] = useState<string | null>(null);
  /**
   * Timestamp of the last *explicit* active-file selection (click, J/K) plus
   * the programmatic smooth scrolls they trigger. Fed to
   * `useViewportActiveFileTracking` so scroll-derived detection cannot
   * flicker the active file mid-animation.
   */
  const explicitActiveFileRef = useRef(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    const stored = getUiStateItem("diffing-sidebar-collapsed");
    if (stored != null) return stored === "true";
    return typeof window !== "undefined" && window.innerWidth <= 768;
  });
  const [sidebarWidth, setSidebarWidth] = useState(
    () => Number(getUiStateItem("diffing-sidebar-width")) || 320,
  );
  const [commentPanelHeight, setCommentPanelHeight] = useState(
    () => Number(getUiStateItem("diffing-comment-panel-height")) || 220,
  );
  const [appliedExtensions, setAppliedExtensions] = useState<string[]>(() =>
    parseExtensionFilter(getUiStateItem("diffing-pr-extension-filter") ?? ""),
  );
  const [chipFilter, setChipFilter] = useState<FileTreeChipFilter>(() => {
    const stored = getUiStateItem("diffing-pr-chip-filter");
    return stored === "unviewed" || stored === "has-comments" ? stored : "all";
  });
  const [palette, setPalette] = useState<{
    open: boolean;
    scope: Scope;
    changedOnly: boolean;
  }>({
    open: false,
    scope: "files",
    changedOnly: false,
  });
  const lastChangedOnlyRef = useRef(true);
  const [themeModalOpen, setThemeModalOpen] = useState(false);
  const [uiFontModalOpen, setUiFontModalOpen] = useState(false);
  const [monoFontModalOpen, setMonoFontModalOpen] = useState(false);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const [submissionToast, setSubmissionToast] =
    useState<SubmitPrReviewResult | null>(null);
  const [aiRailOpen, setAiRailOpen] = useState(false);
  const [aiSelections, setAiSelections] = useState<AiDiffSelection[]>([]);
  const aiRailRef = useRef<AiAssistantRailHandle>(null);
  const aiPreviousFocusRef = useRef<HTMLElement | null>(null);
  const [timelineCursor, setTimelineCursor] = useState(0);

  const appRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarGuideRef = useRef<HTMLDivElement>(null);
  const sidebarWidthRef = useRef(sidebarWidth);
  const commentPanelHeightRef = useRef(commentPanelHeight);
  sidebarWidthRef.current = sidebarWidth;
  commentPanelHeightRef.current = commentPanelHeight;

  useApplyFonts(loaded, settings.uiFont, settings.monoFont);

  const prevFilesRef = useRef<FileDiffMetadata[]>([]);
  const files = useMemo<FileDiffMetadata[]>(() => {
    if (!patch) {
      prevFilesRef.current = [];
      return [];
    }
    try {
      const seen = new Set<string>();
      const parsed = parsePatchFiles(patch)
        .flatMap((part) => part.files)
        .filter((file) => {
          if (seen.has(file.name)) return false;
          seen.add(file.name);
          return true;
        })
        .sort(sortFilesByName);
      const reconciled = reconcileDiffFiles(prevFilesRef.current, parsed);
      prevFilesRef.current = reconciled;
      return reconciled;
    } catch {
      return [];
    }
  }, [patch]);
  const codeIntelSources = useMemo(() => {
    const source: CodeIntelSource = { kind: "pr", revision: selectedSha ?? prHeadSha, parentRevision: selectedSha ? commitReview.selectedCommit?.parents[0] : prMergeBaseSha };
    return new Map(files.map((file) => [file.name, source]));
  }, [files, selectedSha, commitReview.selectedCommit, prHeadSha, prMergeBaseSha]);

  const existingComments = selectedSha ? undefined : session?.existingComments;
  // TanStack structurally shares query data, so unchanged comment objects keep
  // their identity across syncs; reuse per-file arrays built from them too.
  const existingCommentsByFileRef = useRef(
    new Map<string, PrExistingComment[]>(),
  );
  const existingCommentsByFile = useMemo(() => {
    const map = new Map<string, PrExistingComment[]>();
    for (const comment of existingComments ?? []) {
      const list = map.get(comment.path) ?? [];
      list.push(comment);
      map.set(comment.path, list);
    }
    const reused = reuseUnchangedLists(
      existingCommentsByFileRef.current,
      map,
      (a, b) => a === b,
    );
    existingCommentsByFileRef.current = reused;
    return reused;
  }, [existingComments]);

  const inboxComments = useMemo(
    () =>
      commentsMissingFromPatch(
        session?.existingComments ?? [],
        // In commit focus all head-anchored threads remain in the disclosure.
        selectedSha ? [] : files.map((file) => file.name),
      ),
    [session?.existingComments, selectedSha, files],
  );

  const timelineItems = useMemo(
    () =>
      session
        ? buildPrTimeline(session).filter(
            (item) => item.kind !== "pr-description" && item.kind !== "review",
          )
        : [],
    [session],
  );
  const timelinePageSize = 20;
  const timelinePage = timelineItems.slice(
    timelineCursor,
    timelineCursor + timelinePageSize,
  );

  const commentCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const comment of visibleComments)
      counts[comment.filePath] = (counts[comment.filePath] ?? 0) + 1;
    for (const comment of existingComments ?? [])
      counts[comment.path] = (counts[comment.path] ?? 0) + 1;
    return counts;
  }, [comments, selectedSha, existingComments]);

  const filteredFiles = useMemo(() => {
    let next = files;
    if (appliedExtensions.length > 0)
      next = next.filter((file) =>
        matchesExtensionFilter(file.name, appliedExtensions),
      );
    if (chipFilter === "unviewed")
      next = next.filter((file) => !viewedFiles.has(file.name));
    if (chipFilter === "has-comments")
      next = next.filter((file) => (commentCounts[file.name] ?? 0) > 0);
    return next;
  }, [files, appliedExtensions, chipFilter, viewedFiles, commentCounts]);

  // Keep the "active file" (⌘F target, tree highlight, status bar) in sync
  // with the file the user is actually looking at: the card under the mouse,
  // or the card with the most visible height in the viewport.
  useViewportActiveFileTracking(
    filteredFiles,
    activeFile,
    setActiveFile,
    explicitActiveFileRef,
    undefined,
    !loading,
  );

  type DraftAnnotation = {
    side: ReviewComment["side"];
    lineNumber: number;
    metadata: ReviewComment;
  };
  const fileAnnotationsRef = useRef(new Map<string, DraftAnnotation[]>());
  const fileAnnotations = useMemo(() => {
    const map = new Map<string, DraftAnnotation[]>();
    for (const comment of visibleComments) {
      const list = map.get(comment.filePath) ?? [];
      list.push({
        side: comment.side,
        lineNumber: comment.lineNumber,
        metadata: comment,
      });
      map.set(comment.filePath, list);
    }
    // side/lineNumber derive from the comment, so comment identity is enough.
    const reused = reuseUnchangedLists(
      fileAnnotationsRef.current,
      map,
      (a, b) => a.metadata === b.metadata,
    );
    fileAnnotationsRef.current = reused;
    return reused;
  }, [comments, selectedSha]);

  const diffSearchEntries = useDiffSearch(filteredFiles);
  // Find-in-file corpus: changed lines + unchanged context lines.
  const fileSearchCorpus = useMemo(
    () => buildFileSearchCorpus(filteredFiles),
    [filteredFiles],
  );
  const fileSearch = useFileSearch(fileSearchCorpus);
  const openFileSearch = useCallback(
    (path: string) => fileSearch.open(path),
    [fileSearch],
  );
  const searchNavContext = useMemo(
    () => ({
      diffFileSet: buildDiffFileSet(filteredFiles),
      changedKeys: buildChangedLineKeys(diffSearchEntries),
      customMode: true,
      staged: false,
    }),
    [filteredFiles, diffSearchEntries],
  );
  const monoFontFamily = useMemo(
    () => resolveMonoFont(settings.monoFont),
    [settings.monoFont],
  );
  const emptyUntracked = useMemo(() => new Set<string>(), []);

  const selectCommit = useCallback(
    (sha: string | null) => {
      cancelDiffNavigation();
      commitReview.select(sha);
      setActiveFile(null);
      setAiSelections([]);
      fileSearch.close();
    },
    [commitReview.select, fileSearch.close],
  );

  useEffect(() => {
    setActiveFile(null);
    setAiSelections([]);
  }, [selectedSha, session?.headSha]);

  const handleFileClick = useCallback((filePath: string) => {
    explicitActiveFileRef.current = Date.now();
    setActiveFile(filePath);
    navigateToFile(filePath);
  }, []);

  useEffect(() => {
    const onJump = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          filePath?: string;
          line?: number;
          side?: "additions" | "deletions";
        }>
      ).detail;
      if (!detail?.filePath || !detail.line) return;
      handleFileClick(detail.filePath);
      scrollToLine(detail.filePath, detail.line, detail.side ?? "additions");
    };
    window.addEventListener("diffing-jump-to-line", onJump);
    return () => window.removeEventListener("diffing-jump-to-line", onJump);
  }, [handleFileClick]);

  const scrollToNextFile = useScrollToNextFile(filteredFiles);
  useEffect(() => () => cancelDiffNavigation(), []);

  const handleViewedChange = useCallback(
    (filePath: string, viewed: boolean) => {
      setViewed(filePath, viewed);
      if (viewed) {
        explicitActiveFileRef.current = Date.now();
        scrollToNextFile(filePath);
      }
    },
    [setViewed, scrollToNextFile],
  );

  const replyToExisting = useCallback(
    async (commentId: number, body: string) => {
      const response = await fetch(
        `/api/gh/existing-comments/${commentId}/replies`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body }),
        },
      );
      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok)
        throw new Error(data.error || `HTTP ${response.status}`);
      await queryClient.invalidateQueries({ queryKey: ["pr-session"] });
    },
    [queryClient],
  );

  const mutateExistingComment = useCallback(
    async (method: "PATCH" | "DELETE", commentId: number, body?: string) => {
      const response = await fetch(`/api/gh/existing-comments/${commentId}`, {
        method,
        headers:
          body == null ? undefined : { "Content-Type": "application/json" },
        body: body == null ? undefined : JSON.stringify({ body }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok)
        throw new Error(data.error || `HTTP ${response.status}`);
      await queryClient.invalidateQueries({ queryKey: ["pr-session"] });
    },
    [queryClient],
  );

  const applyExistingSuggestion = useCallback(
    async (commentId: number) => {
      const response = await fetch(
        `/api/gh/existing-comments/${commentId}/apply-suggestion`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedHeadSha: session?.headSha }),
        },
      );
      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok)
        throw new Error(data.error || `HTTP ${response.status}`);
      await queryClient.invalidateQueries({ queryKey: ["pr-session"] });
    },
    [queryClient, session?.headSha],
  );

  const setExistingThreadResolved = useCallback(
    async (threadId: string, resolved: boolean) => {
      const response = await fetch(
        `/api/gh/review-threads/${encodeURIComponent(threadId)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resolved }),
        },
      );
      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok)
        throw new Error(data.error || `HTTP ${response.status}`);
      await queryClient.invalidateQueries({ queryKey: ["pr-session"] });
    },
    [queryClient],
  );

  const editExisting = useCallback(
    (id: number, body: string) => mutateExistingComment("PATCH", id, body),
    [mutateExistingComment],
  );
  const deleteExisting = useCallback(
    (id: number) => mutateExistingComment("DELETE", id),
    [mutateExistingComment],
  );
  const commentActions = useMemo<CommentActions>(
    () => ({
      addReply: (id, body) => addReply({ id, body }),
      resolveComment,
      unresolveComment,
      editComment,
    }),
    [addReply, resolveComment, unresolveComment, editComment],
  );

  const handleSidebarResizeStart = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidthRef.current;
    const sidebarLeft = sidebarRef.current?.getBoundingClientRect().left ?? 0;
    let latestWidth = startWidth;
    const move = (nextEvent: MouseEvent) => {
      latestWidth = Math.max(
        240,
        Math.min(640, startWidth + nextEvent.clientX - startX),
      );
      if (sidebarGuideRef.current)
        sidebarGuideRef.current.style.transform = `translateX(${sidebarLeft + latestWidth}px)`;
    };
    const up = () => {
      sidebarGuideRef.current?.classList.remove("sidebar-resize-guide-active");
      setSidebarWidth(latestWidth);
      setUiStateItem("diffing-sidebar-width", String(latestWidth));
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    sidebarGuideRef.current?.classList.add("sidebar-resize-guide-active");
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  const handleCommentResizeStart = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = commentPanelHeightRef.current;
    let latestHeight = startHeight;
    const move = (nextEvent: MouseEvent) => {
      latestHeight = Math.max(
        100,
        Math.min(600, startHeight + startY - nextEvent.clientY),
      );
      appRef.current?.style.setProperty(
        "--comment-panel-height",
        `${latestHeight}px`,
      );
    };
    const up = () => {
      setCommentPanelHeight(latestHeight);
      setUiStateItem("diffing-comment-panel-height", String(latestHeight));
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  }, []);

  useEffect(() => {
    setUiStateItem("diffing-sidebar-collapsed", String(sidebarCollapsed));
  }, [sidebarCollapsed]);
  useEffect(
    () =>
      setUiStateItem(
        "diffing-pr-extension-filter",
        appliedExtensions.join(","),
      ),
    [appliedExtensions],
  );
  useEffect(
    () => setUiStateItem("diffing-pr-chip-filter", chipFilter),
    [chipFilter],
  );

  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("theme-switching");
    root.setAttribute("data-theme", settings.theme || "rose-pine");
    root.setAttribute("data-density", settings.density || "comfortable");
    const frame = requestAnimationFrame(() =>
      requestAnimationFrame(() => root.classList.remove("theme-switching")),
    );
    return () => cancelAnimationFrame(frame);
  }, [settings.theme, settings.density]);

  const shikiConfig = useMemo(
    () =>
      SHIKI_THEME_MAP[settings.theme || "rose-pine"] ||
      SHIKI_THEME_MAP["rose-pine"],
    [settings.theme],
  );
  const diffLanguages = useMemo(
    () =>
      Array.from(
        new Set(
          files
            .flatMap((file) => [
              getFiletypeFromFileName(file.name),
              file.prevName ? getFiletypeFromFileName(file.prevName) : null,
            ])
            .filter(
              (lang): lang is Exclude<typeof lang, null> =>
                lang != null && lang !== "text",
            ),
        ),
      ),
    [files],
  );
  useEffect(() => {
    if (!poolManager) return;
    poolManager
      .setRenderOptions({
        theme: {
          dark:
            shikiConfig.type === "dark" ? shikiConfig.themeName : "rose-pine",
          light:
            shikiConfig.type === "light"
              ? shikiConfig.themeName
              : "github-light",
        },
        useTokenTransformer: settings.codeIntel === true,
      })
      .catch(() => {});
  }, [poolManager, shikiConfig, settings.codeIntel]);
  useEffect(() => {
    const dark =
      shikiConfig.type === "dark" ? shikiConfig.themeName : "rose-pine";
    const light =
      shikiConfig.type === "light" ? shikiConfig.themeName : "github-light";
    preloadHighlighter({
      themes: Array.from(new Set([dark, light])),
      langs: diffLanguages,
    }).catch(() => {});
  }, [shikiConfig, diffLanguages]);

  useEffect(() => {
    if (!session) return;
    document.title = `${session.owner}/${session.repo}#${session.pullNumber} · diffing`;
    return () => {
      document.title = "diffing";
    };
  }, [session]);

  const navigateFile = useCallback(
    (direction: "next" | "prev") => {
      if (filteredFiles.length === 0) return;
      const currentIndex = activeFile
        ? filteredFiles.findIndex((file) => file.name === activeFile)
        : -1;
      const nextIndex =
        direction === "next"
          ? Math.min(currentIndex + 1, filteredFiles.length - 1)
          : Math.max(currentIndex - 1, 0);
      const next = filteredFiles[Math.max(0, nextIndex)];
      if (next) handleFileClick(next.name);
    },
    [activeFile, filteredFiles, handleFileClick],
  );

  const toggleActiveViewed = useCallback(() => {
    if (!activeFile) return;
    handleViewedChange(activeFile, !viewedFiles.has(activeFile));
  }, [activeFile, handleViewedChange, viewedFiles]);

  const {
    setSnapshot: setSearchSnapshot,
    nextHit,
    prevHit,
    statusMessage: searchStatusMessage,
  } = useSearchSession(searchNavContext, handleFileClick);

  const openPalette = useCallback(
    (scope: Scope) => {
      // Match TUI: shortcut opens start changed-only (`/` → All, `f`/`gs` scoped).
      // Repository search answers against the PR head, not a historical commit.
      selectCommit(null);
      setPalette({ open: true, scope, changedOnly: true });
    },
    [selectCommit],
  );

  const togglePalette = useCallback(() => {
    selectCommit(null);
    setPalette((value) =>
      value.open
        ? { ...value, open: false }
        : { open: true, scope: "all", changedOnly: lastChangedOnlyRef.current },
    );
  }, [selectCommit]);

  const handleChangedOnlyPreference = useCallback((changedOnly: boolean) => {
    lastChangedOnlyRef.current = changedOnly;
    setPalette((value) => ({ ...value, changedOnly }));
  }, []);

  const addSelectionToAsk = useCallback((selection: AiDiffSelection) => {
    setAiSelections((current) => {
      const key = `${selection.filePath}:${selection.side}:${selection.startLine}:${selection.endLine}`;
      if (
        current.some(
          (item) =>
            `${item.filePath}:${item.side}:${item.startLine}:${item.endLine}` ===
            key,
        )
      )
        return current;
      return [...current, selection].slice(-8);
    });
    setAiRailOpen(true);
  }, []);

  const closeAiRail = useCallback(() => {
    setAiRailOpen(false);
    restoreAiRailFocus(aiPreviousFocusRef);
  }, []);

  const toggleAiAssistant = useCallback(() => {
    toggleAskAiRail({
      open: aiRailOpen,
      setOpen: setAiRailOpen,
      railRef: aiRailRef,
      previousFocusRef: aiPreviousFocusRef,
    });
  }, [aiRailOpen]);

  const openAiNewConversation = useCallback(() => {
    openAskAiNewConversation({
      setOpen: setAiRailOpen,
      railRef: aiRailRef,
      previousFocusRef: aiPreviousFocusRef,
    });
  }, []);

  const askAboutFile = useCallback(() => {
    askAboutActiveFile({
      filePath: activeFile,
      setOpen: setAiRailOpen,
      railRef: aiRailRef,
      previousFocusRef: aiPreviousFocusRef,
    });
  }, [activeFile]);

  const overlayOpen =
    palette.open ||
    shortcutsHelpOpen ||
    themeModalOpen ||
    uiFontModalOpen ||
    monoFontModalOpen;

  const keymapActions = useMemo(
    () => ({
      onNavigateFile: navigateFile,
      onToggleViewed: toggleActiveViewed,
      onToggleDiffStyle: () =>
        updateSettings({
          diffStyle: settings.diffStyle === "split" ? "unified" : "split",
        }),
      onCycleTabSize: () => {
        const sizes = [2, 4, 8];
        updateSettings({
          defaultTabSize:
            sizes[(sizes.indexOf(settings.defaultTabSize) + 1) % sizes.length],
        });
      },
      onToggleSidebar: () => setSidebarCollapsed((value) => !value),
      onToggleLineWrap: () => updateSettings({ lineWrap: !settings.lineWrap }),
      onToggleLineNumbers: () =>
        updateSettings({ showLineNumbers: !settings.showLineNumbers }),
      onCycleDiffIndicators: () => {
        const order: Settings["diffIndicators"][] = ["classic", "bars", "none"];
        updateSettings({
          diffIndicators:
            order[(order.indexOf(settings.diffIndicators) + 1) % order.length],
        });
      },
      onCycleLineDiffType: () => {
        const order: Settings["lineDiffType"][] = [
          "word",
          "word-alt",
          "char",
          "none",
        ];
        updateSettings({
          lineDiffType:
            order[(order.indexOf(settings.lineDiffType) + 1) % order.length],
        });
      },
      onOpenPalette: openPalette,
      onTogglePalette: togglePalette,
      onOpenFileSearch: activeFile
        ? () => fileSearch.open(activeFile)
        : undefined,
      // Escape while a find-in-file bar is open closes ONLY the search — even
      // when the bar's input is not focused — never anything else.
      onCloseFileSearch:
        !overlayOpen && fileSearch.filePath ? fileSearch.close : undefined,
      onNextSearchHit: fileSearch.filePath ? fileSearch.next : nextHit,
      onPrevSearchHit: fileSearch.filePath ? fileSearch.prev : prevHit,
      onOpenTheme: () => setThemeModalOpen(true),
      onOpenShortcuts: () => setShortcutsHelpOpen(true),
      onOpenSendReview: overlayOpen
        ? undefined
        : () => {
            document
              .querySelector<HTMLButtonElement>(".pr-review-toolbar .send-review-btn")
              ?.click();
          },
      onToggleAiAssistant: toggleAiAssistant,
      onOpenAiNewConversation: openAiNewConversation,
      onAskAboutActiveFile: askAboutFile,
    }),
    [
      navigateFile,
      settings.defaultTabSize,
      settings.diffIndicators,
      settings.diffStyle,
      settings.lineDiffType,
      settings.lineWrap,
      settings.showLineNumbers,
      toggleActiveViewed,
      updateSettings,
      openPalette,
      togglePalette,
      activeFile,
      fileSearch,
      fileSearch.filePath,
      fileSearch.next,
      fileSearch.prev,
      overlayOpen,
      nextHit,
      prevHit,
      toggleAiAssistant,
      openAiNewConversation,
      askAboutFile,
    ],
  );
  useDiffReviewKeymaps(keymapActions);

  if (sessionLoaded && !session) {
    return (
      <div className="pr-app-empty">
        <GitPullRequest size={32} />
        <h2>No active PR session</h2>
        <p>
          Start one with <code>diffing &quot;gh pr 1234&quot;</code> or{" "}
          <code>diffing --gh-pr 1234</code> from inside the repo.
        </p>
        <button className="btn btn-sm" onClick={() => navigate("/?local=1")}>
          Back to local review
        </button>
      </div>
    );
  }
  if (!session)
    return (
      <div className="pr-app-empty">
        <span>Loading PR session…</span>
      </div>
    );

  const update = (patch: Partial<Settings>) =>
    startTransition(() => updateSettings(patch));
  const settingsProps = {
    diffStyle: settings.diffStyle,
    defaultTabSize: settings.defaultTabSize,
    lineDiffType: settings.lineDiffType,
    lineWrap: settings.lineWrap,
    diffIndicators: settings.diffIndicators,
    showLineNumbers: settings.showLineNumbers,
    hunkSeparators: settings.hunkSeparators,
    lineHoverHighlight: settings.lineHoverHighlight,
    fontSize: settings.fontSize,
    haptics: settings.haptics,
    sounds: settings.sounds,
    uiFont: settings.uiFont,
    monoFont: settings.monoFont,
    density: settings.density,
    autoCollapseLineThreshold: settings.autoCollapseLineThreshold,
    showStatusBar: settings.showStatusBar,
    // PR reviews are read-only: editing is a local working-tree feature.
    editDiagnostics: false,
    onEditDiagnosticsChange: () => {},
    codeIntel: settings.codeIntel === true,
    codeIntelUnavailable: codeIntelCapabilities?.unavailable,
    onCodeIntelChange: (value: boolean) => update({ codeIntel: value }),
    onDiffStyleChange: (value: "split" | "unified") =>
      update({ diffStyle: value }),
    onDefaultTabSizeChange: (value: number) =>
      update({ defaultTabSize: value }),
    onOpenThemeModal: () => setThemeModalOpen(true),
    onLineDiffTypeChange: (value: Settings["lineDiffType"]) =>
      update({ lineDiffType: value }),
    onLineWrapChange: (value: boolean) => update({ lineWrap: value }),
    onDiffIndicatorsChange: (value: Settings["diffIndicators"]) =>
      update({ diffIndicators: value }),
    onShowLineNumbersChange: (value: boolean) =>
      update({ showLineNumbers: value }),
    onHunkSeparatorsChange: (value: Settings["hunkSeparators"]) =>
      update({ hunkSeparators: value }),
    onLineHoverHighlightChange: (value: Settings["lineHoverHighlight"]) =>
      update({ lineHoverHighlight: value }),
    onFontSizeChange: (value: number) => update({ fontSize: value }),
    onHapticsChange: (value: boolean) => update({ haptics: value }),
    onSoundsChange: (value: boolean) => update({ sounds: value }),
    onDensityChange: (value: Settings["density"]) => update({ density: value }),
    onAutoCollapseLineThresholdChange: (value: number) =>
      update({ autoCollapseLineThreshold: value }),
    onShowStatusBarChange: (value: boolean) => update({ showStatusBar: value }),
    onOpenUiFontModal: () => setUiFontModalOpen(true),
    onOpenMonoFontModal: () => setMonoFontModalOpen(true),
    showSource: false,
    showWhitespace: false,
    showExternalTools: false,
    showSendPolicy: false,
  };

  return (
    <HapticsProvider enabled={settings.haptics} soundsEnabled={settings.sounds}>
      <div
        ref={appRef}
        className={`app pr-app ${aiRailOpen ? "app-ai-open" : ""}`}
        data-pr-mode="true"
        style={
          {
            "--sidebar-width": `${sidebarWidth}px`,
            "--comment-panel-height": `${commentPanelHeight}px`,
          } as React.CSSProperties
        }
      >
        <a href="#pr-diff-main" className="skip-to-main">
          Skip to diff
        </a>
        <div
          className="sidebar-resize-guide"
          ref={sidebarGuideRef}
          aria-hidden="true"
        />
        <PrReviewToolbar
          // SAFETY: GET /api/gh/session returns the UI subset of PrSession; toolbar only reads those fields.
          session={session as unknown as PrSession}
          comments={comments}
          settingsProps={settingsProps}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed((value) => !value)}
          onOpenSearch={() => {
            selectCommit(null);
            setPalette({ open: true, scope: "all", changedOnly: true });
          }}
          onRefresh={() => refreshPr.mutate()}
          refreshing={refreshPr.isPending}
          onEditComment={editComment}
          onDeleteComment={removeComment}
          onSubmitted={setSubmissionToast}
          onOpenAiAssistant={() => setAiRailOpen(true)}
        />

        {!sidebarCollapsed && (
          <div
            className="sidebar-mobile-backdrop"
            onClick={() => setSidebarCollapsed(true)}
            aria-hidden="true"
          />
        )}
        <div className="app-body">
          <aside
            ref={sidebarRef}
            className={`sidebar ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
          >
            <div className="pr-sidebar-tree">
              <FileTree
                files={files}
                activeFile={activeFile}
                commentCounts={commentCounts}
                viewedFiles={viewedFiles}
                untrackedFiles={emptyUntracked}
                onFileClick={handleFileClick}
                collapsed={sidebarCollapsed}
                onToggleCollapse={() => setSidebarCollapsed((value) => !value)}
                appliedExtensions={appliedExtensions}
                onApplyExtensions={(extensions) =>
                  setAppliedExtensions(normalizeExtensions(extensions))
                }
                chipFilter={chipFilter}
                onChipFilterChange={setChipFilter}
              />
            </div>
            {!sidebarCollapsed && !selectedSha && comments.length > 0 && (
              <>
                <div
                  className="ct-resize-handle"
                  onMouseDown={handleCommentResizeStart}
                  role="separator"
                  aria-label="Resize comments panel"
                  aria-orientation="horizontal"
                  tabIndex={0}
                />
                <div className="ct-wrapper pr-ct-wrapper">
                  <CommentTracker
                    comments={comments}
                    resolveComment={resolveComment}
                    unresolveComment={unresolveComment}
                    removeComment={removeComment}
                    addReply={async (id, body) => {
                      await addReply({ id, body });
                    }}
                    editComment={editComment}
                  />
                </div>
              </>
            )}
          </aside>
          {!sidebarCollapsed && (
            <div
              className="sidebar-resize-handle"
              onMouseDown={handleSidebarResizeStart}
              role="separator"
              aria-label="Resize sidebar"
              aria-orientation="vertical"
              tabIndex={0}
            />
          )}

          <main className="main pr-main" id="pr-diff-main" tabIndex={-1}>
            <PrReviewSummaryBanner
              // SAFETY: GET /api/gh/session returns the UI subset of PrSession; banner only reads those fields.
              session={session as unknown as PrSession}
              draftCount={comments.length}
              onAuthorChanged={() => {
                void queryClient.invalidateQueries({
                  queryKey: ["pr-session"],
                });
              }}
            />
            <PrReviewSection
              title="Comments & activity"
              icon={<MessageCircle size={14} />}
              storageKey="diffing-pr-comments-open"
              summary={
                [
                  [session.existingComments?.length ?? 0, "thread"],
                  [session.existingReviews?.length ?? 0, "review"],
                  [session.issueComments?.length ?? 0, "comment"],
                ]
                  .filter(([count]) => Number(count) > 0)
                  .map(
                    ([count, noun]) =>
                      `${count} ${noun}${count === 1 ? "" : "s"}`,
                  )
                  .join(" · ") || "No activity yet"
              }
            >
              <PrReviewActivity
                reviews={session.existingReviews ?? []}
                onSubmitPending={async (reviewId, event) => {
                  const res = await fetch(
                    `/api/gh/reviews/${reviewId}/submit`,
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ event }),
                    },
                  );
                  const data = (await res.json()) as { error?: string };
                  if (!res.ok)
                    throw new Error(data.error || `HTTP ${res.status}`);
                  queryClient.invalidateQueries({ queryKey: ["pr-session"] });
                }}
                onDiscardPending={async (reviewId) => {
                  const res = await fetch(`/api/gh/reviews/${reviewId}`, {
                    method: "DELETE",
                  });
                  const data = (await res.json()) as { error?: string };
                  if (!res.ok)
                    throw new Error(data.error || `HTTP ${res.status}`);
                  queryClient.invalidateQueries({ queryKey: ["pr-session"] });
                }}
              />
              <PrConversationTimeline
                items={timelinePage}
                total={timelineItems.length}
                cursor={timelineCursor}
                pageSize={timelinePageSize}
                onPage={setTimelineCursor}
              />
              <PrConversationInbox
                comments={inboxComments}
                onReply={replyToExisting}
                onEdit={editExisting}
                onDelete={deleteExisting}
                onSetResolved={setExistingThreadResolved}
              />
              {(session.existingComments?.length ?? 0) > 0 && (
                <div className="pr-existing-summary">
                  <MessageCircle size={13} />
                  <span>
                    {session.existingComments.length} existing GitHub
                    conversation
                    {session.existingComments.length === 1 ? "" : "s"} included
                    in this review.
                  </span>
                </div>
              )}
              {timelineItems.length === 0 &&
                (session.existingReviews?.length ?? 0) === 0 &&
                (session.existingComments?.length ?? 0) === 0 && (
                  <p className="pr-section-empty">
                    No comments or reviews yet.
                  </p>
                )}
            </PrReviewSection>
            <PrCommitNavigator
              review={commitReview}
              onSelect={selectCommit}
              fileCount={files.length}
              prUrl={session.url}
            />
            {!selectedSha && fullReview.error && <div className="file-content-error" role="alert">{fullReview.error}</div>}
            {(error || sessionError) && (
              <div className="pr-error" role="alert">
                <AlertCircle size={14} /> Failed to load{" "}
                {selectedSha ? "commit" : "the PR"}:{" "}
                {error || sessionError?.message}
                {error && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={
                      selectedSha
                        ? commitReview.diffFetching
                        : fullLoading || fullRefreshing
                    }
                    onClick={() => selectedSha ? void commitReview.retryDiff() : retryFullDiff()}
                  >
                    {(selectedSha
                      ? commitReview.diffFetching
                      : fullLoading || fullRefreshing)
                      ? "Retrying…"
                      : "Retry diff"}
                  </button>
                )}
              </div>
            )}
            {loading && !patch ? (
              <div className="pr-app-loading" role="status">
                Loading {selectedSha ? "commit" : "PR"} diff…
              </div>
            ) : error && patch === null ? null : filteredFiles.length === 0 ? (
              <div className="empty-state" role="status">
                <div className="empty-state-icon">
                  <GitCompare size={24} />
                </div>
                <p className="empty-state-title">
                  {selectedSha && files.length === 0
                    ? "No file changes in this commit"
                    : "No matching files"}
                </p>
                <p className="empty-state-hint">
                  {selectedSha && files.length === 0
                    ? "Choose another commit or return to all changes."
                    : "Clear the file-tree filters to see all changed files."}
                </p>
              </div>
            ) : (
              <PrDiffSurface
                key={selectedSha ?? "all-changes"}
                readOnlyPatch={!!selectedSha}
                codeIntelSources={codeIntelSources}
                commentActions={commentActions}
                files={filteredFiles}
                fileAnnotations={fileAnnotations}
                existingCommentsByFile={existingCommentsByFile}
                viewedFiles={viewedFiles}
                settings={settings}
                monoFontFamily={monoFontFamily}
                fileSearch={fileSearch}
                onOpenFileSearch={openFileSearch}
                onAddComment={addComment}
                onDeleteComment={removeComment}
                onViewedChange={handleViewedChange}
                onReplyExisting={replyToExisting}
                onEditExisting={editExisting}
                onDeleteExisting={deleteExisting}
                onSetExistingResolved={setExistingThreadResolved}
                onApplyExisting={applyExistingSuggestion}
                expectedHeadSha={session.headSha}
                onAddSelectionToAsk={addSelectionToAsk}
              />
            )}
          </main>
        </div>

        <DefinitionPeek diffFileSet={new Set(files.map((file) => file.name))} theme={settings.theme} fontSize={settings.fontSize} monoFontFamily={monoFontFamily} defaultTabSize={settings.defaultTabSize} lineWrap={settings.lineWrap} showLineNumbers={settings.showLineNumbers} />
        <AiAssistantRail
          ref={aiRailRef}
          open={aiRailOpen}
          onClose={closeAiRail}
          surface="pr-diff"
          title="Ask about this pull request"
          context={{
            ...diffReviewContextForAi(patch, {
              repoName: session.repo,
              branch: selectedSha ? `Commit ${selectedSha}` : `${session.headRefName} → ${session.baseRefName}`,
              focusedFilePath: activeFile,
            }),
            selections: aiSelections,
          }}
          initialFocus="composer"
          onRemoveSelection={(index) =>
            setAiSelections((current) =>
              current.filter((_, itemIndex) => itemIndex !== index),
            )
          }
        />

        <SearchPalette
          isOpen={palette.open}
          onClose={() => setPalette((value) => ({ ...value, open: false }))}
          initialScope={palette.scope}
          initialChangedOnly={palette.changedOnly}
          onChangedOnlyPreference={handleChangedOnlyPreference}
          onSessionSnapshot={setSearchSnapshot}
          files={filteredFiles}
          changedEntries={diffSearchEntries}
          customMode
          staged={false}
          onNavigateFile={handleFileClick}
          theme={settings.theme || "rose-pine"}
          fontSize={settings.fontSize}
          monoFontFamily={monoFontFamily}
          defaultTabSize={settings.defaultTabSize}
          lineWrap={settings.lineWrap}
          showLineNumbers={settings.showLineNumbers}
          lineHoverHighlight={settings.lineHoverHighlight}
        />
        <VimStatusBar
          activeFile={activeFile}
          onShowHelp={() => setShortcutsHelpOpen(true)}
          visible={settings.showStatusBar}
          statusMessage={searchStatusMessage}
          placeholder="No active PR file (J/K to jump)"
        />
        <ShortcutsHelpModal
          isOpen={shortcutsHelpOpen}
          onClose={() => setShortcutsHelpOpen(false)}
          mode="pr"
        />
        <ThemeModal
          open={themeModalOpen}
          activeTheme={settings.theme || "rose-pine"}
          onThemeChange={(theme) => update({ theme })}
          onClose={() => setThemeModalOpen(false)}
        />
        <FontPickerModal
          open={uiFontModalOpen}
          title="Select UI Font"
          defaultLabel="Default (Geist Mono, from CDN)"
          activeFont={settings.uiFont}
          onFontChange={(uiFont) => update({ uiFont })}
          onClose={() => setUiFontModalOpen(false)}
        />
        <FontPickerModal
          open={monoFontModalOpen}
          title="Select Code Font"
          defaultLabel="Default (JetBrains Mono, from CDN)"
          activeFont={settings.monoFont}
          onFontChange={(monoFont) => update({ monoFont })}
          onClose={() => setMonoFontModalOpen(false)}
        />
        {submissionToast && (
          <PrSubmittedToast
            result={submissionToast}
            onDismiss={() => setSubmissionToast(null)}
          />
        )}
      </div>
    </HapticsProvider>
  );
}

const PrDiffSurface = memo(function PrDiffSurface({
  codeIntelSources,
  readOnlyPatch = false,
  commentActions,
  files,
  fileAnnotations,
  existingCommentsByFile,
  viewedFiles,
  settings,
  monoFontFamily,
  fileSearch,
  onOpenFileSearch,
  onAddComment,
  onDeleteComment,
  onViewedChange,
  onReplyExisting,
  onEditExisting,
  onDeleteExisting,
  onSetExistingResolved,
  onApplyExisting,
  expectedHeadSha,
  onAddSelectionToAsk,
}: {
  codeIntelSources: ReadonlyMap<string, CodeIntelSource>;
  readOnlyPatch?: boolean;
  commentActions: CommentActions;
  files: FileDiffMetadata[];
  fileAnnotations: Map<
    string,
    Array<{
      side: ReviewComment["side"];
      lineNumber: number;
      metadata: ReviewComment;
    }>
  >;
  existingCommentsByFile: Map<string, PrExistingComment[]>;
  viewedFiles: Set<string>;
  settings: Settings;
  monoFontFamily: string;
  fileSearch: ReturnType<typeof useFileSearch>;
  onOpenFileSearch: (filePath: string) => void;
  onAddComment: (params: {
    filePath: string;
    side: ReviewComment["side"];
    lineNumber: number;
    startLineNumber?: number;
    lineContent: string;
    body: string;
    severity?: ReviewComment["severity"];
  }) => void | Promise<unknown>;
  onDeleteComment: (id: string) => void | Promise<unknown>;
  onViewedChange: (filePath: string, viewed: boolean) => void;
  onReplyExisting: (commentId: number, body: string) => Promise<void>;
  onEditExisting: (commentId: number, body: string) => Promise<void>;
  onDeleteExisting: (commentId: number) => Promise<void>;
  onSetExistingResolved: (threadId: string, resolved: boolean) => Promise<void>;
  onApplyExisting: (commentId: number) => Promise<void>;
  expectedHeadSha?: string;
  onAddSelectionToAsk?: (selection: AiDiffSelection) => void;
}) {
  const handleAddComment = useCallback<
    NonNullable<ComponentProps<typeof DiffViewer>["onAddComment"]>
  >(
    (filePath, side, lineNumber, lineContent, body, startLineNumber, severity) =>
      onAddComment({
        filePath,
        side,
        lineNumber,
        lineContent,
        body,
        startLineNumber,
        severity,
      }),
    [onAddComment],
  );
  return (
    <div className="pr-diff-surface">
      <CommentActionsProvider actions={commentActions}>
      <DiffViewer
        codeIntelEnabled={settings.codeIntel === true}
        codeIntelSources={codeIntelSources}
        files={files}
        diffStyle={settings.diffStyle}
        tabSizeMap={EMPTY_TAB_SIZE_MAP}
        defaultTabSize={settings.defaultTabSize}
        viewedFiles={viewedFiles}
        binaryFiles={EMPTY_BINARY_FILES}
        theme={settings.theme || "rose-pine"}
        lineDiffType={settings.lineDiffType}
        lineWrap={settings.lineWrap}
        diffIndicators={settings.diffIndicators}
        showLineNumbers={settings.showLineNumbers}
        hunkSeparators={settings.hunkSeparators}
        lineHoverHighlight={settings.lineHoverHighlight}
        fontSize={settings.fontSize}
        monoFontFamily={monoFontFamily}
        expandContextByDefault={settings.expandContextByDefault}
        collapsedContextThreshold={settings.collapsedContextThreshold}
        expansionLineCount={settings.expansionLineCount}
        autoCollapseLineThreshold={settings.autoCollapseLineThreshold}
        onViewedChange={onViewedChange}
        fileAnnotationsMap={fileAnnotations}
        existingCommentsMap={existingCommentsByFile}
        onAddComment={handleAddComment}
        onDeleteComment={onDeleteComment}
        onReplyExisting={onReplyExisting}
        onEditExisting={onEditExisting}
        onDeleteExisting={onDeleteExisting}
        onSetExistingResolved={onSetExistingResolved}
        onApplyExisting={onApplyExisting}
        expectedHeadSha={expectedHeadSha}
        allowLocalActions={false}
        readOnlyPatch={readOnlyPatch}
        fileSearch={fileSearch}
        onOpenFileSearch={onOpenFileSearch}
        onAddSelectionToAsk={onAddSelectionToAsk}
      />
      </CommentActionsProvider>
    </div>
  );
});
