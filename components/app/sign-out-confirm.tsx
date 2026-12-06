"use client";

import { useTransition } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { signOutAction } from "@/lib/auth/signOut";
import { markSignOutPending } from "./auth-history-guard";

/**
 * Confirmation dialog shown before signing out. Controlled by the caller so it
 * can be triggered from the sidebar menu item or the account dropdown.
 *
 * Confirm submits the `signOutAction` via a real <form>, so the sign-out still
 * works once the dialog is open even without client-side navigation.
 */
export function SignOutConfirmDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
}) {
  const t = useTranslations("app.sidebar");
  const [pending, startTransition] = useTransition();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => (!pending ? onOpenChange(next) : undefined)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("logOutConfirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("logOutConfirmBody")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-2 [&>button]:!flex-none">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            {t("logOutConfirmCancel")}
          </Button>
          <form
            onSubmit={markSignOutPending}
            action={() => startTransition(() => signOutAction())}
            className="contents"
          >
            <Button type="submit" variant="destructive" disabled={pending}>
              {pending ? (
                <>
                  <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
                  {t("logOut")}
                </>
              ) : (
                t("logOut")
              )}
            </Button>
          </form>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
