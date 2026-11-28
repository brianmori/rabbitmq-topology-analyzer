import { useState } from "react";
import { TRACE_DIRECTION_LABELS } from "../graph/presentation";
import type { TopologyNode, TopologyTraceResponse, TraceDirection } from "../types/topology";

interface TraceControlsProps {
  root: TopologyNode;
  trace: TopologyTraceResponse | null;
  pending: boolean;
  error: string | null;
  onApply: (nodeId: string, direction: TraceDirection, maxHops: number | null) => void;
  onClear: () => void;
}

export function TraceControls({ root, trace, pending, error, onApply, onClear }: TraceControlsProps) {
  const [direction, setDirection] = useState<TraceDirection>("downstream");
  const [depth, setDepth] = useState("3");
  const [allHops, setAllHops] = useState(false);
  const hops = Number(depth);
  const validDepth = /^\d+$/.test(depth) && Number.isSafeInteger(hops) && hops >= 1;

  return (
    <form
      className="trace-controls"
      aria-label="Trace controls"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && (allHops || validDepth)) onApply(root.id, direction, allHops ? null : hops);
      }}
    >
      <strong>Trace from {root.data.name || "(default exchange)"} ({root.data.vhost})</strong>
      <label>
        Direction
        <select
          value={direction}
          disabled={pending}
          onChange={(event) => setDirection(event.currentTarget.value as TraceDirection)}
        >
          <option value="downstream">{TRACE_DIRECTION_LABELS.downstream}</option>
          <option value="upstream">{TRACE_DIRECTION_LABELS.upstream}</option>
          <option value="both">{TRACE_DIRECTION_LABELS.both}</option>
        </select>
      </label>
      <label>
        Depth (hops)
        <input
          type="number"
          min={1}
          step={1}
          required={!allHops}
          disabled={allHops || pending}
          value={depth}
          onChange={(event) => setDepth(event.currentTarget.value)}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={allHops}
          disabled={pending}
          onChange={(event) => setAllHops(event.currentTarget.checked)}
        />
        All hops
      </label>
      <button type="submit" disabled={pending || (!allHops && !validDepth)}>Apply trace</button>
      {(trace || pending) && (
        <button type="button" onClick={onClear}>Clear trace</button>
      )}
      {pending && <span role="status">Tracing configured paths…</span>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
