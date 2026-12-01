import { useId, useLayoutEffect, useRef, useState } from "react";
import { ApiError, fetchTopologyDirectReferences } from "../api/topology";
import type {
  DirectReferenceRole,
  TopologyDirectReferencesResponse,
  TopologyNode,
  TopologyResponse,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";
import { relationshipEndpointDescription } from "./details";

const ROLE_LABELS: Record<DirectReferenceRole, string> = {
  binding_source: "Binding source",
  binding_target: "Binding target",
  dead_letter_exchange: "Dead-letter exchange",
  alternate_exchange: "Alternate exchange",
  shovel_source: "Shovel source",
  shovel_destination: "Shovel destination",
};

type ReferenceState =
  | { kind: "loading" }
  | { kind: "error"; message: string; retryable: boolean }
  | { kind: "ready"; result: TopologyDirectReferencesResponse };

interface DirectReferencesProps {
  node: TopologyNode;
  snapshot: TopologyResponse;
  nodesById: ReadonlyMap<string, TopologyNode>;
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigate: (id: string) => void;
  requestErrorMessage: (error: unknown, fallback: string) => string;
  isWorkspaceCurrent?: () => boolean;
}

export function DirectReferences({
  node, snapshot, nodesById, resourceVisibility, onNavigate, requestErrorMessage, isWorkspaceCurrent,
}: DirectReferencesProps) {
  const [state, setState] = useState<ReferenceState | null>(null);
  const request = useRef<AbortController | null>(null);
  const contentId = useId();

  useLayoutEffect(() => () => request.current?.abort(), []);

  async function loadReferences() {
    if (isWorkspaceCurrent?.() === false) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setState({ kind: "loading" });
    try {
      const result = await fetchTopologyDirectReferences(snapshot, node.id, controller.signal);
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      if (result.snapshotRevision !== snapshot.snapshotRevision || result.resourceNodeId !== node.id) {
        setState({ kind: "error", message: "The response did not match the selected capture and resource.", retryable: true });
        return;
      }
      setState({ kind: "ready", result });
    } catch (error) {
      if (controller.signal.aborted || isWorkspaceCurrent?.() === false) return;
      const unknown = error instanceof ApiError && error.code === "direct_reference_resource_not_found";
      setState({
        kind: "error",
        message: unknown ? error.message : requestErrorMessage(error, "Direct references could not be loaded."),
        retryable: !unknown,
      });
    }
  }

  return (
    <div className="direct-references">
      <button
        type="button"
        className="secondary-button"
        aria-expanded={state !== null}
        aria-controls={contentId}
        onClick={() => {
          if (state === null) void loadReferences();
          else {
            request.current?.abort();
            setState(null);
          }
        }}
      >
        Direct references
      </button>
      <div id={contentId} hidden={state === null}>
        {state?.kind === "loading" && <p role="status">Loading direct references…</p>}
        {state?.kind === "error" && (
          <>
            <p role="alert" className="result-warning">{state.message}</p>
            {state.retryable && (
              <button type="button" className="secondary-button" onClick={() => void loadReferences()}>
                Retry direct references
              </button>
            )}
          </>
        )}
        {state?.kind === "ready" && (
          <>
            <p role="status" className="muted">
              {!state.result.isPresent && "MISSING · Referenced in the capture. "}
              {state.result.references.length === 0 ? "No captured direct references." : (
                `${state.result.references.length} captured direct ${state.result.references.length === 1 ? "reference" : "references"}.`
              )}
            </p>
            {state.result.references.length > 0 && (
              <>
                <p className="muted">Each role describes the selected resource.</p>
                <ul aria-label="Captured direct references">
                  {state.result.references.map((reference, index) => (
                    // SDK order is immutable. Parallel bindings can have the same safe fields.
                    <li key={index}>
                      <strong>{ROLE_LABELS[reference.role]}</strong>{" "}
                      <ResourceNavigation
                        label={relationshipEndpointDescription(nodesById.get(reference.relatedNodeId))}
                        visibility={resourceVisibility(reference.relatedNodeId)}
                        onNavigate={() => onNavigate(reference.relatedNodeId)}
                      />
                      {reference.routingKey !== null && (
                        <span className="muted">Routing key {reference.routingKey === "" ? "(empty)" : <code>{reference.routingKey}</code>}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
