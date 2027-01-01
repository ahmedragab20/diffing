import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, MessageCircle } from "lucide-react";
import type { PrTimelineItem } from "../../lib/pr-timeline";
import { Markdown } from "./Markdown";

const KIND_LABEL: Record<PrTimelineItem["kind"], string> = {
  "pr-description": "Description",
  "issue-comment": "Comment",
  review: "Review",
  "timeline-event": "Event",
};

export function PrConversationTimeline({
  items,
  total,
  cursor,
  pageSize = 20,
  onPage,
}: {
  items: PrTimelineItem[];
  total: number;
  cursor: number;
  pageSize?: number;
  onPage?: (cursor: number) => void;
}) {
  const [active, setActive] = useState(0);
  const pendingEdgeRef = useRef<"start" | "end" | null>(null);

  useEffect(() => {
    const maxIndex = Math.max(0, items.length - 1);
    if (pendingEdgeRef.current === "start") {
      setActive(0);
      pendingEdgeRef.current = null;
    } else if (pendingEdgeRef.current === "end") {
      setActive(Math.min(Math.max(0, pageSize - 1), maxIndex));
      pendingEdgeRef.current = null;
    } else {
      setActive((current) => Math.min(current, maxIndex));
    }
  }, [cursor, items.length, pageSize]);

  if (items.length === 0 && total === 0) return null;
  const safeActive = Math.min(active, Math.max(0, items.length - 1));
  const item = items[safeActive] ?? items[0];
  if (!item) return null;

  return (
    <section className="pr-conversation-timeline" aria-label="Pull request conversation">
      <header className="pr-conversation-timeline-head">
        <span>
          <MessageCircle size={13} aria-hidden="true" /> Conversation
        </span>
        <span>
          {cursor + safeActive + 1} / {total}
        </span>
        <nav aria-label="Walk conversation">
          <button
            type="button"
            className="btn btn-sm commit-walk-btn"
            disabled={cursor === 0 && safeActive === 0}
            onClick={() => {
              if (safeActive > 0) setActive((value) => value - 1);
              else {
                pendingEdgeRef.current = "end";
                onPage?.(Math.max(0, cursor - pageSize));
              }
            }}
            aria-label="Newer conversation item"
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="btn btn-sm commit-walk-btn"
            disabled={cursor + safeActive + 1 >= total}
            onClick={() => {
              if (safeActive < items.length - 1) setActive((value) => value + 1);
              else {
                pendingEdgeRef.current = "start";
                onPage?.(cursor + pageSize);
              }
            }}
            aria-label="Older conversation item"
          >
            <ChevronRight size={14} />
          </button>
        </nav>
      </header>
      <div className="pr-conversation-timeline-meta">
        <strong>{KIND_LABEL[item.kind]}</strong>
        {item.author ? <span>@{item.author}</span> : null}
        {item.reviewState ? <span data-state={item.reviewState}>{item.reviewState}</span> : null}
        {item.event ? <span>{item.event}{item.label ? ` ${item.label}` : ""}</span> : null}
      </div>
      {item.body?.trim() ? (
        <Markdown content={item.body} className="pr-conversation-timeline-body markdown-body" />
      ) : (
        <p className="pr-conversation-timeline-empty">No body on this item.</p>
      )}
    </section>
  );
}
