import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { AuthHistoryGuard, markSignOutPending } from "./auth-history-guard";

afterEach(() => { sessionStorage.clear(); document.documentElement.style.visibility = ""; });

describe("authenticated history restoration", () => {
  it("revalidates a cached authenticated screen after sign-out", () => {
    const reload = vi.fn();
    markSignOutPending();
    render(<AuthHistoryGuard reload={reload} />);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.documentElement.style.visibility).toBe("hidden");
  });

  it("hides a page entering the back-forward cache and revalidates it on restore", () => {
    const reload = vi.fn();
    render(<AuthHistoryGuard reload={reload} />);
    const cachedEvent = (name: string) => {
      const event = new Event(name);
      Object.defineProperty(event, "persisted", { value: true });
      return event;
    };
    act(() => window.dispatchEvent(cachedEvent("pagehide")));
    expect(document.documentElement.style.visibility).toBe("hidden");
    act(() => window.dispatchEvent(cachedEvent("pageshow")));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
