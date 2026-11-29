import { useMemo, useState, type ReactNode } from "react";
import type { VisibleTopology } from "../graph/presentation";
import type { TopologyTraceResponse } from "../types/topology";
import { relationshipEndpointDescription } from "./details";

const PAGE_SIZE = 50;

interface TraceMemberListProps {
  title: string;
  ids: ReadonlyArray<string>;
  renderMember: (id: string) => ReactNode;
}

function TraceMemberList({ title, ids, renderMember }: TraceMemberListProps) {
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(ids.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const offset = currentPage * PAGE_SIZE;
  const end = Math.min(offset + PAGE_SIZE, ids.length);

  return (
    <section className="trace-membership__list" aria-label={title}>
      <h3>{title}</h3>
      {ids.length === 0 ? (
        <p className="muted">No {title.toLowerCase()} in this trace.</p>
      ) : (
        <ul>
          {ids.slice(offset, end).map((id) => <li key={id}>{renderMember(id)}</li>)}
        </ul>
      )}
      {lastPage > 0 && (
        <nav className="trace-membership__pages" aria-label={`${title} pages`}>
          <button type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            Previous
          </button>
          <span role="status">{offset + 1}–{end} of {ids.length}</span>
          <button type="button" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>
            Next
          </button>
        </nav>
      )}
    </section>
  );
}

interface TraceMembershipProps {
  trace: TopologyTraceResponse;
  topology: VisibleTopology;
  onFocusResource: (id: string) => void;
}

export function TraceMembership({ trace, topology, onFocusResource }: TraceMembershipProps) {
  const nodesById = useMemo(() => new Map(topology.nodes.map((node) => [node.id, node])), [topology.nodes]);
  const edgesById = useMemo(() => new Map(topology.edges.map((edge) => [edge.id, edge])), [topology.edges]);
  const scope = `${trace.rootNodeId}:${trace.direction}:${trace.maxHops}`;

  return (
    <div className="trace-membership">
      <TraceMemberList
        key={`${scope}:resources`}
        title="Resources"
        ids={trace.nodeIds}
        renderMember={(id) => (
          <button type="button" className="text-button" onClick={() => onFocusResource(id)}>
            {relationshipEndpointDescription(nodesById.get(id))}
          </button>
        )}
      />
      <TraceMemberList
        key={`${scope}:relationships`}
        title="Relationships"
        ids={trace.edgeIds}
        renderMember={(id) => {
          const edge = edgesById.get(id);
          if (!edge) return id;
          const source = relationshipEndpointDescription(nodesById.get(edge.source));
          const target = relationshipEndpointDescription(nodesById.get(edge.target));
          return (
            <>
              <strong>{source} → {target}</strong>
              <span>
                {edge.data.kind.replaceAll("_", " ")} · {id}
                {edge.data.routingKey !== null && ` · Routing key ${edge.data.routingKey || "(empty)"}`}
              </span>
            </>
          );
        }}
      />
    </div>
  );
}
