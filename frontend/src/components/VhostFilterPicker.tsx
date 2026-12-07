import { useMemo } from "react";
import { SearchablePicker } from "./SearchablePicker";

const ALL_VHOSTS = "All vhosts";

function vhostLabel(name: string): string {
  return name === ALL_VHOSTS ? `"${name}"` : name || "(empty vhost)";
}

interface VhostFilterPickerProps {
  label: string;
  vhosts: ReadonlyArray<string>;
  value: string | null;
  busy?: boolean;
  onSelect: (vhost: string | null) => void;
}

export function VhostFilterPicker({ label, vhosts, value, busy, onSelect }: VhostFilterPickerProps) {
  const items = useMemo(() => vhosts.map((name) => ({ value: name, name, label: vhostLabel(name) })), [vhosts]);
  return <SearchablePicker label={label} resource="virtual hosts" items={items}
    selectedLabel={value === null ? ALL_VHOSTS : vhostLabel(value)} fixedOption={ALL_VHOSTS}
    busy={busy} onSelect={onSelect} />;
}
