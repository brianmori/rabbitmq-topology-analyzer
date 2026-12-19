import type { PermissionExplanation, PublishExample } from "./permissionOperations";
import type { RoutingUncertainty, TopologyNodeKind } from "./topology";

export type PublicationQueueStatus = "reachable" | "unreachable" | "undetermined";
export type StructuralDestination = "established" | "conditional";
export type PublicationPageKind = "queues" | "issues";

export interface PublicationRequest {
  example: PublishExample;
  kind: PublicationPageKind;
  offset: number;
}

export interface PublicationResource {
  name: string | null;
  vhost: string | null;
  kind: TopologyNodeKind;
}

export interface PublicationSummary {
  origin: PublicationResource;
  permission: PermissionExplanation;
  openBranch: boolean;
  establishedCount: number;
  conditionalCount: number;
  reachableCount: number;
}

export interface PublicationQueueRow {
  type: "publication_queue";
  queue: PublicationResource;
  status: PublicationQueueStatus;
  structural: StructuralDestination | null;
  nodeId: string | null;
}

export interface PublicationIssueRow {
  type: "publication_issue";
  resource: PublicationResource;
  reason: RoutingUncertainty;
}

export interface PublicationChangeRow {
  type: "publication_change";
  queue: PublicationResource;
  before: PublicationQueueStatus;
  after: PublicationQueueStatus;
  beforeStructural: StructuralDestination | null;
  afterStructural: StructuralDestination | null;
  change: "gained" | "lost" | "undetermined" | null;
}

export interface PublicationComparison {
  before: PublicationSummary;
  after: PublicationSummary;
  gainedCount: number;
  lostCount: number;
  undeterminedCount: number;
}

export interface PublicationResponse {
  snapshotRevision: string;
  publication: PublicationSummary;
  page: {
    kind: PublicationPageKind;
    offset: number;
    limit: number;
    total: number;
    items: ReadonlyArray<PublicationQueueRow | PublicationIssueRow>;
  };
}
