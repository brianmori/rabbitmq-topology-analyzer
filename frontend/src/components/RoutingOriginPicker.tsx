import { useEffect, useId, useMemo, useRef, useState } from "react";
import { routingExchangeLabel } from "../operations/routing";
import type { TopologyNode } from "../types/topology";

const MAX_SUGGESTIONS = 20;

interface RoutingOriginPickerProps {
  exchanges: ReadonlyArray<TopologyNode>;
  selected: TopologyNode | undefined;
  onSelect: (id: string) => void;
}

export function RoutingOriginPicker({ exchanges, selected, onSelect }: RoutingOriginPickerProps) {
  const [vhost, setVhost] = useState(selected?.data.vhost ?? null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputId = useId();
  const listId = `${inputId}-matches`;
  const activeOption = useRef<HTMLLIElement>(null);
  const exchangesByVhost = useMemo(() => {
    const groups = new Map<string, TopologyNode[]>();
    for (const exchange of exchanges) {
      const group = groups.get(exchange.data.vhost);
      if (group) group.push(exchange);
      else groups.set(exchange.data.vhost, [exchange]);
    }
    return groups;
  }, [exchanges]);
  const vhosts = useMemo(() => [...exchangesByVhost.keys()].sort(), [exchangesByVhost]);
  const { options, total } = useMemo(() => {
    if (vhost === null || query === "") return { options: [], total: 0 };
    const search = query.toLowerCase();
    const matches = (exchangesByVhost.get(vhost) ?? []).filter(({ data: { name } }) =>
      name.toLowerCase().includes(search) || routingExchangeLabel(name).toLowerCase().includes(search),
    );
    // Keep the exact name selectable even when many longer names match it.
    const exact = matches.find((node) => node.data.name === query)
      ?? matches.find((node) => node.data.name.toLowerCase() === search)
      ?? matches.find((node) => routingExchangeLabel(node.data.name).toLowerCase() === search);
    const options = exact
      ? [exact, ...matches.filter((node) => node !== exact).slice(0, MAX_SUGGESTIONS - 1)]
      : matches.slice(0, MAX_SUGGESTIONS);
    return { options, total: matches.length };
  }, [exchangesByVhost, query, vhost]);
  const expanded = open && options.length > 0;
  const highlighted = expanded ? options[activeIndex] : undefined;
  const activeId = highlighted ? `${listId}-${activeIndex}` : undefined;

  useEffect(() => {
    if (activeId) activeOption.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function choose(node: TopologyNode) {
    onSelect(node.id);
    setQuery("");
    setOpen(false);
    setActiveIndex(-1);
  }

  return (
    <>
      <label className="routing-field">
        Origin virtual host
        <select
          value={vhost === null ? "" : `vhost:${vhost}`}
          disabled={vhosts.length === 0}
          onChange={(event) => {
            setVhost(event.currentTarget.value.slice("vhost:".length));
            setQuery("");
            setOpen(false);
            setActiveIndex(-1);
            onSelect("");
          }}
        >
          <option value="" disabled>{vhosts.length ? "Choose a virtual host" : "No captured exchanges"}</option>
          {vhosts.map((host) => <option key={host} value={`vhost:${host}`}>{host || "(empty name)"}</option>)}
        </select>
      </label>
      <div className="routing-field">
        <label htmlFor={inputId}>Origin exchange</label>
        <div className="routing-origin-combobox">
          <input
            id={inputId}
            type="text"
            role="combobox"
            autoComplete="off"
            spellCheck={false}
            placeholder={vhost === null ? "Choose a virtual host first" : "Type part of a name"}
            disabled={vhost === null}
            aria-autocomplete="list"
            aria-expanded={expanded}
            aria-controls={expanded ? listId : undefined}
            aria-activedescendant={activeId}
            value={selected ? routingExchangeLabel(selected.data.name) : query}
            onFocus={() => setOpen(true)}
            onBlur={() => {
              setOpen(false);
              setActiveIndex(-1);
            }}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setOpen(true);
              setActiveIndex(-1);
              if (selected) onSelect("");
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
              <ul id={listId} role="listbox" aria-label="Matching exchanges">
                {options.map((node, index) => (
                  <li
                    key={node.id}
                    id={`${listId}-${index}`}
                    ref={index === activeIndex ? activeOption : undefined}
                    role="option"
                    aria-selected={index === activeIndex}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(node)}
                  >
                    {routingExchangeLabel(node.data.name)}
                  </li>
                ))}
              </ul>
              {total > options.length && <p>Showing {options.length} of {total} matches. Type more to narrow the list.</p>}
            </div>
          )}
        </div>
        <p className={query !== "" && total === 0 ? "routing-field-hint" : "visually-hidden"} role="status">
          {query === "" ? "" : total === 0 ? "No matching exchanges."
            : expanded ? `${options.length} of ${total} matching exchanges shown.` : ""}
        </p>
      </div>
    </>
  );
}
