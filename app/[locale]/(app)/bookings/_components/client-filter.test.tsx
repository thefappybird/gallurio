import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { ClientFilter } from "./client-filter";

const fetchMock = vi.fn();
const ANA = { id: "a".repeat(24), name: "Ana Cruz" };
const JO = { id: "b".repeat(24), name: "Jo Tan" };

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (url: string) => ({
    ok: true,
    json: async () => [ANA, JO].filter((c) => c.name.toLowerCase().includes(new URL(url, "http://x").searchParams.get("q") ?? "")),
  }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("ClientFilter", () => {
  it("searches client names from the button and picks one", async () => {
    const onChange = vi.fn();
    renderWithProviders(<ClientFilter selected={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Find a client" }));
    await screen.findByRole("option", { name: "Jo Tan" });

    fireEvent.change(screen.getByRole("combobox", { name: "Search client names" }), { target: { value: "ana" } });
    fireEvent.click(await screen.findByRole("option", { name: "Ana Cruz" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/clients?limit=20&q=ana", expect.anything());
    expect(screen.queryByRole("option", { name: "Jo Tan" })).toBeNull();
    expect(onChange).toHaveBeenCalledWith(ANA.id);
  });

  it("does not pick a name from the previous search when Enter comes early", async () => {
    const onChange = vi.fn();
    renderWithProviders(<ClientFilter selected={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Find a client" }));
    await screen.findByRole("option", { name: "Ana Cruz" });
    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "jo" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    await screen.findByRole("option", { name: "Jo Tan" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(JO.id);
  });

  it("names the current client and can go back to all", async () => {
    const onChange = vi.fn();
    renderWithProviders(<ClientFilter selected={ANA} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Find a client: Ana Cruz" }));
    fireEvent.click(await screen.findByRole("option", { name: "All clients" }));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("says when nothing matches and when the search fails", async () => {
    renderWithProviders(<ClientFilter selected={null} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Find a client" }));
    const box = await screen.findByRole("combobox");
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(await screen.findByText("No clients found")).toBeInTheDocument();
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    fireEvent.change(box, { target: { value: "zz" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load clients");
  });
});
