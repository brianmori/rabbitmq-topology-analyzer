import type { PermissionExampleDraft } from "../operations/permissionExamples";
import type { PermissionCommand } from "../types/permissionOperations";
import { RoutingKeyField } from "./RoutingKeyField";

export function PermissionExampleFields({ draft, onChange }: {
  draft: PermissionExampleDraft;
  onChange: (value: PermissionExampleDraft) => void;
}) {
  return <>
    <p className="field-hint">This offline AMQP 0-9-1 example assumes an authenticated RabbitMQ principal,
      <code> rabbit_auth_backend_internal</code> as the sole authorization backend, and complete supplied permission
      sections within scope.{draft.operation === "basic.publish" && " A publish example uses one effective routing key."}</p>
    <div className="comparison-columns">
      <label>AMQP command<select value={draft.operation}
        onChange={(event) => onChange({ ...draft, operation: event.target.value as PermissionCommand })}>
        <option value="basic.publish">basic.publish</option>
        <option value="basic.consume">basic.consume</option>
        <option value="queue.bind">queue.bind</option>
      </select></label>
      <label>Virtual host for permission example<input value={draft.vhost} maxLength={4096}
        onChange={(event) => onChange({ ...draft, vhost: event.target.value })} /></label>
    </div>
    <div className="comparison-columns">
      {draft.operation !== "basic.publish" && <label>Queue name for permission example<input value={draft.queue}
        maxLength={4096} onChange={(event) => onChange({ ...draft, queue: event.target.value })} /></label>}
      {draft.operation !== "basic.consume" && <label>Exchange name for permission example<input value={draft.exchange}
        maxLength={4096} onChange={(event) => onChange({ ...draft, exchange: event.target.value })} />
        <span>Leave blank for the default exchange.</span></label>}
    </div>
    {draft.operation !== "basic.consume" && <div className="comparison-key-fields">
      <RoutingKeyField value={draft.key} label={draft.operation === "queue.bind" ? "Binding key" : "Effective key"}
        maxLength={4096} onChange={(key) => onChange({ ...draft, key })} />
    </div>}
  </>;
}
