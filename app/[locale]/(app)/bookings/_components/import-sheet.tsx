"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGuardedAction } from "@/hooks/use-guarded-action";
import { useInvalidateFor } from "@/hooks/use-data-events";
import { useLocale, useTranslations } from "next-intl";
import { useActionError } from "@/lib/i18n/actionError";
import type { BookingTeamOption } from "../_data/team-options";
import { toast } from "sonner";
import {
  CheckCircleIcon,
  FileTextIcon,
  InfoIcon,
  Loader2Icon,
  SheetIcon,
  UploadIcon,
  XCircleIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { SheetResizeHandle, useSheetResize } from "@/components/ui/sheet-resize";
import { Button } from "@/components/ui/button";
import { parseCsv, decodeCsvBytes, isProbablyText } from "@/lib/utils/csv-parse";
import { EVENT_TYPES, bookingImportRowSchema } from "@/lib/validators/booking";
import { sessionsAreSameDayInTz, splitAtMidnight } from "@/lib/bookings/session-validation";
import {
  MAPPABLE_FIELDS,
  applyMapping,
  assignmentSources,
  autoMapColumns,
  collectUnmappedEnumValues,
  requiredFieldsSatisfied,
  type ColumnMapping,
} from "@/lib/bookings/import-mapping";
import {
  defaultDateOrder,
  isAmbiguousDateColumn,
  type DateOrder,
} from "@/lib/bookings/import-normalize";
import { formatImportInstant, formatImportRange } from "./import-format";
import { FALLBACK_TZ } from "@/lib/utils/timezone";
import type {
  ImportResult,
  DuplicateWarning,
  ImportErrorEntry,
} from "@/app/api/bookings/import/route";
import { ImportResultsDialog } from "./import-results-dialog";
import { ImportDateRange } from "./import-date-range";
import { ImportColumnMapping } from "./import-column-mapping";
import { ImportValueMapping } from "./import-value-mapping";
import { cn } from "@/lib/utils";
import { BOOKING_IMPORT_PROGRESS_EVENT, type BookingImportProgress } from "@/lib/bookings/import-progress";
import { ImportProgressRing, importProgressPercent } from "./import-progress-ring";

type Step = "upload" | "map" | "values" | "preview";

/** Rows drawn in the preview table; the import still processes every row. */
const PREVIEW_ROW_CAP = 100;
// Mirror the server caps (POST /api/bookings/import) so oversized files are
// refused at intake instead of failing after the owner has mapped them.
const MAX_IMPORT_BYTES = 2_000_000;
const MAX_IMPORT_ROWS = 500;

type ParsedRow = {
  index: number;
  raw: Record<string, string>;
  valid: boolean;
  error: string | null;
  errorField?: string;
  /** Localized, non-blocking adjustments (a dropped amount, a made-up title). */
  notes: string[];
  title: string;
  clientName: string;
  startAt: string;
  /** The raw start cell(s) startAt came from; decides whether the preview shows a time. */
  startSource: string;
};

type Props = {
  open: boolean;
  onClose: () => void;
  defaultCurrency: string;
  initialJobId?: string;
  /** Latest owner-scoped status, so reopening an active job has no upload flash. */
  runningJobProgress?: BookingImportProgress | null;
  /** Scopes the sessionStorage resume keys so a workspace switch never reads another workspace's job. */
  workspaceId: string;
  /** Fired once when a job THIS sheet watched run reaches a terminal state. */
  onJobFinished?: (jobId: string) => void;
  /**
   * Workspace IANA timezone. Both the preview and date coercion need it — a
   * bare "2026-06-15" has to land on the workspace's day, not the browser's.
   */
  workspaceTimezone?: string;
  /** The studio's own addresses, never taken for the client in a calendar file. */
  ownEmails?: string[];
  /**
   * Teams the caller can write to. A picker only appears when there is an
   * actual choice; with one team the route's default already lands there.
   */
  teams?: BookingTeamOption[];
};

export function ImportSheet({
  open,
  onClose,
  defaultCurrency,
  initialJobId,
  runningJobProgress,
  workspaceId,
  onJobFinished,
  workspaceTimezone,
  ownEmails,
  teams = [],
}: Props) {
  const resize = useSheetResize({ storageKey: "gw:sheet-w:import", defaultWidth: 672 });
  const t = useTranslations("app.bookings.import");
  const tDialog = useTranslations("app.bookings.import.dialog");
  const tSteps = useTranslations("app.bookings.import.steps");
  const tNav = useTranslations("app.bookings.import.nav");
  const tCoerce = useTranslations("app.bookings.import.coerce");
  const errMsg = useActionError();
  const tCols = useTranslations("app.bookings.import.columns");
  const tField = useTranslations("app.bookings.import.fields");
  const tNotes = useTranslations("app.bookings.import.notes");
  const tEventType = useTranslations("app.bookings.eventTypes");
  const locale = useLocale();
  const invalidateFor = useInvalidateFor();

  const timeZone = workspaceTimezone || FALLBACK_TZ;
  const fieldLabel = useCallback(
    (key: string) => (tField.has(`${key}.label`) ? tField(`${key}.label`) : key),
    [tField]
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef<string | null>(null);
  const jobKey = `gw:booking-import-job:${workspaceId}`;
  const requestKey = `gw:booking-import-request:${workspaceId}`;
  // Where the watched job id came from, and whether THIS mount saw it queued/
  // running. A job first seen already finished is a replay: no toast, no
  // invalidation, no auto-close.
  const jobSourceRef = useRef<"started" | "resume" | "initial">("started");
  const watchedLiveRef = useRef(false);
  const initialRunningJobIdRef = useRef(runningJobProgress?.jobId);

  const [step, setStep] = useState<Step>("upload");
  // Drives which way a step animates in. Purely presentational.
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  const [dragging, setDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [headers, setHeaders] = useState<string[]>([]);
  const [sourceRows, setSourceRows] = useState<Record<string, string>[]>([]);
  const [mapping, setMapping] = useState<ColumnMapping>(() => autoMapColumns([]));
  const [valueMap, setValueMap] = useState<Record<string, Record<string, string>>>({});
  const [dateOrder, setDateOrder] = useState<DateOrder>(() => defaultDateOrder(timeZone));
  const [autoMapped, setAutoMapped] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  /** A calendar too big for one import, waiting for the user to choose dates. */
  const [oversized, setOversized] = useState<{ headers: string[]; rows: Record<string, string>[] } | null>(null);
  const [skippedEvents, setSkippedEvents] = useState(0);
  const [showResultsDialog, setShowResultsDialog] = useState(false);
  const [showPreviewErrors, setShowPreviewErrors] = useState(false);
  const [showPreviewNotes, setShowPreviewNotes] = useState(false);

  const writableTeams = useMemo(
    () => teams.filter((team) => team.isActive && team.isLead),
    [teams]
  );
  const [teamId, setTeamId] = useState<string>("");
  const [duplicateWarning, setDuplicateWarning] = useState<DuplicateWarning[] | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(() =>
    initialJobId ? null : runningJobProgress?.jobId ?? sessionStorage.getItem(jobKey));
  const [jobProgress, setJobProgress] = useState<{ done: number; total: number } | null>(() =>
    !initialJobId && runningJobProgress
      ? { done: runningJobProgress.doneGroups, total: runningJobProgress.totalGroups } : null);
  const [jobFailed, setJobFailed] = useState(false);
  // True only once the job is known queued/running; a resumed id is not busy
  // until the first status response says so.
  const [jobLive, setJobLive] = useState(() => activeJobId !== null);

  const resetImportState = useCallback(() => {
    sessionStorage.removeItem(jobKey);
    sessionStorage.removeItem(requestKey);
    setStep("upload");
    setDirection("forward");
    setHeaders([]);
    setSourceRows([]);
    setMapping(autoMapColumns([]));
    setValueMap({});
    setDateOrder(defaultDateOrder(timeZone));
    setAutoMapped(false);
    setParsing(false);
    setFileName(null);
    setParseError(null);
    setOversized(null);
    setSkippedEvents(0);
    setImportResult(null);
    setShowResultsDialog(false);
    setShowPreviewErrors(false);
    setShowPreviewNotes(false);
    setTeamId("");
    setDuplicateWarning(null);
    requestIdRef.current = null;
    setActiveJobId(null);
    setJobProgress(null);
    setJobFailed(false);
    setJobLive(false);
  }, [timeZone, jobKey, requestKey]);

  // ── mapping-derived data ───────────────────────────────────────────────────

  const unmapped = useMemo(
    () => (sourceRows.length ? collectUnmappedEnumValues(sourceRows, mapping) : []),
    [sourceRows, mapping]
  );

  // A suggestion the dropdown shows as pre-selected has to actually be what
  // applyMapping resolves against, or a value the UI showed as already
  // matched still fails to import as unrecognized. Derived, not stored: an
  // entry the user has actually answered (present in valueMap, even as "")
  // always wins over the guess.
  const effectiveValueMap = useMemo(() => {
    const merged: Record<string, Record<string, string>> = {};
    for (const [field, answers] of Object.entries(valueMap)) merged[field] = { ...answers };
    for (const entry of unmapped) {
      if (entry.suggestion === null) continue;
      if (merged[entry.field]?.[entry.value] !== undefined) continue;
      merged[entry.field] = { ...merged[entry.field], [entry.value]: entry.suggestion };
    }
    return merged;
  }, [valueMap, unmapped]);

  /** Which column each choice field reads, so the value step can name it. */
  const enumSourceColumns = useMemo(() => {
    const out: Record<string, string> = {};
    for (const field of MAPPABLE_FIELDS) {
      const [first] = assignmentSources(mapping[field.key]);
      if (first) out[field.key] = first;
    }
    return out;
  }, [mapping]);

  /**
   * A sample value from the FIRST ambiguous mapped date column (startAt
   * checked before endAt), or null if none is ambiguous. One global value,
   * not per-field: if both startAt and endAt are mapped and only one is
   * genuinely ambiguous, the single dateOrder toggle still renders on both
   * date cards. Shown so the order question is about their data rather than
   * an abstract preference.
   */
  const ambiguousDateExample = useMemo(() => {
    for (const key of ["startAt", "endAt"]) {
      for (const source of assignmentSources(mapping[key])) {
        const column = sourceRows.map((r) => r[source] ?? "");
        if (isAmbiguousDateColumn(column)) return column.find((v) => v.trim()) ?? null;
      }
    }
    return null;
  }, [mapping, sourceRows]);

  // Title is required, so a row without one gets a readable stand-in rather
  // than failing: "Jane Smith – Wedding", else "Jane Smith – Jun 15, 2026".
  const titleFallback = useCallback(
    (values: Record<string, string>) => {
      const client = values.clientName?.trim();
      if (!client) return t("results.untitled");
      const type = values.eventType?.trim();
      if (type) {
        const known = (EVENT_TYPES as readonly string[]).includes(type);
        return t("titleWithType", { client, type: known ? tEventType(type) : type });
      }
      if (values.startAt) {
        return t("titleWithDate", {
          client,
          date: formatImportInstant(values.startAt, locale, timeZone, ""),
        });
      }
      return t("results.untitled");
    },
    [t, tEventType, locale, timeZone]
  );

  const mappedRows = useMemo(
    () =>
      sourceRows.length
        ? applyMapping(sourceRows, mapping, {
            timeZone,
            dateOrder,
            valueMap: effectiveValueMap,
            titleFallback,
          })
        : [],
    [sourceRows, mapping, timeZone, dateOrder, effectiveValueMap, titleFallback]
  );

  /**
   * Validate the normalized rows for the preview. A mapping issue is reported
   * first: it explains the failure in the user's own words ("we could not read
   * 'to be confirmed' as an amount"), where the schema would only say a
   * required field was missing.
   */
  const rows: ParsedRow[] = useMemo(
    () => {
      const startAssignment = mapping.startAt;
      return mappedRows.map((mapped, i) => {
        const raw = mapped.values;
        const base = {
          index: i,
          raw,
          title: raw.title ?? "",
          clientName: raw.clientName ?? "",
          startAt: raw.startAt ?? "",
          startSource: startAssignment
            ? "constant" in startAssignment
              ? startAssignment.constant
              : assignmentSources(startAssignment)
                  .map((s) => sourceRows[i]?.[s] ?? "")
                  .join(" ")
            : "",
          notes: mapped.notes.map((n) =>
            tNotes(n.reason, { field: fieldLabel(n.field), value: n.value })
          ),
        };

        const issue = mapped.issues[0];
        if (issue) {
          return {
            ...base,
            valid: false,
            error: tCoerce(issue.reason, { field: fieldLabel(issue.field), value: issue.value }),
            errorField: issue.field,
          };
        }

        if (!raw.clientName?.trim()) {
          return {
            ...base,
            valid: false,
            error: t("missingClientName"),
            errorField: "clientName",
          };
        }

        const result = bookingImportRowSchema.safeParse({
          ...raw,
          amountTotal: raw.amountTotal || undefined,
          amountDeposit: raw.amountDeposit || undefined,
          clientEmail: raw.clientEmail || null,
        });
        if (!result.success) {
          const first = result.error.errors[0];
          return {
            ...base,
            valid: false,
            error: first?.message ?? "Invalid row",
            errorField: first?.path?.[0]?.toString(),
          };
        }

        // The route splits a session at the workspace's midnight the same way,
        // and refuses what is still longer than a day.
        const session = { startAt: result.data.startAt, endAt: result.data.endAt ?? result.data.startAt };
        const parts = splitAtMidnight(session, timeZone);
        if (!sessionsAreSameDayInTz(parts, timeZone).ok) {
          return {
            ...base,
            valid: false,
            error: t("tooLong"),
            errorField: "endAt",
          };
        }

        const notes = [...base.notes];
        if (parts.length > 1) {
          const [first, second] = parts.map((p) => formatImportRange(p, locale, timeZone));
          notes.push(tNotes("split_at_midnight", { first, second }));
        } else if (parts[0].endAt < session.endAt) {
          notes.push(tNotes("ends_at_midnight", { range: formatImportRange(parts[0], locale, timeZone) }));
        }
        return { ...base, notes, valid: true, error: null };
      });
    },
    [mappedRows, mapping, sourceRows, timeZone, locale, t, tCoerce, tNotes, fieldLabel]
  );

  // Rows sharing a booking_id are ONE booking, and the route rebuilds its
  // sessions from whatever rows arrive. Importing the good half of a group
  // would therefore delete the sessions belonging to the bad half, so a group
  // is all-or-nothing.
  const blockedGroups = useMemo(() => {
    const ids = new Set<string>();
    for (const r of rows) {
      const id = r.raw.bookingId?.trim();
      if (!r.valid && id) ids.add(id);
    }
    return ids;
  }, [rows]);

  const validRows = useMemo(
    () => rows.filter((r) => r.valid && !blockedGroups.has(r.raw.bookingId?.trim() ?? "")),
    [rows, blockedGroups]
  );
  const notedCount = useMemo(
    () => validRows.filter((r) => r.notes.length > 0).length,
    [validRows]
  );
  const invalidRows = useMemo(
    () => rows.filter((r) => !r.valid || blockedGroups.has(r.raw.bookingId?.trim() ?? "")),
    [rows, blockedGroups]
  );
  const invalidIndexes = useMemo(
    () => new Set(invalidRows.map((r) => r.index)),
    [invalidRows]
  );

  // Preview failures reuse the post-import error dialog rather than a second
  // one: same rows, same raw-row drill-down, and the table cell is too narrow
  // to hold a full message.
  const previewErrors: ImportErrorEntry[] = useMemo(
    () =>
      invalidRows.map((r) => ({
        index: r.index,
        row: r.raw,
        field: r.errorField,
        kind: "validation" as const,
        message: r.error ?? t("groupBlocked"),
      })),
    [invalidRows, t]
  );

  // Notes ride the same dialog (tone="note"): one entry per row, every note on it.
  const previewNotes: ImportErrorEntry[] = useMemo(
    () =>
      validRows
        .filter((r) => r.notes.length > 0)
        .map((r) => ({
          index: r.index,
          row: r.raw,
          kind: "validation" as const,
          message: r.notes.join("\n"),
        })),
    [validRows]
  );

  // ── steps ──────────────────────────────────────────────────────────────────

  // The value step only exists when the file actually has values we cannot
  // read, so a clean file never sees an empty screen.
  const steps: Step[] = useMemo(
    () =>
      unmapped.length > 0
        ? ["upload", "map", "values", "preview"]
        : ["upload", "map", "preview"],
    [unmapped.length]
  );
  const stepIndex = Math.max(0, steps.indexOf(step));

  const goTo = useCallback((next: Step, how: "forward" | "back") => {
    setDirection(how);
    setStep(next);
  }, []);

  const goNext = useCallback(() => {
    const next = steps[stepIndex + 1];
    if (next) goTo(next, "forward");
  }, [steps, stepIndex, goTo]);

  const goBack = useCallback(() => {
    const previous = steps[stepIndex - 1];
    if (previous) goTo(previous, "back");
  }, [steps, stepIndex, goTo]);

  // ── import ─────────────────────────────────────────────────────────────────

  const activateJob = useCallback((jobId: string) => {
    sessionStorage.setItem(jobKey, jobId);
    sessionStorage.removeItem(requestKey);
    jobSourceRef.current = "started";
    watchedLiveRef.current = true;
    setActiveJobId(jobId);
    setJobLive(true);
    setJobProgress(null);
  }, [jobKey, requestKey]);

  // `replay`: the job was already finished when first seen (bell link, badge,
  // or a resumed id). Show the result without repeating its side effects.
  const applyResult = useCallback((data: ImportResult, jobId?: string, replay = false) => {
    // Only drop the resume key if it is this job's; a replayed old job must
    // not erase the key of a different job that is still running.
    if (!jobId || sessionStorage.getItem(jobKey) === jobId) sessionStorage.removeItem(jobKey);
    if (!replay) {
      sessionStorage.removeItem(requestKey);
      requestIdRef.current = null;
    }
    setActiveJobId(null);
    setJobLive(false);
    setJobProgress(null);
    setImportResult(data);

    if (replay) {
      if (data.errors.length > 0) setShowResultsDialog(true);
      return;
    }
    const written = data.created + data.updated;
    if (written > 0) {
      toast.success(t("success", { bookings: written, shifts: data.shifts }));
      invalidateFor({ type: "bookings.imported" });
      if (data.errors.length === 0 && !initialJobId) {
        resetImportState();
        onClose();
      }
    }
    if (data.errors.length > 0) {
      setShowResultsDialog(true);
      if (written === 0) toast.error(tDialog("failedWithDetails"));
    }
  }, [t, tDialog, invalidateFor, resetImportState, onClose, initialJobId, jobKey, requestKey]);

  // Volatile callbacks live in refs so the poll effect depends only on the
  // job id: a parent re-render (e.g. each socket progress event) must not
  // tear the poll down and fire an extra status GET.
  const applyResultRef = useRef(applyResult);
  const tDialogRef = useRef(tDialog);
  const onJobFinishedRef = useRef(onJobFinished);
  useEffect(() => {
    applyResultRef.current = applyResult;
    tDialogRef.current = tDialog;
    onJobFinishedRef.current = onJobFinished;
  });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const saved = initialJobId ?? initialRunningJobIdRef.current ?? sessionStorage.getItem(jobKey);
    if (saved) {
      jobSourceRef.current = initialJobId ? "initial" : "resume";
      watchedLiveRef.current = false;
      queueMicrotask(() => {
        if (!cancelled) setActiveJobId(saved);
      });
      return () => { cancelled = true; };
    }
    const pendingRequest = sessionStorage.getItem(requestKey);
    if (!pendingRequest) return;
    void fetch(`/api/bookings/import?requestId=${pendingRequest}`, { cache: "no-store" })
      .then(async (res) => {
        if (res.status === 404) {
          sessionStorage.removeItem(requestKey);
          return;
        }
        const body = await res.json();
        if (!cancelled && res.ok && body?.job?.jobId) activateJob(body.job.jobId);
      })
      .catch(() => {
        // Keep the request ID for the next open when the connection returns.
      });
    return () => { cancelled = true; };
  }, [open, activateJob, initialJobId, jobKey, requestKey]);

  useEffect(() => {
    if (!activeJobId) return;
    const onProgress = (event: Event) => {
      const progress = (event as CustomEvent<BookingImportProgress>).detail;
      if (progress.jobId === activeJobId) {
        setJobProgress({ done: progress.doneGroups, total: progress.totalGroups });
      }
    };
    window.addEventListener(BOOKING_IMPORT_PROGRESS_EVENT, onProgress);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await fetch(`/api/bookings/import?jobId=${encodeURIComponent(activeJobId)}`, {
          cache: "no-store",
        });
        const body = await res.json().catch(() => null);
        if (stopped) return;
        if (!res.ok || !body?.job) {
          if (res.status === 404) {
            if (sessionStorage.getItem(jobKey) === activeJobId) sessionStorage.removeItem(jobKey);
            requestIdRef.current = null;
            setActiveJobId(null);
            setJobLive(false);
            // Job docs expire after 30 days while their notification stays, and
            // a resumed id can belong to another session: neither is a failure.
            if (jobSourceRef.current === "initial") toast.message(tDialogRef.current("resultUnavailable"));
            else if (jobSourceRef.current === "started") toast.error(tDialogRef.current("failedRetry"));
            return;
          }
        } else {
          const job = body.job as {
            status: string;
            doneGroups: number;
            totalGroups: number;
            result?: ImportResult;
          };
          setJobProgress({ done: job.doneGroups, total: job.totalGroups });
          if (job.status === "queued" || job.status === "running") {
            watchedLiveRef.current = true;
            setJobLive(true);
          }
          const replay = !watchedLiveRef.current;
          if (job.status === "completed" && job.result) {
            applyResultRef.current(job.result, activeJobId, replay);
            if (!replay) onJobFinishedRef.current?.(activeJobId);
            return;
          }
          if (job.status === "failed") {
            if (sessionStorage.getItem(jobKey) === activeJobId) sessionStorage.removeItem(jobKey);
            if (!replay) requestIdRef.current = null;
            setActiveJobId(null);
            setJobLive(false);
            setJobFailed(true);
            if (!replay) {
              toast.error(tDialogRef.current("failedRetry"));
              onJobFinishedRef.current?.(activeJobId);
            }
            return;
          }
        }
      } catch {
        // A temporary disconnect must not cancel a job running on the server.
      }
      if (!stopped) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => {
      stopped = true;
      window.removeEventListener(BOOKING_IMPORT_PROGRESS_EVENT, onProgress);
      if (timer) clearTimeout(timer);
    };
  }, [activeJobId, jobKey]);

  const { loading: importing, trigger: triggerImport } = useGuardedAction(
    useCallback(async (confirmDuplicates = false) => {
      if (validRows.length === 0) return;

      setImportResult(null);
      setJobFailed(false);
      const payload = validRows.map((r) => ({
        ...r.raw,
        amountTotal: r.raw.amountTotal || undefined,
        amountDeposit: r.raw.amountDeposit || undefined,
        clientEmail: r.raw.clientEmail || null,
        currency: r.raw.currency || defaultCurrency,
      }));
      const requestId = requestIdRef.current ?? crypto.randomUUID();
      requestIdRef.current = requestId;
      sessionStorage.setItem(requestKey, requestId);

      let res: Response;
      try {
        res = await fetch("/api/bookings/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            rows: payload,
            background: true,
            requestId,
            ...(teamId ? { teamId } : {}),
            ...(confirmDuplicates ? { confirmDuplicates: true } : {}),
          }),
        });
      } catch {
        // The start response may have been lost after the job was saved.
        // Recover by the stable request ID before showing an uncertain result.
        try {
          const lookup = await fetch(`/api/bookings/import?requestId=${requestId}`, {
            cache: "no-store",
          });
          const found = await lookup.json();
          if (lookup.ok && found?.job?.jobId) {
            activateJob(found.job.jobId);
            return;
          }
        } catch {
          // Still offline; the same request ID is reused if the owner retries.
        }
        toast.error(tDialog("failedConnection"));
        return;
      }
      const body = await res.json().catch(() => null);

      // Looks already imported. Nothing was written; ask before proceeding.
      if (res.ok && body?.needsConfirmation) {
        setDuplicateWarning(body.duplicates as DuplicateWarning[]);
        return;
      }

      if (body?.error === "import_active" && body?.jobId) {
        toast.message(tDialog("anotherActive"));
        requestIdRef.current = null;
        activateJob(body.jobId);
        return;
      }
      if (res.status === 202 && body?.jobId) {
        activateJob(body.jobId);
        return;
      }

      // A rejected request (429, 403, 400) answers with {error}, not a result.
      // Committing that to state and reading .errors off it throws during the
      // next render and takes the page down with it.
      if (!res.ok || !body || !Array.isArray(body.errors)) {
        toast.error(
          body?.error === "too_many_rows"
            ? t("intake.tooManyRows", { count: body.count ?? 0, max: body.max ?? MAX_IMPORT_ROWS })
            : errMsg(body?.error, { seconds: body?.seconds ?? 60 })
        );
        return;
      }

      const data: ImportResult = body;
      applyResult(data);
    }, [validRows, defaultCurrency, teamId, t, tDialog, errMsg, applyResult, activateJob, requestKey]),
    {
      onError: () => {
        toast.error(tDialog("failedRetry"));
      },
    }
  );

  // The sheet stays locked while the import request is in flight. The table
  // behind it refreshes via the data-event invalidation, not a blocking refresh.
  const busy = importing || (activeJobId !== null && jobLive);

  // ── file intake ────────────────────────────────────────────────────────────

  const receive = useCallback(
    (nextHeaders: string[], nextRows: Record<string, string>[]) => {
      const auto = autoMapColumns(nextHeaders);
      const complete = requiredFieldsSatisfied(auto);
      setHeaders(nextHeaders);
      setSourceRows(nextRows);
      setMapping(auto);
      setAutoMapped(complete);
      // A file that already speaks our language (our template, or a Gallurio
      // export) goes straight to the preview, exactly as it always did. The
      // mapping step is still one click away.
      setDirection("forward");
      setStep(complete && collectUnmappedEnumValues(nextRows, auto).length === 0 ? "preview" : "map");
    },
    []
  );

  // Size/row-count/emptiness gates shared by the CSV and XLSX paths. Sets the
  // upload-step error and returns false when the file should be refused.
  const checkIntake = useCallback(
    (h: string[], r: Record<string, string>[]) => {
      if (!h.some((x) => x.trim())) {
        setParseError(t("intake.empty"));
        return false;
      }
      if (r.length === 0) {
        setParseError(t("intake.noRows"));
        return false;
      }
      if (r.length > MAX_IMPORT_ROWS) {
        setParseError(t("intake.tooManyRows", { count: r.length, max: MAX_IMPORT_ROWS }));
        return false;
      }
      return true;
    },
    [t]
  );

  // Maps the preview endpoint's error body to specific copy.
  const intakeErrorCopy = useCallback(
    (data: { error?: string; count?: number; max?: number; seconds?: number } | null) => {
      switch (data?.error) {
        case "import_too_large":
          return t("intake.tooLarge");
        case "too_many_rows":
          return t("intake.tooManyRows", {
            count: data.count ?? MAX_IMPORT_ROWS + 1,
            max: data.max ?? MAX_IMPORT_ROWS,
          });
        case "rate_limited":
          return errMsg("rate_limited", { seconds: data.seconds ?? 60 });
        default:
          return t("parseError");
      }
    },
    [t, errMsg]
  );

  const processFile = useCallback(
    (file: File) => {
      const isXlsx = file.name.toLowerCase().endsWith(".xlsx");
      const isIcs = file.name.toLowerCase().endsWith(".ics") || file.type === "text/calendar";
      const isCsv = file.name.toLowerCase().endsWith(".csv") || file.type === "text/csv";
      if (!isXlsx && !isIcs && !isCsv) {
        setParseError(file.name.toLowerCase().endsWith(".xls") ? t("intake.oldExcel") : t("parseError"));
        return;
      }
      if (file.size > MAX_IMPORT_BYTES) {
        setParseError(t("intake.tooLarge"));
        return;
      }
      // A finished import's result may still be loading; it must not cover this file.
      setActiveJobId(null);
      setFileName(file.name);
      requestIdRef.current = crypto.randomUUID();
      setHeaders([]);
      setSourceRows([]);
      setImportResult(null);
      setParseError(null);
      setOversized(null);
      setSkippedEvents(0);
      setValueMap({});

      // XLSX is binary, so it is parsed server-side rather than shipping a
      // spreadsheet library to the browser. That round-trip is the one real
      // wait in this flow, so the mapping step shows a skeleton meanwhile.
      if (isXlsx) {
        setParsing(true);
        setDirection("forward");
        setStep("map");
        const body = new FormData();
        body.append("file", file);
        void fetch("/api/bookings/import", { method: "POST", body })
          .then(async (res) => {
            const data = await res.json().catch(() => null);
            if (!res.ok || !data?.rows) {
              setParseError(intakeErrorCopy(data));
              setStep("upload");
              return;
            }
            const h = (data.headers as string[]) ?? [];
            const r = data.rows as Record<string, string>[];
            if (!checkIntake(h, r)) {
              setStep("upload");
              return;
            }
            receive(h, r);
          })
          .catch(() => {
            setParseError(t("intake.offline"));
            setStep("upload");
          })
          .finally(() => setParsing(false));
        return;
      }

      // Calendar files are parsed here, with the library loaded on demand.
      if (isIcs) {
        setParsing(true);
        setDirection("forward");
        setStep("map");
        void Promise.all([file.arrayBuffer(), import("@/lib/bookings/ics-parse")])
          .then(([buffer, { parseIcs }]) => {
            const parsed = parseIcs(decodeCsvBytes(new Uint8Array(buffer)), new Date(), ownEmails);
            setSkippedEvents(parsed.skipped);
            if (parsed.rows.length === 0) {
              setParseError(parsed.skipped > 0 ? t("parseError") : t("intake.noEvents"));
              setStep("upload");
            } else if (parsed.rows.length > MAX_IMPORT_ROWS && !parsed.truncated) {
              setOversized({ headers: parsed.headers, rows: parsed.rows });
              setStep("upload");
            } else if (checkIntake(parsed.headers, parsed.rows)) {
              receive(parsed.headers, parsed.rows);
            } else {
              setStep("upload");
            }
          })
          .catch(() => {
            setParseError(t("parseError"));
            setStep("upload");
          })
          .finally(() => setParsing(false));
        return;
      }

      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const bytes = new Uint8Array(e.target?.result as ArrayBuffer);
          if (!isProbablyText(bytes)) {
            setParseError(t("intake.notText"));
            return;
          }
          const parsed = parseCsv(decodeCsvBytes(bytes));
          if (!checkIntake(parsed.headers, parsed.rows)) return;
          receive(parsed.headers, parsed.rows);
        } catch {
          setParseError(t("parseError"));
        }
      };
      reader.readAsArrayBuffer(file);
    },
    [t, receive, checkIntake, intakeErrorCopy, ownEmails]
  );

  const onInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processFile(file);
    e.target.value = "";
  };

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      const file = e.dataTransfer.files[0];
      if (file) processFile(file);
    },
    [processFile]
  );

  function handleClose() {
    if (importing) return;
    if (activeJobId) {
      onClose();
      return;
    }
    resetImportState();
    onClose();
  }

  const done = importResult !== null;
  const canContinue = step === "map" ? requiredFieldsSatisfied(mapping) && !parsing : true;
  // The rail opens exactly what Back/Continue could reach: nothing past the
  // upload without a file, nothing past matching until it is complete, and
  // nothing at all once an import is running or finished.
  const canVisit = (target: Step) =>
    target !== step &&
    !busy &&
    !parsing &&
    !done &&
    (target === "upload" ||
      (sourceRows.length > 0 && (target === "map" || requiredFieldsSatisfied(mapping))));

  return (
    <>
      <Sheet open={open} onOpenChange={handleClose}>
        <SheetContent
          side="right"
          showCloseButton
          // The default right-side sheet is w-3/4 capped at sm, which leaves
          // the mapping grid a single cramped column. Full width on a phone,
          // wide enough for two columns from sm up.
          // `!` required: SheetContent base has data-[side=right]:w-3/4 and
          // sm:max-w-sm; attribute selectors out-specify plain utilities.
          {...resize.sheetProps}
          className="flex w-full! flex-col gap-0 p-0 data-resizing:transition-none sm:w-(--sheet-w)! sm:max-w-none!"
        >
          <SheetResizeHandle resize={resize} />
          <div className="border-b border-border px-4 py-3">
            <SheetTitle>{t("title")}</SheetTitle>
            <StepRail
              steps={steps}
              current={stepIndex}
              label={(s) => tSteps(s)}
              canVisit={canVisit}
              onVisit={(s) => goTo(s, steps.indexOf(s) < stepIndex ? "back" : "forward")}
              position={(i) => tSteps("position", { current: i + 1, total: steps.length })}
            />
          </div>

          <div className="@container relative min-h-0 flex-1 overflow-y-auto px-4 py-4">
            {initialJobId && importResult ? (
              <div role="status" className="mb-4 border border-border bg-muted/30 p-3 text-sm">
                {t("success", { bookings: importResult.created + importResult.updated, shifts: importResult.shifts })}
              </div>
            ) : null}
            {jobFailed ? (
              <div role="alert" className="mb-4 border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                {tDialog("failedRetry")}
              </div>
            ) : null}
            {skippedEvents > 0 && step !== "upload" && !busy ? (
              <p role="status" className="mb-4 border border-border bg-muted/30 p-3 text-sm">
                {t("range.skipped", { count: skippedEvents })}
              </p>
            ) : null}
            {!busy ? <div
              key={step}
              data-direction={direction}
              className={cn(
                "min-h-full",
                "motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200",
                direction === "forward"
                  ? "motion-safe:slide-in-from-bottom-3"
                  : "motion-safe:slide-in-from-top-3",
                step === "upload" && "flex flex-col"
              )}
            >
              {step === "upload" ? (
                <UploadStep
                  dragging={dragging}
                  setDragging={setDragging}
                  onDrop={onDrop}
                  onPick={() => fileInputRef.current?.click()}
                  inputRef={fileInputRef}
                  onInputChange={onInputChange}
                  parseError={parseError}
                  range={
                    oversized ? (
                      <ImportDateRange
                        rows={oversized.rows}
                        max={MAX_IMPORT_ROWS}
                        timeZone={timeZone}
                        onApply={(picked) => {
                          // Different rows are a different import, never a retry.
                          requestIdRef.current = crypto.randomUUID();
                          receive(oversized.headers, picked);
                        }}
                      />
                    ) : null
                  }
                  labels={{
                    dropzone: t("dropzone"),
                    dropzoneActive: t("dropzoneActive"),
                    templateCsv: t("templateCsv"),
                    templateXlsx: t("templateXlsx"),
                    icsHint: t("icsHint"),
                  }}
                />
              ) : null}

              {step === "map" ? (
                <ImportColumnMapping
                  headers={headers}
                  sampleRow={sourceRows[0]}
                  rowCount={sourceRows.length}
                  mapping={mapping}
                  onChange={setMapping}
                  dateOrder={dateOrder}
                  onDateOrderChange={setDateOrder}
                  timeZone={timeZone}
                  ambiguousDateExample={ambiguousDateExample}
                  loading={parsing}
                />
              ) : null}

              {step === "values" ? (
                <ImportValueMapping
                  unmapped={unmapped}
                  valueMap={effectiveValueMap}
                  onChange={setValueMap}
                  sourceColumns={enumSourceColumns}
                />
              ) : null}

              {step === "preview" ? (
                <PreviewStep
                  rows={rows}
                  notedCount={notedCount}
                  invalidCount={invalidRows.length}
                  invalidIndexes={invalidIndexes}
                  formatStart={(iso, source) => formatImportInstant(iso, locale, timeZone, source)}
                  fileName={fileName}
                  autoMapped={autoMapped}
                  onReviewMapping={() => goTo("map", "back")}
                  onShowErrors={() => setShowPreviewErrors(true)}
                  onShowNotes={() => setShowPreviewNotes(true)}
                  writableTeams={writableTeams}
                  teamId={teamId}
                  setTeamId={setTeamId}
                  disabled={busy}
                  labels={{
                    preview: t("preview", { total: rows.length }),
                    total: t("totalCount", { count: rows.length }),
                    notes: t("notesCount", { count: notedCount }),
                    invalid: t("invalidCount", { count: invalidRows.length }),
                    reviewMapping: tNav("reviewMapping"),
                    reviewMappingAction: tNav("reviewMappingAction"),
                    groupBlocked: t("groupBlocked"),
                    moreRows: (count: number) => t("previewMore", { count }),
                    teamLabel: tDialog("teamLabel"),
                    teamDefault: tDialog("teamDefault"),
                    col: (k: "row" | "title" | "client" | "start" | "error") => tCols(k),
                  }}
                />
              ) : null}
            </div> : null}

            {busy ? (
              <div
                role="status"
                aria-live="polite"
                className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background/80 backdrop-blur-xs"
              >
                {activeJobId && jobProgress ? (
                  <div
                    role="progressbar"
                    aria-label={tNav("committing")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={importProgressPercent(jobProgress.done, jobProgress.total)}
                    className="relative flex size-14 items-center justify-center text-brand"
                  >
                    <ImportProgressRing done={jobProgress.done} total={jobProgress.total} className="size-14" />
                    <span aria-hidden="true" className="absolute text-xs font-medium tabular-nums">
                      {importProgressPercent(jobProgress.done, jobProgress.total)}%
                    </span>
                  </div>
                ) : <Loader2Icon className="size-6 animate-spin text-brand" />}
                <p className="text-sm text-muted-foreground">
                  {tNav("committing")}
                </p>
                {activeJobId && jobProgress ? (
                  <div className="w-56 space-y-2 text-center">
                    <p className="text-xs text-muted-foreground">
                      {tNav("progress", { done: jobProgress.done, total: jobProgress.total })}
                    </p>
                    <p className="text-xs text-muted-foreground">{tNav("background")}</p>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div
            data-testid="import-footer"
            className="flex flex-col items-end gap-2 border-t border-border bg-muted/30 px-4 py-3"
          >
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={!activeJobId && stepIndex > 0 && !done ? goBack : handleClose}
                disabled={importing}
              >
                {activeJobId ? tDialog("close") : stepIndex > 0 && !done ? tNav("back") : done ? tDialog("close") : tDialog("cancel")}
              </Button>

              {step !== "preview" && step !== "upload" ? (
                <Button
                  type="button"
                  variant="brand"
                  size="sm"
                  onClick={goNext}
                  disabled={!canContinue}
                >
                  {tNav("continue")}
                </Button>
              ) : null}

              {step === "preview" && !done && validRows.length > 0 ? (
                <Button
                  type="button"
                  variant="brand"
                  size="sm"
                  // Wrapped: passing the handler directly would hand the click
                  // event in as confirmDuplicates, which is truthy, so the
                  // warning would never be shown.
                  onClick={() => void triggerImport()}
                  loading={busy}
                >
                  {busy ? t("importing") : t("importButton", { count: validRows.length })}
                </Button>
              ) : null}

              {importResult && importResult.errors.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowResultsDialog(true)}
                >
                  {tDialog("viewErrors", { n: importResult.errors.length })}
                </Button>
              ) : null}
            </div>

            {step === "preview" && !done && validRows.length === 0 ? (
              <p className="text-end text-xs text-muted-foreground">{t("noValidRows")}</p>
            ) : null}
            {importResult ? (
              <p className="text-end text-xs text-muted-foreground">
                {t("success", {
                  bookings: importResult.created + importResult.updated,
                  shifts: importResult.shifts,
                })}
              </p>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>

      {duplicateWarning ? (
        <Dialog open onOpenChange={(next) => !next && setDuplicateWarning(null)}>
          <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 sm:max-w-md">
            <DialogTitle>{tDialog("duplicateTitle")}</DialogTitle>
            <p className="text-sm text-muted-foreground">
              {tDialog("duplicateBody", { count: duplicateWarning.length })}
            </p>
            <ul className="flex min-h-0 flex-col gap-1 overflow-y-auto text-sm">
              {duplicateWarning.map((d) => (
                <li key={d.index} className="flex flex-col border border-border px-3 py-2">
                  <span className="font-medium text-foreground">{d.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {d.teamName
                      ? tDialog("duplicateOnTeam", { team: d.teamName })
                      : tDialog("duplicateNoTeam")}
                  </span>
                </li>
              ))}
            </ul>
            <DialogFooter className="static mx-0 mb-0 border-t-0 bg-transparent p-0 sm:justify-end">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDuplicateWarning(null)}
                className="min-h-11 sm:min-h-0"
              >
                {tDialog("cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setDuplicateWarning(null);
                  void triggerImport(true);
                }}
                className="min-h-11 sm:min-h-0"
              >
                {tDialog("duplicateContinue")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {importResult && importResult.errors.length > 0 ? (
        <ImportResultsDialog
          open={showResultsDialog}
          onClose={() => setShowResultsDialog(false)}
          errors={importResult.errors}
          summary={{
            created: importResult.created,
            updated: importResult.updated,
            skipped: importResult.skipped,
          }}
        />
      ) : null}

      {previewErrors.length > 0 ? (
        <ImportResultsDialog
          open={showPreviewErrors}
          onClose={() => setShowPreviewErrors(false)}
          errors={previewErrors}
        />
      ) : null}

      {previewNotes.length > 0 ? (
        <ImportResultsDialog
          open={showPreviewNotes}
          onClose={() => setShowPreviewNotes(false)}
          errors={previewNotes}
          tone="note"
        />
      ) : null}
    </>
  );
}

/** Where you are, how far is left, and a way to jump between the steps already open. */
function StepRail({
  steps,
  current,
  label,
  canVisit,
  onVisit,
  position,
}: {
  steps: Step[];
  current: number;
  label: (step: Step) => string;
  canVisit: (step: Step) => boolean;
  onVisit: (step: Step) => void;
  position: (index: number) => string;
}) {
  return (
    <div className="mt-2 flex items-center">
      <ol className="flex min-w-0 flex-1 items-center gap-1.5">
        {steps.map((s, i) => (
          <li key={s} className="min-w-0 flex-1">
            <button
              type="button"
              disabled={!canVisit(s)}
              onClick={() => onVisit(s)}
              aria-current={i === current ? "step" : undefined}
              aria-label={`${position(i)}: ${label(s)}`}
              className={cn(
                "group/step flex min-h-11 w-full min-w-0 flex-col justify-center gap-1 text-start text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring enabled:cursor-pointer enabled:hover:text-foreground sm:min-h-8",
                i === current ? "font-medium text-foreground" : "text-muted-foreground"
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-0.5 w-full shrink-0 motion-safe:transition-colors",
                  i <= current ? "bg-brand" : "bg-border group-enabled/step:group-hover/step:bg-muted-foreground"
                )}
              />
              <span className="w-full truncate group-enabled/step:underline-offset-4 group-enabled/step:group-hover/step:underline">
                {label(s)}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

function UploadStep({
  dragging,
  setDragging,
  onDrop,
  onPick,
  inputRef,
  onInputChange,
  parseError,
  range,
  labels,
}: {
  dragging: boolean;
  setDragging: (next: boolean) => void;
  onDrop: (e: React.DragEvent) => void;
  onPick: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  parseError: string | null;
  range: React.ReactNode;
  labels: {
    dropzone: string;
    dropzoneActive: string;
    templateCsv: string;
    templateXlsx: string;
    icsHint: string;
  };
}) {
  return (
    <div data-testid="import-upload-step" className="flex min-h-full flex-1 flex-col gap-3">
      <div
        role="button"
        tabIndex={0}
        aria-label={labels.dropzone}
        className={cn(
          "flex min-h-48 flex-1 cursor-pointer flex-col items-center justify-center gap-3 border-2 border-dashed px-6 py-12 text-center motion-safe:transition-colors",
          dragging
            ? "border-brand bg-brand/5 text-brand"
            : "border-border text-muted-foreground hover:border-brand hover:text-brand"
        )}
        onClick={onPick}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") onPick();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <UploadIcon className="size-8 opacity-60" />
        <p className="text-sm">{dragging ? labels.dropzoneActive : labels.dropzone}</p>
        <input
          ref={inputRef}
          type="file"
          accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.ics,text/calendar"
          className="sr-only"
          onChange={onInputChange}
        />
      </div>

      {parseError ? <p className="text-sm text-destructive">{parseError}</p> : null}
      {range}

      {/* Served by the route, not built here: the XLSX is a zip, and
          generating both server-side is what keeps them identical. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <a
          href="/api/bookings/import?format=csv"
          download
          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          <FileTextIcon className="me-1 inline size-3" />
          {labels.templateCsv}
        </a>
        <a
          href="/api/bookings/import?format=xlsx"
          download
          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          <SheetIcon className="me-1 inline size-3" />
          {labels.templateXlsx}
        </a>
      </div>
      <p className="text-xs text-muted-foreground">{labels.icsHint}</p>
    </div>
  );
}

function PreviewStep({
  rows,
  notedCount,
  invalidCount,
  invalidIndexes,
  formatStart,
  fileName,
  autoMapped,
  onReviewMapping,
  onShowErrors,
  onShowNotes,
  writableTeams,
  teamId,
  setTeamId,
  disabled,
  labels,
}: {
  rows: ParsedRow[];
  notedCount: number;
  invalidCount: number;
  invalidIndexes: Set<number>;
  formatStart: (iso: string, source: string) => string;
  fileName: string | null;
  autoMapped: boolean;
  onReviewMapping: () => void;
  onShowErrors: () => void;
  onShowNotes: () => void;
  writableTeams: BookingTeamOption[];
  teamId: string;
  setTeamId: (next: string) => void;
  disabled: boolean;
  labels: {
    preview: string;
    total: string;
    notes: string;
    invalid: string;
    reviewMapping: string;
    reviewMappingAction: string;
    groupBlocked: string;
    moreRows: (count: number) => string;
    teamLabel: string;
    teamDefault: string;
    col: (k: "row" | "title" | "client" | "start" | "error") => string;
  };
}) {
  // One reason per row, tappable (the title attr alone is hover-only). Rendered
  // in the Notes column from sm up and under the title below it.
  const reason = (row: ParsedRow, bad: boolean, noted: boolean) => (
    <>
      {noted ? (
        <button
          type="button"
          onClick={onShowNotes}
          className="block max-w-full truncate text-start underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {row.notes[0]}
        </button>
      ) : null}
      {bad ? (
        // The cell truncates a long message; the dialog shows it whole
        // alongside the raw row.
        <button
          type="button"
          onClick={onShowErrors}
          className="text-start underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {row.error ?? labels.groupBlocked}
        </button>
      ) : null}
    </>
  );
  return (
    <div className="flex flex-col gap-3">
      {/* A file whose COLUMNS we matched without asking still says so, and
          offers to reopen that column-mapping step — silently guessing and
          never mentioning it is how a wrong column reaches the database
          unnoticed. autoMapped only covers the column step; a file can still
          land on the value step afterward if it has unrecognized enum values. */}
      {autoMapped ? (
        <div className="flex flex-wrap items-center gap-2 bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          <CheckCircleIcon className="size-3.5 shrink-0 text-brand" />
          <span>{labels.reviewMapping}</span>
          <button
            type="button"
            onClick={onReviewMapping}
            className="font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {labels.reviewMappingAction}
          </button>
        </div>
      ) : null}

      {writableTeams.length > 1 ? (
        <div className="flex flex-col gap-1">
          <label htmlFor="import-team" className="text-xs font-medium text-foreground">
            {labels.teamLabel}
          </label>
          <select
            id="import-team"
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
            disabled={disabled}
            className="border border-border bg-background px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          >
            <option value="">{labels.teamDefault}</option>
            {writableTeams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="font-medium">{labels.preview}</span>
        <span className="text-xs text-foreground">{labels.total}</span>
        {notedCount > 0 ? (
          <span className="text-xs text-muted-foreground">
            <span aria-hidden="true">· </span>
            <button
              type="button"
              onClick={onShowNotes}
              className="underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {labels.notes}
            </button>
          </span>
        ) : null}
        {invalidCount > 0 ? (
          <span className="text-xs text-muted-foreground">
            <span aria-hidden="true">· </span>
            <button
              type="button"
              onClick={onShowErrors}
              className="text-destructive underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {labels.invalid}
            </button>
          </span>
        ) : null}
        <span className="ms-auto text-xs text-muted-foreground">{fileName}</span>
      </div>

      <div className="border border-border sm:hidden">
        {rows.slice(0, PREVIEW_ROW_CAP).map((row) => {
          const bad = invalidIndexes.has(row.index);
          const noted = !bad && row.notes.length > 0;
          return (
            <div key={row.index} className={cn("min-w-0 border-b border-border px-3 py-2 last:border-0", bad && "bg-destructive/5")}>
              <div className="flex min-w-0 items-start gap-2">
                <span className="shrink-0 tabular-nums text-muted-foreground">{row.index + 1}</span>
                {bad ? <XCircleIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" /> : noted ? <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" /> : <CheckCircleIcon className="mt-0.5 size-3.5 shrink-0 text-foreground" />}
                <div className="min-w-0 flex-1">
                  <p className="break-words font-medium">{row.title || "—"}</p>
                  <p className="break-words text-muted-foreground">{row.clientName || "—"}</p>
                  {bad || noted ? <div className={cn("mt-1 break-words", bad ? "text-destructive" : "text-muted-foreground")}>{reason(row, bad, noted)}</div> : null}
                </div>
              </div>
              <p className="mt-1 whitespace-nowrap ps-9 tabular-nums text-muted-foreground">
                {labels.col("start")}: {row.startAt ? formatStart(row.startAt, row.startSource) : "—"}
              </p>
            </div>
          );
        })}
      </div>

      <div className="hidden overflow-auto border border-border sm:block">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              <th className="w-8 border-b border-border px-2 py-1.5 text-start font-medium">
                {labels.col("row")}
              </th>
              <th className="w-5 border-b border-border px-1 py-1.5" />
              <th className="border-b border-border px-2 py-1.5 text-start font-medium">
                {labels.col("title")}
              </th>
              <th className="border-b border-border px-2 py-1.5 text-start font-medium">
                {labels.col("client")}
              </th>
              <th className="border-b border-border px-2 py-1.5 text-start font-medium">
                {labels.col("start")}
              </th>
              <th className="hidden border-b border-border px-2 py-1.5 text-start font-medium sm:table-cell">
                {labels.col("error")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, PREVIEW_ROW_CAP).map((row) => {
              // Group-blocked rows parse fine on their own but are still not
              // importable. Showing them with a green tick contradicted the
              // counts right above the table.
              const bad = invalidIndexes.has(row.index);
              const noted = !bad && row.notes.length > 0;
              return (
                <tr
                  key={row.index}
                  className={cn(
                    "border-b border-border last:border-0",
                    bad && "bg-destructive/5"
                  )}
                >
                  <td className="px-2 py-1.5 tabular-nums text-muted-foreground">
                    {row.index + 1}
                  </td>
                  <td className="px-1 py-1.5">
                    {bad ? (
                      <XCircleIcon className="size-3.5 text-destructive" />
                    ) : noted ? (
                      <InfoIcon className="size-3.5 text-muted-foreground" />
                    ) : (
                      <CheckCircleIcon className="size-3.5 text-foreground" />
                    )}
                  </td>
                  <td className="max-w-32 truncate px-2 py-1.5">
                    {row.title || "—"}
                    {/* Below sm the reason column is hidden (it scrolls off-screen),
                        so the same reason sits under the title instead. */}
                    {noted || bad ? (
                      <div
                        className={cn(
                          "sm:hidden",
                          bad ? "text-destructive" : "truncate text-muted-foreground"
                        )}
                      >
                        {reason(row, bad, noted)}
                      </div>
                    ) : null}
                  </td>
                  <td className="max-w-28 truncate px-2 py-1.5">{row.clientName || "—"}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">
                    {row.startAt ? formatStart(row.startAt, row.startSource) : "—"}
                  </td>
                  <td
                    className={cn(
                      "hidden max-w-40 px-2 py-1.5 sm:table-cell",
                      bad ? "text-destructive" : "truncate text-muted-foreground"
                    )}
                    title={noted ? row.notes.join("\n") : undefined}
                  >
                    {reason(row, bad, noted)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > PREVIEW_ROW_CAP ? (
        <p className="text-xs text-muted-foreground">
          {labels.moreRows(rows.length - PREVIEW_ROW_CAP)}
        </p>
      ) : null}
    </div>
  );
}
