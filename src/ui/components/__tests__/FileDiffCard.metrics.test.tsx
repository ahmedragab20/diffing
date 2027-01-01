// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileSearchSession } from "../../hooks/useFileSearch";

// Capture the `metrics` prop handed to the pierre renderers so we can assert
// the virtualizer's per-line height estimates stay aligned with the CSS.
const { lastProps, StubFileDiff, StubMultiFileDiff } = vi.hoisted(() => {
  const lastProps: {
    metrics?: {
      lineHeight?: number;
      diffHeaderHeight?: number;
      hunkLineCount?: number;
      spacing?: number;
    };
    options?: {
      expandUnchanged?: boolean;
      diffStyle?: string;
      onGutterUtilityClick?: (range: {
        side: "additions" | "deletions";
        start: number;
        end: number;
      }) => void;
    };
    lineAnnotations?: Array<{
      side: string;
      lineNumber: number;
      metadata: Record<string, unknown>;
    }>;
    renderAnnotation?: (annotation: unknown) => React.ReactNode;
  } = {};
  const StubFileDiff = (props: {
    metrics?: unknown;
    options?: unknown;
    lineAnnotations?: unknown;
    renderAnnotation?: (annotation: unknown) => React.ReactNode;
  }) => {
    lastProps.metrics = props.metrics as typeof lastProps.metrics;
    lastProps.options = props.options as typeof lastProps.options;
    lastProps.lineAnnotations =
      props.lineAnnotations as typeof lastProps.lineAnnotations;
    lastProps.renderAnnotation = props.renderAnnotation;
    return <div data-testid="filediff" />;
  };
  const StubMultiFileDiff = (props: { metrics?: unknown; options?: unknown }) => {
    lastProps.metrics = props.metrics as typeof lastProps.metrics;
    lastProps.options = props.options as typeof lastProps.options;
    return <div data-testid="multifilediff" />;
  };
  return { lastProps, StubFileDiff, StubMultiFileDiff };
});

vi.mock("@pierre/diffs/react", () => ({
  FileDiff: StubFileDiff,
  MultiFileDiff: StubMultiFileDiff,
}));

vi.mock("../CommentForm", () => ({
  CommentForm: (props: {
    draftKey?: string;
    onAdjustEnd?: (delta: number) => void;
  }) => (
    <div data-testid="comment-form" data-draft-key={props.draftKey}>
      <button type="button" onClick={() => props.onAdjustEnd?.(1)}>
        grow-range
      </button>
    </div>
  ),
}));

import { FileDiffCard } from "../FileDiffCard";

const FILE_PATH = "src/example.ts";

const fileDiff = {
  name: FILE_PATH,
  type: "change",
  hunks: [],
  splitLineCount: 0,
  unifiedLineCount: 0,
  isPartial: true,
  deletionLines: [],
  additionLines: [],
} as unknown as FileDiffMetadata;

interface RenderArgs {
  fontSize?: number;
  expandContextByDefault?: boolean;
  fileSearch?: FileSearchSession;
}

function renderCard({
  fontSize = 13,
  expandContextByDefault = false,
  fileSearch,
}: RenderArgs = {}) {
  return render(
    <FileDiffCard
      fileDiff={fileDiff}
      filePath={FILE_PATH}
      annotations={[]}
      diffStyle="split"
      tabSize={4}
      viewed={false}
      theme="rose-pine"
      lineDiffType="word"
      lineWrap={false}
      diffIndicators="classic"
      showLineNumbers
      hunkSeparators="line-info"
      lineHoverHighlight="both"
      fontSize={fontSize}
      monoFontFamily="monospace"
      expandContextByDefault={expandContextByDefault}
      collapsedContextThreshold={10}
      expansionLineCount={20}
      autoCollapseLineThreshold={0}
      fileSearch={fileSearch}
      onViewedChange={vi.fn()}
      onAddComment={vi.fn()}
      onDeleteComment={vi.fn()}
    />,
  );
}

beforeEach(() => {
  lastProps.metrics = undefined;
  lastProps.options = undefined;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  global.fetch = vi.fn(async () => {
    return {
      ok: true,
      json: async () => ({ content: "content", missing: false }),
    } as unknown as Response;
  });
});

