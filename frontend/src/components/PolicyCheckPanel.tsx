import { usePolicyCheckDraft } from "../operations/policyCheckDraft";
import type { usePolicyCheckRun } from "../operations/usePolicyCheckRun";
import type { PolicyCheckCondition, TopologyNode } from "../types/topology";
import { PolicyConditionResult, PolicyExchangeScope } from "./PolicyCheckEvidence";
import { PolicyCheckFields } from "./PolicyCheckFields";

export function PolicyCheckPanel({ queue, initialConditions, run, computeRunActive }: {
  queue: TopologyNode;
  initialConditions: ReadonlyArray<PolicyCheckCondition>;
  run: ReturnType<typeof usePolicyCheckRun>;
  computeRunActive: boolean;
}) {
  const policyDraft = usePolicyCheckDraft(initialConditions);
  const { conditions, valid } = policyDraft;
  const result = run.result?.queueNodeId === queue.id ? run.result : null;

  return <section className="routing-evidence" aria-labelledby="policy-check-heading">
    <h3 id="policy-check-heading">Check policy</h3>
    <p>Queue {queue.data.name} · vhost {queue.data.vhost || "(empty)"}</p>
    <form className="routing-evidence" onSubmit={(event) => {
      event.preventDefault();
      if (valid && !computeRunActive) run.start({ queueNodeId: queue.id, conditions });
    }}>
      <PolicyCheckFields {...policyDraft} disabled={run.active} />
      <div className="routing-actions">
        <button type="submit" className="secondary-button" disabled={!valid || computeRunActive}>Run policy check</button>
        {run.canCancel && <button type="button" className="secondary-button" onClick={run.cancel}>Cancel policy check</button>}
        {run.canRetry && <button type="button" className="secondary-button" onClick={run.retry}>Retry policy check</button>}
      </div>
    </form>
    <p className="report-status" role="status">{run.checkedQueueId === queue.id && run.statusText}</p>
    {result && <section className="routing-evidence" aria-labelledby="policy-check-result-heading">
      <h4 id="policy-check-result-heading">Overall verdict · <strong>{result.verdict}</strong></h4>
      <ul aria-label="Condition results" className="routing-coverage-list">
        {result.conditions.map((row, index) => <li key={index}>
          <PolicyConditionResult condition={row.condition} outcome={row} targetInGraph={row.targetInGraph} />
          {row.condition.kind === "dead_letter_exchange_is" && row.setting && <PolicyExchangeScope />}
        </li>)}
      </ul>
    </section>}
  </section>;
}
