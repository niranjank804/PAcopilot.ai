import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ apiRequest: vi.fn() }));

vi.mock("@/lib/api-client", () => ({
  ApiError: class extends Error {},
  apiRequest: mocks.apiRequest,
}));

import { ModelObjectsPanel } from "../model-objects-panel";

function renderPanel(connectionId: string | null, onPick = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ModelObjectsPanel connectionId={connectionId} onPick={onPick} />
    </QueryClientProvider>,
  );
  return onPick;
}

beforeEach(() => {
  mocks.apiRequest.mockReset();
  mocks.apiRequest.mockImplementation(async (path: string) =>
    path.endsWith("/cubes")
      ? ["}ClientGroups", "SalesCube", "SalesCube_metrics"]
      : ["account1", "month"],
  );
});

describe("model objects beside the chat", () => {
  it("lists the server's cubes, control cubes last, and puts a clicked name in the prompt", async () => {
    const user = userEvent.setup();
    const onPick = renderPanel("c1");

    const names = (await screen.findAllByRole("button", { name: /Cube|}/ })).map((b) => b.textContent);
    expect(names).toEqual(["SalesCube", "SalesCube_metrics", "}ClientGroups"]);

    await user.click(screen.getByRole("button", { name: "SalesCube_metrics" }));
    expect(onPick).toHaveBeenCalledWith("SalesCube_metrics");
  });

  it("switches to dimensions and narrows by search", async () => {
    const user = userEvent.setup();
    renderPanel("c1");

    await user.click(screen.getByRole("tab", { name: "Dimensions" }));
    expect(await screen.findByRole("button", { name: "account1" })).toBeInTheDocument();
    expect(mocks.apiRequest).toHaveBeenCalledWith("/tm1/connections/c1/dimensions");

    await user.type(screen.getByLabelText("Search dimensions"), "mon");
    expect(screen.queryByRole("button", { name: "account1" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "month" })).toBeInTheDocument();
  });

  it("asks for a connection when there is none", () => {
    renderPanel(null);
    expect(screen.getByText(/No TM1 connection yet/)).toBeInTheDocument();
    expect(mocks.apiRequest).not.toHaveBeenCalled();
  });
});