describe("FileDiffCard virtualization metrics", () => {
  it("passes line-height-aligned metrics to the partial FileDiff render", () => {
    renderCard({ fontSize: 13 });
    expect(lastProps.metrics?.lineHeight).toBe(Math.round(13 * 1.7));
  });

  it("tracks font-size changes in the metrics line-height", () => {
    renderCard({ fontSize: 16 });
    expect(lastProps.metrics?.lineHeight).toBe(Math.round(16 * 1.7));
  });

  it("reserves no pierce header height (the card renders its own header)", () => {
    renderCard();
    expect(lastProps.metrics?.diffHeaderHeight).toBe(0);
  });

  it("keeps the hunk chunk size and spacing at the library defaults", () => {
    renderCard();
    expect(lastProps.metrics?.hunkLineCount).toBe(50);
    expect(lastProps.metrics?.spacing).toBe(8);
  });

  it("passes the same metrics to the full-context MultiFileDiff render", async () => {
    const { findByTestId } = renderCard({
      fontSize: 13,
      expandContextByDefault: true,
    });
    await findByTestId("multifilediff");
    expect(lastProps.metrics?.lineHeight).toBe(Math.round(13 * 1.7));
  });

  it("expands context and registers the expanded search corpus for an active query", async () => {
    const setExpandedEntries = vi.fn();
    const fileSearch: FileSearchSession = {
      filePath: FILE_PATH,
      query: "content",
      hits: [],
      index: 0,
      focusNonce: 0,
      open: vi.fn(),
      close: vi.fn(),
      setQuery: vi.fn(),
      next: vi.fn(),
      prev: vi.fn(),
      setExpandedEntries,
    };
    const { findByTestId } = renderCard({
      expandContextByDefault: true,
      fileSearch,
    });

    await findByTestId("multifilediff");
    expect(lastProps.options?.expandUnchanged).toBe(true);
    await waitFor(() => expect(setExpandedEntries).toHaveBeenCalledWith(
      FILE_PATH,
      expect.arrayContaining([
        expect.objectContaining({
          filePath: FILE_PATH,
          lineNumber: 1,
          side: "additions",
          content: "content",
        }),
      ]),
    ));
  });

  it("keeps unchanged context collapsed when the active search query is empty", async () => {
    const fileSearch: FileSearchSession = {
      filePath: FILE_PATH,
      query: "",
      hits: [],
      index: 0,
      focusNonce: 0,
      open: vi.fn(),
      close: vi.fn(),
      setQuery: vi.fn(),
      next: vi.fn(),
      prev: vi.fn(),
      setExpandedEntries: vi.fn(),
    };
    const { findByTestId } = renderCard({
      expandContextByDefault: true,
      fileSearch,
    });

    await findByTestId("multifilediff");
    expect(lastProps.options?.expandUnchanged).toBe(false);
  });

  it("places pending composer after existing annotations and keeps draftKey stable on range step", () => {
    const existing = {
      side: "additions" as const,
      lineNumber: 2,
      metadata: {
        id: "c1",
        filePath: FILE_PATH,
        side: "additions" as const,
        lineNumber: 2,
        lineContent: "x",
        body: "existing",
        status: "open" as const,
        createdAt: 1,
        replies: [],
      },
    };
    const bigDiff = {
      ...fileDiff,
      hunks: [
        {
          additionStart: 1,
          additionCount: 10,
          additionLineIndex: 0,
          deletionStart: 1,
          deletionCount: 10,
          deletionLineIndex: 0,
        },
      ],
      additionLines: Array.from({ length: 10 }, (_, i) => `add ${i}`),
      deletionLines: Array.from({ length: 10 }, (_, i) => `del ${i}`),
    } as unknown as FileDiffMetadata;

    render(
      <FileDiffCard
        fileDiff={bigDiff}
        filePath={FILE_PATH}
        annotations={[existing]}
        diffStyle="split"
        narrowForSplit={false}
        tabSize={4}
        viewed={false}
        theme="rose-pine"
        lineDiffType="word"
        lineWrap={false}
        diffIndicators="classic"
        showLineNumbers
        hunkSeparators="line-info"
        lineHoverHighlight="both"
        fontSize={13}
        monoFontFamily="monospace"
        expandContextByDefault={false}
        collapsedContextThreshold={10}
        expansionLineCount={20}
        autoCollapseLineThreshold={0}
        onViewedChange={vi.fn()}
        onAddComment={vi.fn()}
        onDeleteComment={vi.fn()}
      />,
    );

    act(() => {
      lastProps.options?.onGutterUtilityClick?.({
        side: "additions",
        start: 3,
        end: 3,
      });
    });

    expect(lastProps.lineAnnotations).toHaveLength(2);
    expect(lastProps.lineAnnotations?.[0].metadata).toBe(existing.metadata);
    expect(lastProps.lineAnnotations?.[1].metadata).toEqual({ _pending: true });

    const renderedPending = lastProps.renderAnnotation?.(
      lastProps.lineAnnotations![1],
    );
    const { container } = render(<>{renderedPending}</>);
    const firstKey = container
      .querySelector('[data-testid="comment-form"]')
      ?.getAttribute("data-draft-key");
    expect(firstKey).toBe(`new:${FILE_PATH}:additions:3`);

    fireEvent.click(screen.getByRole("button", { name: "grow-range" }));
    expect(lastProps.lineAnnotations?.[1].lineNumber).toBe(4);
    const updatedPending = lastProps.renderAnnotation?.(
      lastProps.lineAnnotations![1],
    );
    const updated = render(<>{updatedPending}</>);
    expect(
      updated.container
        .querySelector('[data-testid="comment-form"]')
        ?.getAttribute("data-draft-key"),
    ).toBe(firstKey);
  });

  it("does not auto-collapse an expanded card when SSE grows lineTotal past the threshold", () => {
    const small = {
      ...fileDiff,
      additionLines: ["a", "b"],
      deletionLines: [],
    } as unknown as FileDiffMetadata;
    const grown = {
      ...fileDiff,
      additionLines: Array.from({ length: 10 }, (_, i) => `line ${i}`),
      deletionLines: [],
    } as unknown as FileDiffMetadata;

    const { container, rerender } = render(
      <FileDiffCard
        fileDiff={small}
        filePath={FILE_PATH}
        annotations={[]}
        diffStyle="split"
        narrowForSplit={false}
        tabSize={4}
        viewed={false}
        theme="rose-pine"
        lineDiffType="word"
        lineWrap={false}
        diffIndicators="classic"
        showLineNumbers
        hunkSeparators="line-info"
        lineHoverHighlight="both"
        fontSize={13}
        monoFontFamily="monospace"
        expandContextByDefault={false}
        collapsedContextThreshold={10}
        expansionLineCount={20}
        autoCollapseLineThreshold={5}
        onViewedChange={vi.fn()}
        onAddComment={vi.fn()}
        onDeleteComment={vi.fn()}
      />,
    );
    expect(container.querySelector(".file-diff-collapsed")).toBeNull();

    rerender(
      <FileDiffCard
        fileDiff={grown}
        filePath={FILE_PATH}
        annotations={[]}
        diffStyle="split"
        narrowForSplit={false}
        tabSize={4}
        viewed={false}
        theme="rose-pine"
        lineDiffType="word"
        lineWrap={false}
        diffIndicators="classic"
        showLineNumbers
        hunkSeparators="line-info"
        lineHoverHighlight="both"
        fontSize={13}
        monoFontFamily="monospace"
        expandContextByDefault={false}
        collapsedContextThreshold={10}
        expansionLineCount={20}
        autoCollapseLineThreshold={5}
        onViewedChange={vi.fn()}
        onAddComment={vi.fn()}
        onDeleteComment={vi.fn()}
      />,
    );
    expect(container.querySelector(".file-diff-collapsed")).toBeNull();
  });

  it("skips per-card ResizeObserver when narrowForSplit is supplied", () => {
    const observe = vi.fn();
    const prev = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe = observe;
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
    try {
      render(
        <FileDiffCard
          fileDiff={fileDiff}
          filePath={FILE_PATH}
          annotations={[]}
          diffStyle="split"
          narrowForSplit
          tabSize={4}
          viewed={false}
          theme="rose-pine"
          lineDiffType="word"
          lineWrap={false}
          diffIndicators="classic"
          showLineNumbers
          hunkSeparators="line-info"
          lineHoverHighlight="both"
          fontSize={13}
          monoFontFamily="monospace"
          expandContextByDefault={false}
          collapsedContextThreshold={10}
          expansionLineCount={20}
          autoCollapseLineThreshold={0}
          onViewedChange={vi.fn()}
          onAddComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />,
      );
      expect(observe).not.toHaveBeenCalled();
      expect(lastProps.options?.diffStyle).toBe("unified");
    } finally {
      globalThis.ResizeObserver = prev;
    }
  });
});
