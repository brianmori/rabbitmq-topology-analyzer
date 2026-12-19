import { useState } from "react";

import { initialPermissionExample, permissionExample } from "../operations/permissionExamples";
import type { PermissionExample, PermissionExplanationResponse } from "../types/permissionOperations";
import { PermissionExampleFields } from "./PermissionExampleFields";
import { PermissionExplanation } from "./PermissionExplanation";

export function PrincipalPermissionExample({ principal, result, pending, error, onExplain }: {
  principal: string;
  result?: PermissionExplanationResponse;
  pending: boolean;
  error?: string;
  onExplain: (example: PermissionExample | undefined) => void;
}) {
  const [draft, setDraft] = useState(initialPermissionExample);
  return <details className="comparison-evidence principal-permission-example">
    <summary>Explain AMQP permissions</summary>
    <form className="capture-form comparison-evidence__fields" autoComplete="off" onSubmit={(event) => {
      event.preventDefault();
      if (!pending) onExplain(permissionExample(principal, draft));
    }}>
      <PermissionExampleFields draft={draft} onChange={(next) => {
        setDraft(next);
        onExplain(undefined);
      }} />
      <div><button type="submit" className="primary-button" aria-disabled={pending}>Explain permissions</button></div>
    </form>
    {pending && <p role="status">Explaining permissions…</p>}
    {error && <p role="alert">{error}</p>}
    <section aria-live="polite" aria-label="Permission explanation">
      {result && <PermissionExplanation explanation={result.explanation} />}
    </section>
  </details>;
}
