import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ apiRequest: vi.fn() }));

vi.mock("@/lib/api-client", () => ({
  ApiError: class extends Error {
    status: number;
    constructor(status: number) {
      super("x");
      this.status = status;
    }
  },
  apiRequest: mocks.apiRequest,
}));

import { TeachAssistant } from "../teach-assistant";

function renderTeach(connectionId: string | null = "c1") {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TeachAssistant conversationId="conv1" connectionId={connectionId} connectionName="Dev" />
    </QueryClientProvider>,
  );
}

beforeEach(() => mocks.apiRequest.mockReset());

describe("teaching the assistant from an answer", () => {
  it("saves the correction as a standing rule with where it came from", async () => {
    mocks.apiRequest.mockResolvedValue({ status: "approved" });
    const user = userEvent.setup();
    renderTeach();

    await user.click(screen.getByRole("button", { name: /Teach it for next time/ }));
    await user.type(screen.getByLabelText(/always do differently/), "Never hardcode the month.");
    await user.click(screen.getByLabelText(/Only for Dev/));
    await user.click(screen.getByRole("button", { name: "Save as a standing rule" }));

    expect(mocks.apiRequest).toHaveBeenCalledWith("/knowledge/memory", {
      method: "POST",
      body: {
        kind: "convention",
        text: "Never hardcode the month.",
        connection_id: "c1",
        rationale: "Correction to an assistant answer in conversation conv1.",
      },
    });
    expect(await screen.findByText(/follows it from now on/)).toBeInTheDocument();
  });

  it("says when the rule waits for approval", async () => {
    mocks.apiRequest.mockResolvedValue({ status: "proposed" });
    const user = userEvent.setup();
    renderTeach(null);

    await user.click(screen.getByRole("button", { name: /Teach it for next time/ }));
    expect(screen.queryByLabelText(/Only for/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/always do differently/), "Use pVersion.");
    await user.click(screen.getByRole("button", { name: "Save as a standing rule" }));

    expect(await screen.findByText(/Sent for approval/)).toBeInTheDocument();
    expect(mocks.apiRequest.mock.calls[0][1].body.connection_id).toBeUndefined();
  });
});
