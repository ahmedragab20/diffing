import { useRef, useEffect, useLayoutEffect, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { FileText } from "lucide-react";
import type { FileHit } from "../lib/searchTypes";
import type { MatchRange } from "../lib/searchTypes";

function subsequenceRanges(text: string, query: string): MatchRange[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const t = text.toLowerCase();
  const ranges: MatchRange[] = [];
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      const last = ranges[ranges.length - 1];
      if (last && last[1] === ti) last[1] = ti + 1;
      else ranges.push([ti, ti + 1]);
      qi++;
    }
  }
  return qi === q.length ? ranges : [];
}

function Highlight({ text, ranges }: { text: string; ranges: MatchRange[] }) {
  if (!ranges.length) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let last = 0;
  ranges.forEach(([s, e], i) => {
    if (s > last) out.push(text.slice(last, s));
    out.push(
      <mark key={i} className="mention-highlight">
        {text.slice(s, e)}
      </mark>,
    );
    last = e;
  });
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

const dir = (path: string) => {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i + 1);
};

const fileName = (path: string) => {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
};

interface FileMentionDropdownProps {
  results: FileHit[];
  focusedIndex: number;
  query: string;
  cursorTop: number;
  onSelect: (path: string) => void;
  onHover: (index: number) => void;
  /**
   * Optional textarea anchor. When provided, the dropdown portals to
   * `document.body` and positions with fixed viewport coordinates so
   * ancestor `overflow: hidden` never clips it.
   */
  anchorEl?: HTMLTextAreaElement | null;
  listboxId?: string;
  onDismiss?: () => void;
}

const VIEWPORT_PADDING = 8;
const MAX_DROPDOWN_HEIGHT = 220;
const DROPDOWN_GAP = 4;

export function FileMentionDropdown({
  results,
  focusedIndex,
  query,
  cursorTop,
  onSelect,
  onHover,
  anchorEl,
  listboxId,
  onDismiss,
}: FileMentionDropdownProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const [portalStyle, setPortalStyle] = useState<CSSProperties | null>(null);

  useLayoutEffect(() => {
    if (!anchorEl) {
      setPortalStyle(null);
      return;
    }

    const update = (closeIfOffscreen: boolean) => {
      const rect = anchorEl.getBoundingClientRect();
      if (
        closeIfOffscreen &&
        (rect.width > 0 || rect.height > 0) &&
        window.innerHeight > 0 &&
        (rect.bottom < 0 || rect.top > window.innerHeight)
      ) {
        onDismiss?.();
        return;
      }
      const clampedOffset = Math.max(
        0,
        Math.min(cursorTop, rect.height > 0 ? rect.height : cursorTop),
      );
      const belowTop = rect.top + clampedOffset;
      const spaceBelow = window.innerHeight - belowTop - VIEWPORT_PADDING;
      const spaceAbove = rect.top - VIEWPORT_PADDING;
      const measuredHeight = Math.min(
        listRef.current?.scrollHeight || MAX_DROPDOWN_HEIGHT,
        MAX_DROPDOWN_HEIGHT,
      );
      const flipUp =
        spaceBelow < Math.min(measuredHeight, 140) && spaceAbove > spaceBelow;
      const maxHeight = Math.max(
        80,
        Math.min(
          MAX_DROPDOWN_HEIGHT,
          flipUp ? spaceAbove - DROPDOWN_GAP : spaceBelow - DROPDOWN_GAP,
        ),
      );
      const maxViewportWidth = Math.max(
        120,
        window.innerWidth - VIEWPORT_PADDING * 2,
      );
      const width = Math.min(
        Math.max(rect.width || 280, 200),
        maxViewportWidth,
      );
      const left = Math.max(
        VIEWPORT_PADDING,
        Math.min(rect.left, window.innerWidth - width - VIEWPORT_PADDING),
      );

      setPortalStyle(
        flipUp
          ? {
              position: "fixed",
              left,
              width,
              bottom: window.innerHeight - rect.top + DROPDOWN_GAP,
              top: "auto",
              right: "auto",
              maxHeight,
              zIndex: 2000,
            }
          : {
              position: "fixed",
              left,
              width,
              top: belowTop,
              right: "auto",
              bottom: "auto",
              maxHeight,
              zIndex: 2000,
            },
      );
    };

    update(false);
    const onScroll = (e: Event) => {
      if (e.target === listRef.current) return;
      update(true);
    };
    const onResize = () => update(false);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [anchorEl, cursorTop, results.length, onDismiss]);

  useEffect(() => {
    const list = listRef.current;
    const el = list?.querySelector<HTMLElement>('[data-focused="true"]');
    if (!list || !el) return;
    const item = el.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (item.top < viewport.top) list.scrollTop += item.top - viewport.top;
    else if (item.bottom > viewport.bottom)
      list.scrollTop += item.bottom - viewport.bottom;
  }, [focusedIndex, results]);

  if (results.length === 0) return null;

  const node = (
    <div
      id={listboxId}
      className="mention-dropdown"
      ref={listRef}
      role="listbox"
      aria-label="File suggestions"
      style={
        anchorEl
          ? (portalStyle ?? {
              position: "fixed",
              visibility: "hidden",
              top: 0,
              left: 0,
              zIndex: 2000,
            })
          : { top: cursorTop }
      }
    >
      {results.map((hit, i) => {
        const name = fileName(hit.path);
        const ranges = subsequenceRanges(name, query);
        const focused = i === focusedIndex;
        return (
          <div
            key={hit.path}
            id={listboxId ? `${listboxId}-option-${i}` : undefined}
            role="option"
            aria-selected={focused}
            data-focused={focused}
            className={`mention-item ${focused ? "mention-item-focused" : ""}`}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(hit.path);
            }}
            onMouseEnter={() => onHover(i)}
          >
            <span className="mention-icon">
              <FileText size={13} />
            </span>
            <div className="mention-info">
              <span className="mention-name">
                <Highlight text={name} ranges={ranges} />
              </span>
              <span className="mention-dir">{dir(hit.path) || "./"}</span>
            </div>
          </div>
        );
      })}
    </div>
  );

  if (anchorEl && typeof document !== "undefined") {
    return createPortal(node, document.body);
  }
  return node;
}
