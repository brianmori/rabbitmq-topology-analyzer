import type { ReactNode } from "react";
import type { VhostCapacityField, VhostCapacityRow, VhostCapacitySide } from "../types/comparisons";
import { ConfiguredVhostCapValue } from "./PermissionsReportParts";

const fieldLabels: Record<VhostCapacityField, string> = {
  max_queues: "Maximum queues",
  max_connections: "Maximum connections",
  captured_queue_count: "Captured queue count",
};

function signedDifference(value: string | null) {
  if (value === null) return "Unavailable";
  if (value.startsWith("-")) return `−${value.slice(1)}`;
  return value === "0" ? value : `+${value}`;
}

const metrics: ReadonlyArray<{ label: string; value: (side: VhostCapacitySide) => ReactNode }> = [
  { label: fieldLabels.max_queues, value: (side) => <ConfiguredVhostCapValue cap={side.maxQueues} /> },
  { label: fieldLabels.max_connections, value: (side) => <ConfiguredVhostCapValue cap={side.maxConnections} /> },
  { label: fieldLabels.captured_queue_count, value: (side) => side.capturedQueueCount ?? "Not captured" },
  { label: "Queue cap minus captured count", value: (side) => signedDifference(side.queueLimitMinusCapturedCount) },
];

export function VhostCapacityComparison({ row }: { row: VhostCapacityRow }) {
  const name = row.vhost === null ? "Virtual host name omitted"
    : row.vhost === "" ? "Empty virtual host name" : `Virtual host ${row.vhost}`;
  const declaration = row.declarationChange === null ? null
    : row.declarationChange === "added" ? "Declaration added" : "Declaration removed";

  return <details className="comparison-vhost-capacity">
    <summary className="comparison-capture-text">
      <strong>{name}</strong>{declaration && <> · {declaration}</>}
    </summary>
    {row.changedFields.length > 0 && <p>Confirmed changes · {row.changedFields.map((field) => fieldLabels[field]).join(", ")}</p>}
    {row.indeterminateFields.length > 0 && <p>Comparison unavailable · {row.indeterminateFields.map((field) => fieldLabels[field]).join(", ")}</p>}
    <table className="comparison-evidence-table" aria-label={`${name} capacity`}>
      <thead><tr>
        <th scope="col">Evidence</th>
        <th scope="col">Before{row.before === null && <span> · No virtual host evidence</span>}</th>
        <th scope="col">After{row.after === null && <span> · No virtual host evidence</span>}</th>
      </tr></thead>
      <tbody>{metrics.map(({ label, value }) => <tr key={label}>
        <th scope="row">{label}</th>
        <td>{row.before === null ? "—" : value(row.before)}</td>
        <td>{row.after === null ? "—" : value(row.after)}</td>
      </tr>)}</tbody>
    </table>
  </details>;
}
