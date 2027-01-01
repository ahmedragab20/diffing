// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CommentTracker } from "../CommentTracker";

vi.mock("../../hooks/useHaptics", () => ({
  useFeedback: () => ({ haptic: vi.fn(), sound: vi.fn() }),
}));

vi.mock("../Markdown", () => ({
  Markdown: ({ content }: { content: string }) => <span>{content}</span>,
}));

describe("CommentTracker", () => {
  it("catches rejected removeReply errors and displays an alert", async () => {
    const user = userEvent.setup();
    const removeReply = vi.fn().mockRejectedValue(new Error("reply delete failed"));
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={qc}>
        <CommentTracker
          comments={[
            {
              id: "c1",
              filePath: "src/app.ts",
              side: "additions",
              lineNumber: 4,
              lineContent: "const a = 1",
              body: "Parent comment",
              status: "open",
              createdAt: 1,
              replies: [
                {
                  id: "r1",
                  role: "user",
                  body: "My reply",
                  createdAt: 2,
                },
              ],
            },
          ]}
          resolveComment={vi.fn()}
          unresolveComment={vi.fn()}
          removeComment={vi.fn()}
          addReply={vi.fn()}
          editComment={vi.fn()}
          removeReply={removeReply}
        />
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole("button", { name: "1 reply" }));
    await user.click(screen.getByTitle("Delete reply"));

    expect(removeReply).toHaveBeenCalledWith("c1", "r1");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "reply delete failed",
    );
  });
});
