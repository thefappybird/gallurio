"use client";

import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function UnsavedChangesDialog({
  open,
  saving,
  discarding = false,
  onSave,
  onDiscard,
  onCancel,
  name,
  onNameChange,
  nameLabel,
  nameError,
  title,
  body,
}: {
  open: boolean;
  saving: boolean;
  /** True while discarding (fetching the clean draft to restore). */
  discarding?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  name?: string;
  onNameChange?: (next: string) => void;
  nameLabel?: string;
  nameError?: string | null;
  title?: string;
  body?: string;
}) {
  const t = useTranslations("app.pageBuilder.editor");
  const busy = saving || discarding;
  return (
    <AlertDialog open={open} onOpenChange={(next) => (!next && !busy ? onCancel() : undefined)}>
      <AlertDialogContent className="sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle>{title ?? t("unsavedDialog.title")}</AlertDialogTitle>
          <AlertDialogDescription>{body ?? t("unsavedDialog.body")}</AlertDialogDescription>
        </AlertDialogHeader>

        {name !== undefined && onNameChange !== undefined && (
          <div className="flex flex-col gap-1.5 px-4 pt-2">
            <Label htmlFor="unsaved-dialog-name">{nameLabel ?? t("unsavedDialog.nameLabel")}</Label>
            <Input
              id="unsaved-dialog-name"
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              aria-invalid={!!nameError}
              disabled={busy}
            />
          </div>
        )}

        <AlertDialogFooter className="flex-wrap gap-2 [&>button]:min-w-max [&>button]:flex-auto">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {t("unsavedDialog.keepEditing")}
          </Button>
          <Button type="button" variant="outline" onClick={onDiscard} aria-busy={discarding} disabled={busy}>
            <Loader2 aria-hidden="true" className={discarding ? "size-4 animate-spin" : "invisible size-4"} />
            {t("unsavedDialog.discard")}
          </Button>
          <Button
            type="button"
            onClick={onSave}
            aria-busy={saving}
            disabled={busy || !!nameError}
          >
            <Loader2 data-save-indicator="" aria-hidden="true" className={saving ? "size-4 animate-spin" : "invisible size-4"} />
            {t("unsavedDialog.save")}
          </Button>
        </AlertDialogFooter>

        {/* Keep the error below the actions so it doesn't compete with the
            buttons for space in the footer. */}
        {nameError && (
          <p role="alert" className="-mt-1 px-4 pb-3 text-xs text-destructive text-start">
            {nameError}
          </p>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
