import type { FileDiffMetadata } from "@pierre/diffs";

let revision = 0;

function stringArraysEqual(
  a: string[] | undefined,
  b: string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunkContentEqual(
  a: FileDiffMetadata["hunks"][number]["hunkContent"] | undefined,
  b: FileDiffMetadata["hunks"][number]["hunkContent"] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (sa === sb) continue;
    if (sa.type !== sb.type) return false;
    if (sa.type === "context" && sb.type === "context") {
      if (
        sa.lines !== sb.lines ||
        sa.additionLineIndex !== sb.additionLineIndex ||
        sa.deletionLineIndex !== sb.deletionLineIndex
      ) {
        return false;
      }
    } else if (sa.type === "change" && sb.type === "change") {
      if (
        sa.deletions !== sb.deletions ||
        sa.deletionLineIndex !== sb.deletionLineIndex ||
        sa.additions !== sb.additions ||
        sa.additionLineIndex !== sb.additionLineIndex
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function hunksEqual(
  a: FileDiffMetadata["hunks"] | undefined,
  b: FileDiffMetadata["hunks"] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ha = a[i];
    const hb = b[i];
    if (ha === hb) continue;
    if (
      ha.collapsedBefore !== hb.collapsedBefore ||
      ha.additionStart !== hb.additionStart ||
      ha.additionCount !== hb.additionCount ||
      ha.additionLines !== hb.additionLines ||
      ha.additionLineIndex !== hb.additionLineIndex ||
      ha.deletionStart !== hb.deletionStart ||
      ha.deletionCount !== hb.deletionCount ||
      ha.deletionLines !== hb.deletionLines ||
      ha.deletionLineIndex !== hb.deletionLineIndex ||
      ha.hunkContext !== hb.hunkContext ||
      ha.hunkSpecs !== hb.hunkSpecs ||
      ha.splitLineStart !== hb.splitLineStart ||
      ha.splitLineCount !== hb.splitLineCount ||
      ha.unifiedLineStart !== hb.unifiedLineStart ||
      ha.unifiedLineCount !== hb.unifiedLineCount ||
      ha.noEOFCRDeletions !== hb.noEOFCRDeletions ||
      ha.noEOFCRAdditions !== hb.noEOFCRAdditions ||
      !hunkContentEqual(ha.hunkContent, hb.hunkContent)
    ) {
      return false;
    }
  }
  return true;
}

function fileContentEqual(a: FileDiffMetadata, b: FileDiffMetadata): boolean {
  if (a === b) return true;
  if (
    a.name !== b.name ||
    a.prevName !== b.prevName ||
    a.lang !== b.lang ||
    a.newObjectId !== b.newObjectId ||
    a.prevObjectId !== b.prevObjectId ||
    a.mode !== b.mode ||
    a.prevMode !== b.prevMode ||
    a.type !== b.type ||
    a.splitLineCount !== b.splitLineCount ||
    a.unifiedLineCount !== b.unifiedLineCount ||
    a.isPartial !== b.isPartial ||
    a.editSessionDirty !== b.editSessionDirty ||
    (a as { unifiedDiff?: unknown }).unifiedDiff !==
      (b as { unifiedDiff?: unknown }).unifiedDiff
  ) {
    return false;
  }
  return (
    stringArraysEqual(a.additionLines, b.additionLines) &&
    stringArraysEqual(a.deletionLines, b.deletionLines) &&
    hunksEqual(a.hunks, b.hunks)
  );
}

/** Reuse only identical render inputs, never just matching hunk geometry. */
export function reconcileDiffFiles(
  previous: FileDiffMetadata[],
  incoming: FileDiffMetadata[],
): FileDiffMetadata[] {
  const byName = new Map(previous.map((file) => [file.name, file]));
  return incoming.map((file) => {
    const prior = byName.get(file.name);
    if (prior && fileContentEqual(prior, file)) return prior;
    file.cacheKey = `review-diff:${++revision}`;
    return file;
  });
}
