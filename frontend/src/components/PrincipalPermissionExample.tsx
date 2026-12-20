import { useState, type ReactNode } from "react";

import { initialPermissionExample, permissionExample } from "../operations/permissionExamples";
import type { PermissionExample, PermissionExplanationResponse, PublishExample } from "../types/permissionOperations";
import { PermissionExampleFields } from "./PermissionExampleFields";
import { PermissionExplanation } from "./PermissionExplanation";

export function PrincipalPermissionExample({ principal, result, pending, error, publicationPending, publication, onExplain, onPublication }: {
  principal: string;
  result?: PermissionExplanationResponse;
  pending: boolean;
  error?: string;
  publicationPending: boolean;
  publication?: ReactNode;
  onExplain: (example: PermissionExample | undefined) => void;
  onPublication: (example: PublishExample) => void;
}) {
  const [draft, setDraft] = useState(initialPermissionExample);
  return <details className="comparison-evidence principal-permission-example">
    <summary>Explain AMQP permissions</summary>
    <form className="capture-form comparison-evidence__fields" autoComplete="off" onSubmit={(event) => {
      event.preventDefault();
      if (!pending && !publicationPending) onExplain(permissionExample(principal, draft));
    }}>
      <PermissionExampleFields draft={draft} onChange={(next) => {
        setDraft(next);
        onExplain(undefined);
      }} />
      <div className="comparison-actions">
        <button type="submit" className="primary-button" aria-disabled={pending || publicationPending}>Explain permissions</button>
        {draft.operation === "basic.publish" && <button type="button" className="secondary-button"
          aria-disabled={pending || publicationPending} onClick={() => {
            if (pending || publicationPending) return;
            const example = permissionExample(principal, draft);
            if (example.operation === "basic.publish") onPublication(example);
          }}>Check publication reachability</button>}
      </div>
    </form>
    {pending && <p role="status">Explaining permissions…</p>}
    {error && <p role="alert">{error}</p>}
    <section aria-live="polite" aria-label="Permission explanation">
      {result && <PermissionExplanation explanation={result.explanation} />}
    </section>
    {publication}
  </details>;
}
