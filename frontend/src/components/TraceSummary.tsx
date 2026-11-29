import { useState } from "react";
import { TRACE_DIRECTION_LABELS } from "../graph/presentation";
import type { TopologyNode, TopologyTraceResponse } from "../types/topology";

interface TraceSummaryProps {
  trace: TopologyTraceResponse | null;
  nodes: ReadonlyArray<TopologyNode>;
  onFocusResource: (id: string) => void;
  onShowMembership: () => void;
}

type TraceBoundariesProps = Pick<TraceSummaryProps, "nodes" | "onFocusResource"> & {
  trace: TopologyTraceResponse;
};

function countLabel(count: number, label: string): string {
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

function TraceBoundaries({ trace, nodes, onFocusResource }: TraceBoundariesProps) {
  const [open, setOpen] = useState(false);
  const groups = [
    { heading: "Downstream path ends", ids: trace.downstreamEnds },
    { heading: "Upstream path ends", ids: trace.upstreamEnds },
    { heading: "Downstream depth cutoffs", ids: trace.downstreamCutoffs },
    { heading: "Upstream depth cutoffs", ids: trace.upstreamCutoffs },
  ].filter(({ ids }) => ids.length > 0);
  const nodesById = open ? new Map(nodes.map((node) => [node.id, node])) : null;

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Path ends and depth cutoffs</summary>
      {nodesById && (
        <div className="trace-results__boundaries">
          {groups.length === 0 && <p>No captured path ends or depth cutoffs in this trace.</p>}
          {groups.map(({ heading, ids }) => (
            <div key={heading} className="trace-results__group">
              <h3>{heading}</h3>
              <ul>
                {ids.map((id) => {
                  const node = nodesById.get(id);
                  if (!node) return null;
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        className="trace-results__resource"
                        onClick={() => onFocusResource(id)}
                      >
                        <strong>{node.data.kind} {node.data.name || "(default exchange)"}</strong>
                        <span>vhost {node.data.vhost}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </details>
  );
}

export function TraceSummary({ trace, nodes, onFocusResource, onShowMembership }: TraceSummaryProps) {
  const status = trace && [
    countLabel(trace.nodeIds.length, "resource"),
    countLabel(trace.edgeIds.length, "relationship"),
    countLabel(trace.upstreamEnds.length + trace.downstreamEnds.length, "path end"),
    countLabel(trace.upstreamCutoffs.length + trace.downstreamCutoffs.length, "depth cutoff"),
  ].join(", ");

  return (
    <section aria-label={trace ? "Trace results" : undefined} className={trace ? "trace-results" : undefined}>
      <p role="status" className="trace-results__status">
        {trace && (
          <span className="visually-hidden">
            {TRACE_DIRECTION_LABELS[trace.direction]} trace complete.{" "}
            {trace.maxHops === null ? "All hops" : countLabel(trace.maxHops, "hop")}.{" "}
          </span>
        )}
        {status && `${status}.`}
      </p>
      {trace && (
        <>
          <button type="button" className="text-button" onClick={onShowMembership}>
            View trace membership
          </button>
          <TraceBoundaries trace={trace} nodes={nodes} onFocusResource={onFocusResource} />
        </>
      )}
    </section>
  );
}
