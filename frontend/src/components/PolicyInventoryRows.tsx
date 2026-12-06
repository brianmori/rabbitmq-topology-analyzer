import type {
  PolicyDeclaration, PolicyExchangeReference, PolicyFindingsPage, PolicyIdentity, PolicyPriorityTie,
  PolicySelection, PolicySettingValue,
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
      <ul aria-label={`Broker-observed selections for ${policy.name}`}>
        {selected.map((row) => <li key={row.nodeId}>
          <PolicySelectionResource row={row} {...navigation} />
        </li>)}
      </ul>}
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
          <tbody>{row.differences.map(({ setting, first, second, resourceTypes }) => <tr key={setting}>
            <th scope="row"><code>{setting}</code></th>
            <td><SettingValue setting={setting} value={first} vhost={row.first.vhost} navigation={navigation} /></td>
            <td><SettingValue setting={setting} value={second} vhost={row.second.vhost} navigation={navigation} /></td>
            <td>{resourceTypes.map((type) => RESOURCE_TYPES[type] ?? type).join(", ")}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    {row.unavailableKeys.length > 0 && <p>Setting evidence unavailable for {row.unavailableKeys.join(", ")}.</p>}
  </details>;
}

export function PolicyFindingRows({ page, ...navigation }: PolicyNavigation & { page: PolicyFindingsPage }) {
  return <ul className="routing-coverage-list" aria-label="Policy findings">
    {page.items.map((row, index) => <li key={`${page.kind}/${page.offset + index}`}>
      {row.kind === "priority_tie" ? <PotentialTie row={row} navigation={navigation} /> : <>
        <strong><PolicyLabel policy={row.policy} /></strong>
        <div>{EXCHANGE_SETTINGS[row.setting]} · <strong>{TARGET_STATUSES[row.status]}</strong></div>
        {row.targetName === null ? <span>Exchange name omitted</span> :
          <ExchangeTarget name={row.targetName} vhost={row.policy.vhost} nodeId={row.targetNodeId} {...navigation} />}
      </>}
    </li>)}
  </ul>;
}
