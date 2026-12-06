import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { AuthHistoryGuard } from "./auth-history-guard";
import { SignOutLink } from "./sign-out-link";
import { SignOutConfirmDialog } from "./sign-out-confirm";

vi.mock("@/lib/auth/signOut", () => ({ signOutAction: vi.fn() }));

describe("sign out history", () => {
  beforeEach(() => { sessionStorage.clear(); document.documentElement.style.visibility = ""; });
  it("marks sign-out so returning to protected history triggers revalidation", () => {
    const { unmount } = render(<SignOutLink>Log out</SignOutLink>);
    fireEvent.submit(screen.getByRole("button", { name: "Log out" }).closest("form")!);
    unmount();
    const reload = vi.fn();
    render(<AuthHistoryGuard reload={reload} />);
    expect(reload).toHaveBeenCalledTimes(1);
    document.documentElement.style.visibility = "";
  });
  it("also marks sign-out from the sidebar confirmation", () => {
    const { unmount } = renderWithProviders(<SignOutConfirmDialog open onOpenChange={() => {}} />);
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.submit(dialog.getByRole("button", { name: "Log out" }).closest("form")!);
    unmount();
    const reload = vi.fn();
    render(<AuthHistoryGuard reload={reload} />);
    expect(reload).toHaveBeenCalledTimes(1);
    document.documentElement.style.visibility = "";
  });
});
