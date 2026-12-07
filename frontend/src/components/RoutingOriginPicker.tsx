import { useMemo, useState } from "react";
import { routingExchangeLabel } from "../operations/routing";
import type { TopologyNode } from "../types/topology";
import { SearchablePicker, type PickerOption } from "./SearchablePicker";

interface RoutingOriginPickerProps {
  exchanges: ReadonlyArray<TopologyNode>;
  selected: TopologyNode | undefined;
  onSelect: (id: string) => void;
}

function vhostLabel(name: string): string {
  return name || "(empty name)";
}

export function RoutingOriginPicker({ exchanges, selected, onSelect }: RoutingOriginPickerProps) {
  const [vhost, setVhost] = useState(selected?.data.vhost ?? null);
  const exchangesByVhost = useMemo(() => {
    const groups = new Map<string, PickerOption[]>();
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
      <SearchablePicker
        label="Origin virtual host"
        clearSelectionOnEdit
        resource="virtual hosts"
        items={vhosts}
        selectedLabel={vhost === null ? undefined : vhostLabel(vhost)}
        disabledHint={vhosts.length === 0 ? "No captured exchanges" : undefined}
        onSelect={(host) => {
          setVhost(host);
          onSelect("");
        }}
      />
      <SearchablePicker
        key={vhost ?? undefined}
        label="Origin exchange"
        clearSelectionOnEdit
        resource="exchanges"
        items={vhost === null ? [] : (exchangesByVhost.get(vhost) ?? [])}
        selectedLabel={selected && routingExchangeLabel(selected.data.name)}
        disabledHint={vhost === null ? "Choose a virtual host first" : undefined}
        onSelect={(id) => onSelect(id ?? "")}
      />
    </>
  );
}
