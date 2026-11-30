import { useEffect, useId, useMemo, useRef, useState } from "react";
import { routingExchangeLabel } from "../operations/routing";
import type { TopologyNode } from "../types/topology";

const MAX_SUGGESTIONS = 20;

interface RoutingOriginPickerProps {
  exchanges: ReadonlyArray<TopologyNode>;
  selected: TopologyNode | undefined;
  onSelect: (id: string) => void;
}

interface OriginOption {
  value: string;
  name: string;
  label: string;
}

interface OriginComboboxProps {
  label: string;
  resource: "virtual hosts" | "exchanges";
  items: ReadonlyArray<OriginOption>;
  selectedLabel: string | undefined;
  disabledHint?: string;
  onSelect: (value: string | null) => void;
}

function OriginCombobox({ label, resource, items, selectedLabel, disabledHint, onSelect }: OriginComboboxProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputId = useId();
  const listId = `${inputId}-matches`;
  const activeOption = useRef<HTMLLIElement>(null);
  const { options, total } = useMemo(() => {
    if (query === "") return { options: [], total: 0 };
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
  const expanded = open && options.length > 0;
  const highlighted = expanded ? options[activeIndex] : undefined;
  const activeId = highlighted ? `${listId}-${activeIndex}` : undefined;

  useEffect(() => {
    if (activeId) activeOption.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function choose(option: OriginOption) {
    onSelect(option.value);
    setQuery("");
    setOpen(false);
    setActiveIndex(-1);
  }

  return (
    <div className="routing-field">
      <label htmlFor={inputId}>{label}</label>
      <div className="routing-origin-combobox">
        <input
          id={inputId}
          type="text"
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          placeholder={disabledHint ?? "Type part of a name"}
          disabled={disabledHint !== undefined}
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={activeId}
          value={selectedLabel ?? query}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            setOpen(false);
            setActiveIndex(-1);
          }}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setOpen(true);
            setActiveIndex(-1);
            if (selectedLabel !== undefined) onSelect(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape" && open) {
              event.preventDefault();
              setOpen(false);
              setActiveIndex(-1);
            } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length > 0) {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setOpen(true);
              setActiveIndex(!expanded || activeIndex < 0
                ? step === 1 ? 0 : options.length - 1
                : (activeIndex + step + options.length) % options.length);
            } else if (event.key === "Enter" && expanded) {
              event.preventDefault();
              if (highlighted) choose(highlighted);
            }
          }}
        />
        {expanded && (
          <div className="routing-origin-popup">
            <ul id={listId} role="listbox" aria-label={`Matching ${resource}`}>
              {options.map((option, index) => (
                <li
                  key={option.value}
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
            {total > options.length && <p>Showing {options.length} of {total} matches. Type more to narrow the list.</p>}
          </div>
        )}
      </div>
      <p className={query !== "" && total === 0 ? "routing-field-hint" : "visually-hidden"} role="status">
        {query === "" ? "" : total === 0 ? `No matching ${resource}.`
          : expanded ? `${options.length} of ${total} matching ${resource} shown.` : ""}
      </p>
    </div>
  );
}

function vhostLabel(name: string): string {
  return name || "(empty name)";
}

export function RoutingOriginPicker({ exchanges, selected, onSelect }: RoutingOriginPickerProps) {
  const [vhost, setVhost] = useState(selected?.data.vhost ?? null);
  const exchangesByVhost = useMemo(() => {
    const groups = new Map<string, OriginOption[]>();
    for (const { id, data } of exchanges) {
      const option = { value: id, name: data.name, label: routingExchangeLabel(data.name) };
      const group = groups.get(data.vhost);
      if (group) group.push(option);
      else groups.set(data.vhost, [option]);
    }
    return groups;
  }, [exchanges]);
  const vhosts = useMemo(() => [...exchangesByVhost.keys()].sort().map((name) => ({
    value: name, name, label: vhostLabel(name),
  })), [exchangesByVhost]);

  return (
    <>
      <OriginCombobox
        label="Origin virtual host"
        resource="virtual hosts"
        items={vhosts}
        selectedLabel={vhost === null ? undefined : vhostLabel(vhost)}
        disabledHint={vhosts.length === 0 ? "No captured exchanges" : undefined}
        onSelect={(host) => {
          setVhost(host);
          onSelect("");
        }}
      />
      <OriginCombobox
        key={vhost ?? undefined}
        label="Origin exchange"
        resource="exchanges"
        items={vhost === null ? [] : (exchangesByVhost.get(vhost) ?? [])}
        selectedLabel={selected && routingExchangeLabel(selected.data.name)}
        disabledHint={vhost === null ? "Choose a virtual host first" : undefined}
        onSelect={(id) => onSelect(id ?? "")}
      />
    </>
  );
}
