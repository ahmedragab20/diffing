// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  usePrComments,
  useRefreshPrSession,
  useSubmitPrReview,
} from "../usePrSession";
import type { ReviewComment } from "../../../lib/types";

const mockFetch = vi.fn();

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function createClientAndWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  }
  return { queryClient, Wrapper };
}

const seedComment: ReviewComment = {
  id: "pc1",
  filePath: "src/a.ts",
  side: "additions",
  lineNumber: 3,
  lineContent: "const a = 1",
  body: "Draft comment",
  status: "open",
  createdAt: 1000,
  replies: [],
};

describe("usePrSession", () => {
  it("exports async mutations and forwards severity on addComment", async () => {
    const created: ReviewComment = {
      ...seedComment,
      id: "pc2",
      severity: "blocking",
    };
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/gh/pr-session/comments" && init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify(created), { status: 201 }));
      }
      if (url === "/api/gh/pr-session/comments/pc2" && init?.method === "PUT") {
        return Promise.resolve(new Response(JSON.stringify({ error: "put failed" }), { status: 500 }));
      }
      if (url === "/api/gh/pr-session/comments/pc2" && init?.method === "DELETE") {
        return Promise.resolve(new Response(JSON.stringify({ error: "del failed" }), { status: 500 }));
      }
      return Promise.resolve(new Response(JSON.stringify([seedComment])));
    });

    const { Wrapper } = createClientAndWrapper();
    const { result } = renderHook(() => usePrComments(true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.comments).toHaveLength(1));

    await act(async () => {
      const saved = await result.current.addComment({
        filePath: "src/a.ts",
        side: "additions",
        lineNumber: 3,
        lineContent: "const a = 1",
        body: "Must fix",
        severity: "blocking",
      });
      expect(saved.id).toBe("pc2");
    });

    expect(mockFetch).toHaveBeenCalledWith("/api/gh/pr-session/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: "src/a.ts",
        side: "additions",
        lineNumber: 3,
        lineContent: "const a = 1",
        body: "Must fix",
        severity: "blocking",
      }),
    });

    await expect(
      result.current.updateComment({ id: "pc2", body: "Updated" }),
    ).rejects.toThrow("put failed");
    await expect(result.current.removeComment("pc2")).rejects.toThrow("del failed");
  });

  it("keeps cached PR comments on dryRun or failedComments and clears on clean submit", async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/gh/submit" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (body.dryRun) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, authSource: "gh", dryRun: true })));
        }
        if (body.body === "partial") {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, authSource: "gh", failedComments: 1 })));
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true, authSource: "gh", failedComments: 0 })));
      }
      return Promise.resolve(new Response(JSON.stringify([seedComment])));
    });

    const { queryClient, Wrapper } = createClientAndWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    queryClient.setQueryData(["pr-comments"], [seedComment]);
    const { result } = renderHook(() => useSubmitPrReview(), { wrapper: Wrapper });

    await act(async () => {
      await result.current.mutateAsync({ decision: "comment", body: "dry", dryRun: true });
    });
    expect(queryClient.getQueryData(["pr-comments"])).toEqual([seedComment]);

    await act(async () => {
      await result.current.mutateAsync({ decision: "comment", body: "partial" });
    });
    expect(queryClient.getQueryData(["pr-comments"])).toEqual([seedComment]);

    await act(async () => {
      await result.current.mutateAsync({ decision: "comment", body: "clean" });
    });
    expect(queryClient.getQueryData(["pr-comments"])).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["pr-session"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["pr-comments"] });
  });

  it("invalidates viewed files when PR session refreshes", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true, headSha: "new-sha" })));
    const { queryClient, Wrapper } = createClientAndWrapper();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => useRefreshPrSession(), { wrapper: Wrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["pr-session"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["pr-comments"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["viewed"] });
  });
});
