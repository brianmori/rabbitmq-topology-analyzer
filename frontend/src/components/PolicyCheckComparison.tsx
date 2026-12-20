import { gapLabels } from "../operations/comparisons";
import type { CaptureComparison, ComparisonPolicyCheck, ComparisonPolicyOutcome } from "../types/comparisons";
import { PolicyConditionResult, PolicyExchangeScope } from "./PolicyCheckEvidence";

function PolicySide({ label, outcome, conditions }: {
  label: "Before" | "After";
  outcome: ComparisonPolicyOutcome;
  conditions: ComparisonPolicyCheck["conditions"];
}) {
  return <section className="comparison-outcome" aria-label={`${label} policy check`}>
    <h5>{label} overall verdict · <span className={`comparison-verdict comparison-verdict--${outcome.verdict}`}>{outcome.verdict}</span></h5>
    {outcome.gaps.map((gap) => <p key={gap}>{gapLabels[gap]}</p>)}
    {outcome.conditions.length > 0 && <ol className="comparison-changes" aria-label={`${label} condition results`}>
      {outcome.conditions.map((result, index) => {
        const condition = conditions[index];
        return condition && <li key={index}><PolicyConditionResult condition={condition} outcome={result} /></li>;
      })}
    </ol>}
  </section>;
}

export function PolicyCheckComparison({ check, result }: {
  check: ComparisonPolicyCheck;
  result: NonNullable<CaptureComparison["policyCheck"]>;
}) {
  return <section aria-labelledby="comparison-policy-title" className="comparison-policy">
    <h4 id="comparison-policy-title">Policy check</h4>
    <p className="comparison-capture-text">Queue “{check.queueName}” · virtual host “{check.vhost}”</p>
    {check.conditions.some(({ kind }) => kind === "dead_letter_exchange_is") && <PolicyExchangeScope />}
    <div className="comparison-columns">
      <PolicySide label="Before" outcome={result.before} conditions={check.conditions} />
      <PolicySide label="After" outcome={result.after} conditions={check.conditions} />
    </div>
  </section>;
}
