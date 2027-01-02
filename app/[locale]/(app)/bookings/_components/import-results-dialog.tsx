"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ImportErrorEntry } from "@/app/api/bookings/import/route";
import { cn } from "@/lib/utils";

type Props = {
  open: boolean;
  onClose: () => void;
  errors: ImportErrorEntry[];
  /**
   * Written/skipped counts. Absent when the same dialog explains a preview,
   * where nothing has been written and a summary would be a lie.
   */
  summary?: { created: number; updated: number; skipped: number };
  /**
   * "note": rows that will import with a change (dropped cell etc.). Neutral
   * styling, no kind label, notes keep their line breaks.
   */
  tone?: "error" | "note";
};

/** Error rows drawn before "Show all"; keeps a 500-error import from mounting 500 rows. */
const ERROR_ROW_CAP = 50;

/** Read a display value straight off the raw row — no shape assumptions. */
function cell(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  return typeof v === "string" ? v.trim() : "";
}

function ErrorRow({ entry, tone }: { entry: ImportErrorEntry; tone: "error" | "note" }) {
  const t = useTranslations("app.bookings.import.results");
  const tField = useTranslations("app.bookings.import.fields");
  const [expanded, setExpanded] = useState(false);
  const csvLine = entry.index + 2;

  const title = cell(entry.row, "title");
  const clientName = cell(entry.row, "clientName");
  const clientEmail = cell(entry.row, "clientEmail");
  const client = [clientName, clientEmail].filter(Boolean).join(" · ");

  const kindLabel: Record<ImportErrorEntry["kind"], string> = {
    validation: t("kindValidation"),
    lookup: t("kindLookup"),
    server: t("kindServer"),
  };
  // By kind, not message: results saved before this wording hold the raw error.
  const message =
    entry.kind === "server"
      ? t("saveFailed")
      : entry.message === "booking_not_found_in_workspace"
        ? t("bookingNotFound")
        : entry.message === "client_not_found_in_workspace"
          ? t("clientNotFound")
          : entry.message === "completed_booking_not_paid"
            ? t("completedNotPaid")
            : entry.message;

  return (
    <div className="border-b border-border last:border-0">
      {/* Identity first: which booking failed, then why. A line number alone
          means nothing against a 500-row file. */}
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 bg-muted/40 px-3 py-1.5">
        <span className="text-sm font-medium text-foreground">
          {title || t("untitled")}
        </span>
        {client ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{client}</span>
        ) : null}
        <span className="ms-auto text-[10px] font-medium uppercase tracking-wide text-muted-foreground tabular-nums">
          {t("line", { csvLine })}
        </span>
      </div>

      <div className="px-3 py-2">
        <div className="mb-0.5 flex flex-wrap items-baseline gap-x-2">
          {entry.field ? (
            <span className="text-[10px] text-muted-foreground">
              {tField.has(`${entry.field}.label`) ? tField(`${entry.field}.label`) : entry.field}
            </span>
          ) : null}
          {tone === "error" ? (
            <span
              className={cn(
                "text-[10px] font-medium uppercase tracking-wide",
                entry.kind === "server" ? "text-destructive" : "text-muted-foreground"
              )}
            >
              {kindLabel[entry.kind]}
            </span>
          ) : null}
        </div>
        <p
          className={cn(
            "text-xs",
            tone === "error" ? "text-destructive" : "whitespace-pre-line text-foreground"
          )}
        >
          {message}
        </p>

        <button
          type="button"
          className="mt-1.5 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => setExpanded((p) => !p)}
          aria-expanded={expanded}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3" />
          ) : (
            <ChevronRightIcon className="size-3" />
          )}
          {t("rawRow")}
        </button>
      </div>

      {expanded ? (
        <div className="border-t border-border bg-muted/30 px-3 py-2">
          <pre className="overflow-x-auto whitespace-pre-wrap break-all text-[10px] text-muted-foreground">
            {JSON.stringify(entry.row, null, 2)}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function ImportResultsDialog({ open, onClose, errors, summary, tone = "error" }: Props) {
  const t = useTranslations("app.bookings.import.results");
  const [showAll, setShowAll] = useState(false);
  // Nothing in the file to fix when every row failed on our side.
  const fixable = errors.some((e) => e.kind !== "server");

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent
        showCloseButton
        className="flex max-h-[calc(100vh-3rem)] w-full max-w-lg flex-col gap-0 p-0 sm:max-w-lg"
      >
        <div className="border-b border-border px-4 py-3">
          <DialogTitle>{tone === "note" ? t("notesTitle") : t("title")}</DialogTitle>
        </div>

        <div className="flex-1 overflow-y-auto">
          {(showAll ? errors : errors.slice(0, ERROR_ROW_CAP)).map((e) => (
            <ErrorRow key={e.index} entry={e} tone={tone} />
          ))}
          {!showAll && errors.length > ERROR_ROW_CAP ? (
            <div className="px-3 py-2">
              <button
                type="button"
                className="min-h-11 text-xs font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:min-h-0"
                onClick={() => setShowAll(true)}
              >
                {t("showAll", { count: errors.length })}
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
          {summary ? <span>{t("summary", summary)}</span> : null}
          <span className={cn(!summary && "ms-auto")}>
            {summary ? (fixable ? t("hint") : null) : tone === "note" ? t("notesHint") : t("previewHint")}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
