"use client";

import { useLayoutEffect } from "react";

const SIGN_OUT_MARKER = "gallurio:sign-out-pending";

/** A marker only triggers a fresh server request; it is never an auth credential. */
export function markSignOutPending() {
  try { sessionStorage.setItem(SIGN_OUT_MARKER, "1"); } catch { /* Storage can be disabled. */ }
}

export function AuthHistoryGuard({ reload = () => window.location.reload() }: { reload?: () => void }) {
  useLayoutEffect(() => {
    const revalidate = () => {
      document.documentElement.style.visibility = "hidden";
      try { sessionStorage.removeItem(SIGN_OUT_MARKER); } catch { /* Reload still revalidates the server session. */ }
      reload();
    };
    try {
      if (sessionStorage.getItem(SIGN_OUT_MARKER)) {
        revalidate();
        return;
      }
    } catch { /* Back-forward cache restoration is still handled below. */ }

    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) document.documentElement.style.visibility = "hidden";
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) revalidate();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [reload]);
  return null;
}
