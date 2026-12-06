import { useState, type ReactNode } from "react";
import type {
  CatchAllPolicy, PolicyDeclaration, PolicyExchangeReference, PolicyFinding, PolicyFindingsPage,
  PolicyIdentity, PolicyPriorityTie, PolicySelection, PolicySettingValue, PolicyShadowing,
} from "../types/topology";
import { ResourceNavigation, type ResourceVisibility } from "./ResourceNavigation";

interface PolicyNavigation {
  resourceVisibility: (id: string) => ResourceVisibility;
  onNavigateResource: (id: string) => void;
}

const EXCHANGE_SETTINGS = {
  "alternate-exchange": "Alternate exchange",
  "dead-letter-exchange": "Dead-letter exchange",
};

const TARGET_STATUSES: Record<PolicyExchangeReference["status"], string> = {
  present: "Present",
  missing: "Missing",
  undetermined: "Undetermined",
};

const RESOURCE_TYPES: Readonly<Record<string, string>> = {
  classic: "Classic queues",
  quorum: "Quorum queues",
  stream: "Streams",
  exchange: "Exchanges",
};

function resourceTypes(types: ReadonlyArray<string>) {
  return types.map((type) => RESOURCE_TYPES[type] ?? type).join(", ");
}

export function PolicyLabel({ policy: { kind, name, vhost } }: { policy: PolicyIdentity }) {
  return `${kind === "regular" ? "Regular" : "Operator"} policy ${name} · vhost ${vhost || "(empty)"}`;
}

export function PolicyDeclarationDetails({ policy }: { policy: PolicyDeclaration }) {
  return <dl className="details-list policy-declaration">
    <div><dt>Pattern</dt><dd><code>{policy.pattern || "(empty)"}</code></dd></div>
    <div><dt>Applies to</dt><dd>{policy.applyTo}</dd></div>
    <div><dt>Priority</dt><dd>{policy.priority}</dd></div>
  </dl>;
}

function exchangeLabel(name: string, vhost: string): string {
  return `Exchange ${name || "(default exchange)"} · vhost ${vhost || "(empty)"}`;
}

export function PolicySelectionResource({ row, resourceVisibility, onNavigateResource }: PolicyNavigation & {
  row: PolicySelection;
}) {
  const label = row.resourceKind === "exchange" ? exchangeLabel(row.name, row.vhost)
    : `Queue ${row.name || "(empty)"} · vhost ${row.vhost || "(empty)"}`;
  return <ResourceNavigation label={label} visibility={resourceVisibility(row.nodeId)}
    onNavigate={() => onNavigateResource(row.nodeId)} />;
}

function ExchangeTarget({ name, vhost, nodeId, resourceVisibility, onNavigateResource }: PolicyNavigation & {
  name: string;
  vhost: string;
  nodeId: string | null;
}) {
  const label = exchangeLabel(name, vhost);
  return nodeId === null ? <span>{label}</span> :
    <ResourceNavigation label={label} visibility={resourceVisibility(nodeId)} onNavigate={() => onNavigateResource(nodeId)} />;
}

function SettingValue({ setting, value, vhost, navigation }: {
  setting: string;
  value: PolicySettingValue;
  vhost: string;
  navigation: PolicyNavigation;
}) {
  if (value.valueOmitted) return "Value omitted";
  if (value.value === null) return "Not declared";
  if (setting === "dead-letter-exchange" || setting === "alternate-exchange") {
    return <ExchangeTarget name={value.value} vhost={vhost} nodeId={value.targetNodeId} {...navigation} />;
  }
  return <code>{value.value || "(empty string)"}</code>;
}

function PolicyResourceList({ resources, label, navigation }: {
  resources: ReadonlyArray<PolicySelection>;
  label: string;
  navigation: PolicyNavigation;
}) {
  if (!resources.length) return null;
  return <ul aria-label={label}>
    {resources.map((row) => <li key={row.nodeId}>
      <PolicySelectionResource row={row} {...navigation} />
    </li>)}
  </ul>;
}

function TieDeclaration({ policy, selected, navigation }: {
  policy: PolicyDeclaration;
  selected: ReadonlyArray<PolicySelection>;
  navigation: PolicyNavigation;
}) {
  return <div>
    <strong><PolicyLabel policy={policy} /></strong>
    <PolicyDeclarationDetails policy={policy} />
    <h4>Broker-observed selections</h4>
    {selected.length === 0 ? <p>No selections recorded in the shared scope.</p> :
      <PolicyResourceList resources={selected} label={`Broker-observed selections for ${policy.name}`} navigation={navigation} />}
  </div>;
}

