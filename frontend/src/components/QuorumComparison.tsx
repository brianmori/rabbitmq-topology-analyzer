import type {
  QuorumDomainRow, QuorumEvidenceField, QuorumFieldChanges, QuorumPlacementRow, QuorumPlacementSide,
  QuorumScenarioRow, QuorumScenarioSide,
} from "../types/comparisons";

const fieldLabels: Record<QuorumEvidenceField, string> = {
  members: "Configured members",
  online_members: "Reported online members",
  leader: "Leader",
  required_majority: "Majority threshold",
  observed_failure_margin: "Reported online margin",
  affected: "Queue affected",
  leader_failed: "Leader failed",
  failed_members: "Failed members",
  unmapped_members: "Unmapped members",
  member_majority_after_failure: "Replica majority after loss",
  observed_online_majority_after_failure: "Reported online majority after loss",
  observed_failure_margin_after_failure: "Reported online margin after loss",
};

const changeLabels: Record<keyof QuorumFieldChanges, string> = {
  changed: "Confirmed change",
  gained: "Evidence gained",
  lost: "Evidence lost",
  unavailable: "Evidence unavailable on both sides",
};

function changes(fields: QuorumFieldChanges) {
  return (Object.keys(changeLabels) as Array<keyof QuorumFieldChanges>).map((kind) =>
    fields[kind].length > 0 && <span key={kind}>{changeLabels[kind]}: {fields[kind].map((field) => fieldLabels[field]).join(", ")}</span>,
  );
}

function members(names: ReadonlyArray<string | null> | null) {
  if (names === null) return "Unknown";
  return names.map((name) => name ?? "Name withheld").join(", ") || "None";
}

function margin(value: number | null) {
  if (value === null) return "Unknown";
  return value > 0 ? `+${value}` : String(value);
}

function outcome(value: boolean | null, yes: string, no: string) {
  if (value === null) return "Unknown";
  return value ? yes : no;
}

function Placement({ side }: { side: QuorumPlacementSide | null }) {
  if (!side) return <p>No quorum placement on this side.</p>;
  return <dl>
    <dt>Configured members</dt><dd>{members(side.members)}</dd>
    <dt>Reported online members</dt><dd>{members(side.onlineMembers)}</dd>
    <dt>Leader</dt><dd>{side.leader ?? (side.leaderOmitted ? "Name withheld" : "Unknown")}</dd>
    <dt>Majority threshold</dt><dd>{side.requiredMajority ?? "Unknown"}</dd>
    <dt>Reported online margin</dt><dd>{margin(side.observedFailureMargin)}</dd>
  </dl>;
}

function Scenario({ side }: { side: QuorumScenarioSide | null }) {
  if (!side) return <p>No failure evidence on this side.</p>;
  return <dl>
    <dt>Queue affected</dt><dd>{outcome(side.affected, "Yes", "No")}</dd>
    <dt>Leader failed</dt><dd>{outcome(side.leaderFailed, "Yes", "No")}</dd>
    <dt>Failed members</dt><dd>{members(side.failedMembers)}</dd>
    <dt>Unmapped members</dt><dd>{members(side.unmappedMembers)}</dd>
    <dt>Replica majority after loss</dt><dd>{outcome(side.memberMajorityAfterFailure, "Retained", "Below majority")}</dd>
    <dt>Reported online majority after loss</dt><dd>{outcome(side.observedOnlineMajorityAfterFailure, "Retained", "Below majority")}</dd>
    <dt>Reported online margin after loss</dt><dd>{margin(side.observedFailureMarginAfterFailure)}</dd>
  </dl>;
}

function assignment(domain: string | null, omitted: boolean) {
  return domain ?? (omitted ? "Name withheld" : "Unmapped");
}

const declarationLabels = {
  added: "Queue declaration added",
  removed: "Queue declaration removed",
  type_changed: "Queue type changed",
};

export function QuorumComparison({ row }: { row: QuorumPlacementRow | QuorumDomainRow | QuorumScenarioRow }) {
  if (row.type === "quorum_domain") return <>
    <strong>Broker {row.broker ?? "name withheld"}</strong>
    <dl className="comparison-columns comparison-setting-values">
      <div><dt>Before</dt><dd>{assignment(row.before, row.beforeOmitted)}</dd></div>
      <div><dt>After</dt><dd>{assignment(row.after, row.afterOmitted)}</dd></div>
    </dl>
  </>;

  const queue = <strong>Queue {row.queue.name ?? "name withheld"} in vhost {row.queue.vhost ?? "name withheld"}</strong>;
  if (row.type === "quorum_placement") return <>
    {queue}
    {row.declaration && <span>{declarationLabels[row.declaration.kind]}
      {row.declaration.kind === "type_changed" && ` (${row.declaration.beforeType ?? "Withheld"} → ${row.declaration.afterType ?? "Withheld"})`}
    </span>}
    {changes(row.fields)}
    <span>Members joined: {members(row.membersJoined)}</span>
    <span>Members left: {members(row.membersLeft)}</span>
    <div className="comparison-columns comparison-setting-values">
      <div role="group" aria-label="Before placement"><strong>Before</strong><Placement side={row.before} /></div>
      <div role="group" aria-label="After placement"><strong>After</strong><Placement side={row.after} /></div>
    </div>
  </>;

  return <>
    {queue}
    {row.memberMajorityLost && <span>Known loss of replica majority</span>}
    {row.observedOnlineMajorityLost && <span>Known loss of reported online majority</span>}
    {changes(row.fields)}
    <div className="comparison-columns comparison-setting-values">
      <div role="group" aria-label="Before failure evidence"><strong>Before</strong><Scenario side={row.before} /></div>
      <div role="group" aria-label="After failure evidence"><strong>After</strong><Scenario side={row.after} /></div>
    </div>
  </>;
}
