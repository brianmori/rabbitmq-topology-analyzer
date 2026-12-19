export type PermissionCommand = "basic.publish" | "basic.consume" | "queue.bind";

interface ExampleScope {
  principal: string;
  vhost: string;
}

export interface PublishExample extends ExampleScope {
  operation: "basic.publish";
  exchange: string;
  routingKey: string | null;
}

export type PermissionExample = PublishExample | (ExampleScope & (
  | { operation: "basic.consume"; queue: string }
  | { operation: "queue.bind"; queue: string; exchange: string; routingKey: string | null }
));

export type PermissionExampleGap = "unsupported_protocol" | "unsupported_backend"
  | "broker_version_not_captured" | "conflicting_broker_versions" | "unsupported_broker_version"
  | "outside_vhost_scope" | "vhost_not_captured" | "resource_not_captured" | "exchange_internal_not_captured"
  | "conflicting_exchange_types" | "conflicting_exchange_internal_flags" | "unsupported_exchange_type"
  | "unsupported_resource_name" | "unsupported_queue_context" | "internal_exchange" | "default_exchange_bind"
  | "key_not_supplied" | "unsupported_key" | "permissions_not_captured" | "topic_permissions_not_captured"
  | "conflicting_grants" | "unsupported_pattern" | "opaque_pattern";

export interface PermissionResourceIdentity {
  vhost: string | null;
  name: string | null;
  kind: "exchange" | "queue";
}

export interface PermissionResourceEvidence {
  resource: PermissionResourceIdentity;
  captured: boolean;
  exchangeType: string | null;
  internal: boolean | null;
  gaps: ReadonlyArray<PermissionExampleGap>;
}

export interface PermissionCheckEvidence {
  resource: PermissionResourceIdentity;
  grantKind: "ordinary" | "topic";
  field: "read" | "write";
  subject: string | null;
  subjectOmitted: boolean;
  pattern: string | null;
  patternOmitted: boolean;
  status: "match" | "no_match" | "no_ordinary_grant" | "no_additional_topic_grant" | "undetermined";
  gaps: ReadonlyArray<PermissionExampleGap>;
}

export interface PermissionExplanation {
  operation: PermissionCommand;
  status: "pass" | "fail" | "undetermined";
  applicability: "applicable" | "inapplicable" | "undetermined";
  resources: ReadonlyArray<PermissionResourceEvidence>;
  checks: ReadonlyArray<PermissionCheckEvidence>;
  gaps: ReadonlyArray<PermissionExampleGap>;
}

export interface PermissionExplanationResponse {
  snapshotRevision: string;
  explanation: PermissionExplanation;
}

export interface PermissionOperationComparison {
  changed: boolean | null;
  before: PermissionExplanation;
  after: PermissionExplanation;
}