function PotentialTie({ row, navigation }: { row: PolicyPriorityTie; navigation: PolicyNavigation }) {
  return <details>
    <summary><strong>Potential tie</strong> · {row.first.name} and {row.second.name} · vhost {row.first.vhost || "(empty)"}</summary>
    <div className="policy-inventory">
      <TieDeclaration policy={row.first} selected={row.firstSelectedResources} navigation={navigation} />
      <TieDeclaration policy={row.second} selected={row.secondSelectedResources} navigation={navigation} />
    </div>
    {row.differences.length === 0 ? <p>No differences established for supported settings.</p> :
      <div className="policy-difference-table">
        <table>
          <caption>Supported setting differences</caption>
          <thead><tr>
            <th scope="col">Setting</th>
            <th scope="col">{row.first.name}</th>
            <th scope="col">{row.second.name}</th>
            <th scope="col">Eligible resource types</th>
          </tr></thead>
          <tbody>{row.differences.map(({ setting, first, second, resourceTypes: types }) => <tr key={setting}>
            <th scope="row"><code>{setting}</code></th>
            <td><SettingValue setting={setting} value={first} vhost={row.first.vhost} navigation={navigation} /></td>
            <td><SettingValue setting={setting} value={second} vhost={row.second.vhost} navigation={navigation} /></td>
            <td>{resourceTypes(types)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    {row.unavailableKeys.length > 0 && <p>Setting evidence unavailable for {row.unavailableKeys.join(", ")}.</p>}
  </details>;
}

function PolicyFindingDetails({ summary, children }: { summary: ReactNode; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{summary}</summary>
    {open && children()}
  </details>;
}

function ShadowingFinding({ row }: { row: PolicyShadowing }) {
  return <PolicyFindingDetails summary={
    <><strong>{row.fullyShadowed ? "Fully shadowed" : "Partially shadowed"}</strong> · <PolicyLabel policy={row.declaration} /></>
  }>{() => <>
    <p>Declaration evidence</p>
    <PolicyDeclarationDetails policy={row.declaration} />
    <dl className="details-list policy-declaration">
      <div><dt>Covered resource types</dt><dd>{resourceTypes(row.coveredResourceTypes)}</dd></div>
      <div><dt>Remaining resource types</dt><dd>{resourceTypes(row.remainingResourceTypes) || "None"}</dd></div>
    </dl>
    <h4>Higher-priority policies</h4>
    <ul aria-label="Higher-priority policies">
      {row.higherPriorityPolicies.map((policy, index) => <li key={index}>
        <strong><PolicyLabel policy={policy} /></strong>
        <PolicyDeclarationDetails policy={policy} />
      </li>)}
    </ul>
  </>}</PolicyFindingDetails>;
}

function CatchAllFinding({ row, navigation }: { row: CatchAllPolicy; navigation: PolicyNavigation }) {
  const observed = row.selectedResources.length;
  const missing = row.missingSelections.length;
  return <PolicyFindingDetails summary={<strong><PolicyLabel policy={row.declaration} /></strong>}>{() => <>
    <PolicyDeclarationDetails policy={row.declaration} />
    <h4>{observed} observed {observed === 1 ? "selection" : "selections"}</h4>
    <PolicyResourceList resources={row.selectedResources} label="Broker-observed selections" navigation={navigation} />
    <h4>Selection evidence unavailable for {missing} {missing === 1 ? "resource" : "resources"}</h4>
    <PolicyResourceList resources={row.missingSelections} label="Resources with unavailable selection evidence" navigation={navigation} />
  </>}</PolicyFindingDetails>;
}

function PolicyFindingRow({ row, navigation }: { row: PolicyFinding; navigation: PolicyNavigation }) {
  switch (row.kind) {
    case "priority_tie":
      return <PotentialTie row={row} navigation={navigation} />;
    case "shadowing":
      return <ShadowingFinding row={row} />;
    case "catch_all":
      return <CatchAllFinding row={row} navigation={navigation} />;
    case "exchange_reference":
      return <>
        <strong><PolicyLabel policy={row.policy} /></strong>
        <div>{EXCHANGE_SETTINGS[row.setting]} · <strong>{TARGET_STATUSES[row.status]}</strong></div>
        {row.targetName === null ? <span>Exchange name omitted</span> :
          <ExchangeTarget name={row.targetName} vhost={row.policy.vhost} nodeId={row.targetNodeId} {...navigation} />}
      </>;
  }
}

export function PolicyFindingRows({ page, ...navigation }: PolicyNavigation & { page: PolicyFindingsPage }) {
  return <ul className="routing-coverage-list" aria-label="Policy findings">
    {page.items.map((row, index) => <li key={`${page.kind}/${page.offset + index}`}>
      <PolicyFindingRow row={row} navigation={navigation} />
    </li>)}
  </ul>;
}
