import type {
  PermissionCheckEvidence, PermissionExampleGap, PermissionExplanation as Explanation,
  PermissionOperationComparison, PermissionResourceEvidence, PermissionResourceIdentity,
} from "../types/permissionOperations";

const gapLabels: Record<PermissionExampleGap, string> = {
  unsupported_protocol: "The protocol is outside the model.",
  unsupported_backend: "The authorization backend is outside the model.",
  broker_version_not_captured: "Broker version was not captured.",
  conflicting_broker_versions: "Captured broker versions conflict.",
  unsupported_broker_version: "The captured broker version is outside the model.",
  outside_vhost_scope: "The virtual host is outside the captured scope.",
  vhost_not_captured: "The virtual host was not captured.",
  resource_not_captured: "The resource was not captured.",
  exchange_internal_not_captured: "The exchange's internal flag was not captured.",
  conflicting_exchange_types: "Captured exchange types conflict.",
  conflicting_exchange_internal_flags: "Captured exchange internal flags conflict.",
  unsupported_exchange_type: "The exchange type is outside the model.",
  unsupported_resource_name: "The resource name is outside the model.",
  unsupported_queue_context: "The queue context is outside the model.",
  internal_exchange: "Direct publishing to an internal exchange is inapplicable.",
  default_exchange_bind: "Explicit bindings to the default exchange are inapplicable.",
  key_not_supplied: "A concrete key was not supplied.",
  unsupported_key: "The key is outside the model.",
  permissions_not_captured: "Ordinary permissions were not captured.",
  topic_permissions_not_captured: "Topic permissions were not captured.",
  conflicting_grants: "Captured grant declarations conflict.",
  unsupported_pattern: "The captured pattern is outside the model.",
  opaque_pattern: "Pattern text was withheld by the SDK.",
};

const checkLabels: Record<PermissionCheckEvidence["status"], string> = {
  match: "Match",
  no_match: "No match",
  no_ordinary_grant: "No ordinary grant",
  no_additional_topic_grant: "No additional topic grant",
  undetermined: "Undetermined",
};
const permissionLabels = { pass: "Pass", fail: "Fail", undetermined: "Undetermined" };
const applicabilityLabels = { applicable: "Applicable", inapplicable: "Inapplicable", undetermined: "Undetermined" };

function Gaps({ codes }: { codes: ReadonlyArray<PermissionExampleGap> }) {
  if (codes.length === 0) return null;
  return <ul>{codes.map((code) => <li key={code}>{gapLabels[code]}</li>)}</ul>;
}

function Resource({ resource }: { resource: PermissionResourceIdentity }) {
  const label = resource.name === "" && resource.kind === "exchange"
    ? "Default exchange" : `${resource.kind === "exchange" ? "Exchange" : "Queue"} ${resource.name ?? "(name withheld)"}`;
  return <span className="comparison-capture-text">{label} in vhost {resource.vhost ?? "(name withheld)"}</span>;
}

function Resources({ rows }: { rows: ReadonlyArray<PermissionResourceEvidence> }) {
  if (!rows.length) return null;
  return <ul aria-label="Resource evidence">
    {rows.map(({ resource, captured, exchangeType, internal, gaps }, index) => <li key={index}>
      <Resource resource={resource} />
      {" · "}{captured ? "Captured" : "Capture evidence unavailable"}
      {exchangeType !== null && <> · <code>{exchangeType}</code></>}
      {internal !== null && <> · {internal ? "Internal" : "Non-internal"}</>}
      <Gaps codes={gaps} />
    </li>)}
  </ul>;
}

function Check({ check }: { check: PermissionCheckEvidence }) {
  const subject = check.subject === null ? (check.subjectOmitted ? "Withheld" : "Unspecified") : check.subject;
  const pattern = check.pattern === null ? (check.patternOmitted ? "Withheld" : "No single pattern available") : check.pattern;
  return <li>
    <strong>{check.grantKind === "ordinary" ? "Ordinary" : "Topic"} {check.field} · {checkLabels[check.status]}</strong>
    <div><Resource resource={check.resource} /></div>
    <dl className="principal-patterns">
      <div><dt>Subject</dt><dd><code>{subject === "" ? "(empty string)" : subject}</code></dd></div>
      <div><dt>Pattern</dt><dd><code>{pattern === "" ? "(empty string)" : pattern}</code></dd></div>
    </dl>
    <Gaps codes={check.gaps} />
  </li>;
}

export function PermissionExplanation({ explanation }: { explanation: Explanation }) {
  return <>
    <dl className="comparison-columns comparison-setting-values">
      <div><dt>Permission status</dt><dd>{permissionLabels[explanation.status]}</dd></div>
      <div><dt>Command applicability</dt><dd>{applicabilityLabels[explanation.applicability]}</dd></div>
    </dl>
    <Gaps codes={explanation.gaps} />
    <Resources rows={explanation.resources} />
    {explanation.checks.length ? <ol aria-label="Permission checks">
      {explanation.checks.map((check, index) => <Check key={index} check={check} />)}
    </ol> : <p>No checks were available for this example.</p>}
  </>;
}

export function ComparePermissionExplanation({ comparison }: { comparison: PermissionOperationComparison }) {
  return <section className="comparison-policy" aria-labelledby="comparison-permission-title">
    <h4 id="comparison-permission-title">AMQP permission example</h4>
    <p><code>{comparison.before.operation}</code>{" · "}
      {comparison.changed === null ? "Permission change undetermined"
        : comparison.changed ? "Permission outcome changed" : "Permission outcome unchanged"}</p>
    <div className="comparison-columns">
      <section aria-label="Before permission explanation"><h5>Before</h5><PermissionExplanation explanation={comparison.before} /></section>
      <section aria-label="After permission explanation"><h5>After</h5><PermissionExplanation explanation={comparison.after} /></section>
    </div>
  </section>;
}
