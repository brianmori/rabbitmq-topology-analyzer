import { useEffect, useId, useMemo, useRef, useState } from "react";

const MAX_SUGGESTIONS = 20;

export interface PickerOption {
  value: string;
  name: string;
  label: string;
}

interface SearchablePickerProps {
  label: string;
  resource: "virtual hosts" | "exchanges";
  items: ReadonlyArray<PickerOption>;
  selectedLabel: string | undefined;
  disabledHint?: string;
  busy?: boolean;
  fixedOption?: string;
  clearSelectionOnEdit?: boolean;
  onSelect: (value: string | null) => void;
}

export function SearchablePicker({
  label, resource, items, selectedLabel, disabledHint, busy, fixedOption, clearSelectionOnEdit, onSelect,
}: SearchablePickerProps) {
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputId = useId();
  const listId = `${inputId}-matches`;
  const activeOption = useRef<HTMLLIElement>(null);
  const { options, total } = useMemo(() => {
    if (!query) return { options: [], total: 0 };
    const search = query.toLowerCase();
    const matches = items.filter(({ name, label }) =>
      name.toLowerCase().includes(search) || label.toLowerCase().includes(search),
    );
    // Keep the exact name selectable even when many longer names match it.
    const exact = matches.find(({ name }) => name === query)
      ?? matches.find(({ name }) => name.toLowerCase() === search)
      ?? matches.find(({ label }) => label.toLowerCase() === search);
    const options = exact
      ? [exact, ...matches.filter((option) => option !== exact).slice(0, MAX_SUGGESTIONS - 1)]
      : matches.slice(0, MAX_SUGGESTIONS);
    return { options, total: matches.length };
  }, [items, query]);
  const choices = fixedOption === undefined ? options : [...options, { value: null, label: fixedOption }];
  const expanded = open && !busy && choices.length > 0;
  const highlighted = expanded ? choices[activeIndex] : undefined;
  const activeId = highlighted ? `${listId}-${activeIndex}` : undefined;

  useEffect(() => {
    if (activeId) activeOption.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function choose(option: { value: string | null }) {
    onSelect(option.value);
    setQuery(null);
    setOpen(false);
    setActiveIndex(-1);
  }

  return (
    <div className="routing-field">
      <label htmlFor={inputId}>{label}</label>
      <div className="searchable-picker">
        <input
          id={inputId}
          type="text"
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          placeholder={disabledHint ?? "Type part of a name"}
          disabled={disabledHint !== undefined}
          readOnly={busy}
          aria-disabled={busy || undefined}
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={activeId}
          value={query ?? selectedLabel ?? ""}
          onFocus={(event) => {
            if (!busy) setOpen(true);
            if (!busy && fixedOption !== undefined) event.currentTarget.select();
          }}
          onClick={(event) => {
            if (busy || fixedOption === undefined) return;
            setOpen(true);
            if (query === null) event.currentTarget.select();
          }}
          onBlur={() => {
            if (fixedOption !== undefined) setQuery(null);
            setOpen(false);
            setActiveIndex(-1);
          }}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setOpen(true);
            setActiveIndex(-1);
            if (clearSelectionOnEdit && selectedLabel !== undefined) onSelect(null);
          }}
          onKeyDown={(event) => {
            if (busy || event.nativeEvent.isComposing) return;
            if (event.key === "Escape" && open) {
              event.preventDefault();
              if (fixedOption !== undefined) setQuery(null);
              setOpen(false);
              setActiveIndex(-1);
            } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && choices.length > 0) {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setOpen(true);
              setActiveIndex(!expanded || activeIndex < 0
                ? step === 1 ? 0 : choices.length - 1
                : (activeIndex + step + choices.length) % choices.length);
            } else if (event.key === "Enter" && expanded) {
              event.preventDefault();
              if (highlighted) choose(highlighted);
            }
          }}
        />
        {expanded && (
          <div className="searchable-picker-popup">
            <ul id={listId} role="listbox" aria-label={`Matching ${resource}`}>
              {choices.map((option, index) => (
                <li
                  key={option.value === null ? "all" : `value:${option.value}`}
                  id={`${listId}-${index}`}
                  ref={index === activeIndex ? activeOption : undefined}
                  role="option"
                  aria-selected={index === activeIndex}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(option)}
                >
                  {option.label}
                </li>
              ))}
            </ul>
            {!query && <p>Type part of a name to search.</p>}
            {total > options.length && <p>Showing {options.length} of {total} matches. Type more to narrow the list.</p>}
          </div>
        )}
      </div>
      <p className={query && total === 0 ? "routing-field-hint" : "visually-hidden"} role="status">
        {!query ? "" : total === 0 ? `No matching ${resource}.`
          : expanded ? `${options.length} of ${total} matching ${resource} shown.` : ""}
      </p>
    </div>
  );
}
