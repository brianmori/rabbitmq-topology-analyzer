import type { QueueLimitSetting, QueueLimitSource, QueueLimitUncertainty } from "../types/topology";

const SOURCE_LABELS: Record<QueueLimitSource, string> = {
  queue_argument: "Queue argument",
  observed_queue_argument: "Observed queue argument",
  regular_policy: "Regular policy",
  operator_policy: "Operator policy",
  effective_policy: "Effective policy",
  broker_default: "Broker default",
  derived: "Derived by SDK",
};

const UNCERTAINTY_LABELS: Record<QueueLimitUncertainty, string> = {
  configuration_not_captured: "Configuration missing from the capture",
  broker_version_not_captured: "Broker version missing from the capture",
  unsupported_broker_version: "Broker version unsupported by the SDK for this setting",
  policy_selection_not_captured: "Selected policy missing from the capture",
  operator_policy_selection_not_captured: "Selected operator policy missing from the capture",
  broker_default_not_captured: "Broker default missing from the capture",
  stream_creation_configuration_not_captured: "The configuration RabbitMQ used when it created this stream is missing from the capture.",
  captured_null: "Capture contains an explicit null",
  invalid_value: "Capture contains an invalid value",
  conflicting_evidence: "Captured inputs conflict",
  arguments_not_captured: "Queue arguments missing from the capture",
  observations_not_captured: "Queue observations missing from the capture",
  policy_definitions_not_captured: "Policy definitions missing from the capture",
  operator_policy_definitions_not_captured: "Operator policy definitions missing from the capture",
  unsupported_queue_type: "Queue type unsupported by the SDK for this setting",
};

export function QueueSettingEvidence({ label, setting, showUncertaintyCodes = false, unit = "" }: {
  label: string; setting: QueueLimitSetting; showUncertaintyCodes?: boolean; unit?: string;
}) {
  return <>
    {setting.evidence.length > 0 && <ul aria-label={`${label} evidence`} className="queue-limit-evidence">
      {setting.evidence.map(({ source, policyName, value, valueOmitted }, index) => (
        <li key={index}>
          {SOURCE_LABELS[source]}{policyName !== null && ` (${policyName})`}
          {" · "}{valueOmitted ? "Value omitted" : value === "" ? "Empty string" : value === null ? "Captured null" : `${value}${unit}`}
        </li>
      ))}
    </ul>}
    {setting.uncertainties.map((reason) => <p key={reason} className="muted">
      {UNCERTAINTY_LABELS[reason]}{showUncertaintyCodes && <> (<code>{reason}</code>)</>}
    </p>)}
  </>;
}
