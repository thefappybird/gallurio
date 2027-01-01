"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CheckIcon, SearchIcon } from "lucide-react";
import * as Flags from "country-flag-icons/react/3x2";
import { countryOptions } from "@/lib/discover/countries";
import { cn } from "@/lib/utils";

type Props = { selected: string[]; onChange: (next: string[]) => void };

/** The open dropdown's content. Separate module: it carries all the flag artwork. */
export function CountryFilterList({ selected, onChange }: Props) {
  const t = useTranslations("marketing.discover.country");
  const locale = useLocale();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // Picks from earlier lead the list. Frozen while open so rows don't jump under the pointer.
  const [pinned] = useState(() => new Set(selected));

  const options = useMemo(() => {
    const all = countryOptions(locale);
    return [...all.filter((o) => pinned.has(o.code)), ...all.filter((o) => !pinned.has(o.code))];
  }, [locale, pinned]);
  const needle = query.trim().toLowerCase();
  const shown = needle ? options.filter((o) => o.search.includes(needle)) : options;

  useEffect(() => inputRef.current?.focus(), []);

  function move(to: number) {
    const next = Math.max(0, Math.min(to, shown.length - 1));
    setActive(next);
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
  }

  function toggle(code: string) {
    onChange(selected.includes(code) ? selected.filter((c) => c !== code) : [...selected, code]);
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "ArrowDown") move(active + 1);
    else if (event.key === "ArrowUp") move(active - 1);
    else if (event.key === "Enter" && shown[active]) toggle(shown[active].code);
    else return;
    event.preventDefault();
  }

  return (
    <div>
      <div className="relative border-b border-border">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown.length ? `${listId}-${active}` : undefined}
          aria-label={t("search")}
          placeholder={t("search")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-11 w-full bg-transparent ps-9 pe-3 text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>
      <ul id={listId} role="listbox" aria-multiselectable="true" aria-label={t("label")} className="max-h-64 overflow-y-auto p-1">
        {shown.map((option, i) => {
          const Flag = Flags[option.code as keyof typeof Flags];
          const checked = selected.includes(option.code);
          return (
            <li
              key={option.code}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={checked}
              onMouseEnter={() => setActive(i)}
              // Keeps focus in the search box so typing can go on after a pick.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => toggle(option.code)}
              className={cn(
                "flex min-h-10 cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-sm",
                i === active && "bg-muted",
              )}
            >
              <Flag aria-hidden="true" className="h-3.5 w-[21px] shrink-0 ring-1 ring-foreground/10" />
              <span className="min-w-0 flex-1 text-start">{option.name}</span>
              {checked ? <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-brand" /> : null}
            </li>
          );
        })}
      </ul>
      {shown.length === 0 ? (
        <p role="status" className="px-3 pb-3 text-sm text-muted-foreground">
          {t("empty")}
        </p>
      ) : null}
      {selected.length > 0 ? (
        <div className="border-t border-border p-1">
          <button
            type="button"
            onClick={() => onChange([])}
            className="h-10 w-full cursor-pointer px-2.5 text-start text-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {t("clear")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
