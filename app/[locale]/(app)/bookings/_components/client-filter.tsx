"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CheckIcon, SearchIcon, UserSearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type SelectedClient = { id: string; name: string };

const SEARCH_DEBOUNCE_MS = 250;

/** Button that searches the workspace's clients by name and narrows the list to one of them. */
export function ClientFilter({
  selected,
  onChange,
}: {
  selected: SelectedClient | null;
  /** The picked client's id, or null for all clients. */
  onChange: (clientId: string | null) => void;
}) {
  const t = useTranslations("app.bookings.clientFilter");
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            className={cn("w-full shrink-0 justify-start font-normal min-[360px]:w-40 sm:w-auto sm:max-w-48", selected && "border-foreground")}
            aria-label={selected ? `${t("label")}: ${selected.name}` : t("label")}
          >
            <UserSearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{selected?.name ?? t("label")}</span>
          </Button>
        }
      />
      <PopoverContent align="start" className="w-72 p-0">
        <ClientList
          selected={selected}
          onPick={(id) => {
            setOpen(false);
            if (id !== (selected?.id ?? null)) onChange(id);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** Mounted only while the popover is open, so each opening starts fresh. */
function ClientList({ selected, onPick }: { selected: SelectedClient | null; onPick: (id: string | null) => void }) {
  const t = useTranslations("app.bookings.clientFilter");
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [clients, setClients] = useState<SelectedClient[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => inputRef.current?.focus(), []);

  useEffect(() => {
    const controller = new AbortController();
    const q = query.trim();
    const timer = setTimeout(
      async () => {
        try {
          const params = new URLSearchParams({ limit: "20" });
          if (q) params.set("q", q);
          const res = await fetch(`/api/clients?${params}`, { signal: controller.signal });
          if (!res.ok) throw new Error(String(res.status));
          const found = (await res.json()) as SelectedClient[];
          if (controller.signal.aborted) return;
          setClients(found);
          setFailed(false);
        } catch {
          if (!controller.signal.aborted) setFailed(true);
        }
      },
      q ? SEARCH_DEBOUNCE_MS : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  // "All clients" leads only when there is a choice to undo.
  const options: { id: string | null; name: string }[] = [
    ...(selected && !query.trim() ? [{ id: null, name: t("all") }] : []),
    ...(failed ? [] : (clients ?? [])),
  ];

  function move(to: number) {
    const next = Math.max(0, Math.min(to, options.length - 1));
    setActive(next);
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "ArrowDown") move(active + 1);
    else if (event.key === "ArrowUp") move(active - 1);
    else if (event.key === "Enter" && options[active]) onPick(options[active].id);
    else return;
    event.preventDefault();
  }

  const message = failed ? t("error") : clients === null ? t("loading") : clients.length === 0 ? t("empty") : null;

  return (
    <div>
      <div className="relative border-b border-border">
        <SearchIcon aria-hidden className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={inputRef}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={options.length ? `${listId}-${active}` : undefined}
          aria-label={t("search")}
          placeholder={t("search")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
            // The old names don't answer the new search; Enter must not pick one.
            setClients(null);
            setFailed(false);
          }}
          onKeyDown={onKeyDown}
          className="h-10 rounded-none border-0 bg-transparent ps-8 focus-visible:ring-0"
        />
      </div>
      <ul id={listId} role="listbox" aria-label={t("label")} className="max-h-64 overflow-y-auto p-1">
        {options.map((option, i) => {
          const checked = option.id === (selected?.id ?? null);
          return (
            <li
              key={option.id ?? "all"}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={checked}
              onMouseEnter={() => setActive(i)}
              onClick={() => onPick(option.id)}
              className={cn("flex min-h-10 cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm", i === active && "bg-muted")}
            >
              <span className="min-w-0 flex-1 truncate text-start">{option.name}</span>
              {checked ? <CheckIcon aria-hidden className="size-4 shrink-0 text-brand" /> : null}
            </li>
          );
        })}
      </ul>
      {message ? (
        <p role={failed ? "alert" : "status"} className={cn("px-3 pb-3 text-sm", failed ? "text-destructive" : "text-muted-foreground")}>
          {message}
        </p>
      ) : null}
    </div>
  );
}
