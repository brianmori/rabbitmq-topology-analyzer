import { useEffect, useRef, useState, type FormEvent } from "react";

import { ApiError, compareCaptures, type CaptureFiles } from "../api/topology";
import { usePolicyCheckDraft } from "../operations/policyCheckDraft";
import { initialPermissionExample, permissionExample } from "../operations/permissionExamples";
import { ROUTING_EXPECTATIONS } from "../operations/routing";
import type { CaptureComparison, ComparisonExpectation, ComparisonPolicyCheck, ComparisonQuorumRequest } from "../types/comparisons";
import type { RoutingExpectation } from "../types/topology";
import { ComparisonQuorumFields } from "./ComparisonQuorumFields";
import { ComparisonResults } from "./ComparisonResults";
import { PermissionExampleFields } from "./PermissionExampleFields";
import { PolicyCheckFields } from "./PolicyCheckFields";
import { RoutingKeyField } from "./RoutingKeyField";

type CaptureSide = "before" | "after";

function CaptureFields({ side, onDefinitionsChange }: { side: CaptureSide; onDefinitionsChange: () => void }) {
  const title = side === "before" ? "Before" : "After";
  const queues = useRef<HTMLInputElement>(null);
  const exchanges = useRef<HTMLInputElement>(null);
  const [hasObservations, setHasObservations] = useState(false);
  const observationsTitle = useRef<HTMLElement>(null);

  function updateObservations() {
    setHasObservations(Boolean(queues.current?.files?.length || exchanges.current?.files?.length));
  }

  return <fieldset className="comparison-fields">
    <legend>{title}</legend>
    <label>
      Definitions export (required)
      <input aria-label={`${title} definitions export`} name={`${side}-definitions`} type="file"
        accept="application/json,.json" required onChange={onDefinitionsChange} />
    </label>
    <details className="comparison-evidence">
      <summary ref={observationsTitle}>Optional observations and hosts</summary>
      <div className="comparison-evidence__fields">
        <p className="field-hint" id={`${side}-observations-hint`}>
          Add both observation exports to compare selected policies, effective queue settings, stream evidence, and quorum placement.
        </p>
        <label>
          Queue observations
          <input ref={queues} aria-label={`${title} queue observations`} aria-describedby={`${side}-observations-hint`}
            name={`${side}-queues`} type="file" accept="application/json,.json" onChange={updateObservations} />
        </label>
        <label>
          Exchange observations
          <input ref={exchanges} aria-label={`${title} exchange observations`} aria-describedby={`${side}-observations-hint`}
            name={`${side}-exchanges`} type="file" accept="application/json,.json" onChange={updateObservations} />
        </label>
        {hasObservations && <button type="button" className="text-button" onClick={() => {
          if (queues.current) queues.current.value = "";
          if (exchanges.current) exchanges.current.value = "";
          setHasObservations(false);
          observationsTitle.current?.focus();
        }}>Clear observation files</button>}
        <label>
          Local AMQP hosts
          <textarea aria-label={`${title} local AMQP hosts`} aria-describedby={`${side}-hosts-hint`}
            name={`${side}-hosts`} rows={2} />
          <span id={`${side}-hosts-hint`}>Hostnames RabbitMQ uses for local shovel connections. Separate with commas or new lines.</span>
        </label>
      </div>
    </details>
  </fieldset>;
}

function captureFiles(form: FormData, side: CaptureSide): CaptureFiles {
  function file(role: string) {
    const part = form.get(`${side}-${role}`);
    return part instanceof File && part.name !== "" ? part : undefined;
  }
  const definitionsFile = file("definitions");
  const queuesFile = file("queues");
  const exchangesFile = file("exchanges");
  const label = side === "before" ? "Before" : "After";
  if (!definitionsFile) throw new Error(`Select the ${label} definitions file.`);
  if (Boolean(queuesFile) !== Boolean(exchangesFile)) {
    throw new Error(`Add the other ${label} observation file or clear the selected one.`);
  }
  const inClusterAmqpHosts = String(form.get(`${side}-hosts`) ?? "").split(/[\n,]/).map((host) => host.trim()).filter(Boolean);
  return { definitionsFile, queuesFile, exchangesFile, inClusterAmqpHosts };
}

function readComparisonQuorum(form: FormData): ComparisonQuorumRequest {
  function assignments(side: "Before" | "After") {
    const domains = form.getAll(`quorum-${side}-domain`);
    return form.getAll(`quorum-${side}-broker`).map((broker, index) => ({
      broker: String(broker), domain: String(domains[index]),
    }));
  }
  function names(field: string) {
    return String(form.get(field) ?? "").split(/\r?\n/).filter((line) => line !== "");
  }
  return {
    beforeFailureDomains: assignments("Before"),
    afterFailureDomains: assignments("After"),
    failedNodes: names("quorum-failed-nodes"),
    failedDomains: names("quorum-failed-domains"),
  };
}

export function CompareCaptures({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const queueSequence = useRef(0);
  const focusQueue = useRef<number | null>(null);
  const addQueue = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLInputElement>(null);
  const policyFields = useRef<HTMLFieldSetElement>(null);
  const run = useRef<HTMLButtonElement>(null);
  const [queueRows, setQueueRows] = useState<ReadonlyArray<number>>([]);
  const [includeExpectation, setIncludeExpectation] = useState(false);
  const [includePolicyCheck, setIncludePolicyCheck] = useState(false);
  const [includeQuorum, setIncludeQuorum] = useState(false);
  const [includePermission, setIncludePermission] = useState(false);
  const [permissionDraft, setPermissionDraft] = useState(initialPermissionExample);
  const [includePublication, setIncludePublication] = useState(false);
  const policyDraft = usePolicyCheckDraft();
  const [expectationKind, setExpectationKind] = useState<RoutingExpectation>("reaches_all");
  const [confirmSameCluster, setConfirmSameCluster] = useState(false);
  const [routingKey, setRoutingKey] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; needsConfirmation?: boolean } | null>(null);
  const [result, setResult] = useState<{
    report: CaptureComparison;
    expectation: ComparisonExpectation | null;
    policyCheck: ComparisonPolicyCheck | null;
  } | null>(null);
  const [editingInputs, setEditingInputs] = useState(false);
  const showForm = !result || editingInputs;
  const requiresQueue = expectationKind === "reaches_all" || expectationKind === "reaches_any";

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    element?.querySelector<HTMLInputElement>('input[name="before-definitions"]')?.focus();
    return () => {
      request.current?.abort();
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    if (focusQueue.current === null) return;
    dialog.current?.querySelector<HTMLInputElement>(`input[name="queue-name-${focusQueue.current}"]`)?.focus();
    focusQueue.current = null;
  }, [queueRows]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    setError(null);
    const form = new FormData(event.currentTarget);
    let before: CaptureFiles;
    let after: CaptureFiles;
    try {
      before = captureFiles(form, "before");
      after = captureFiles(form, "after");
    } catch (validationError) {
      setError({ message: validationError instanceof Error ? validationError.message : "Select both captures." });
      return;
    }
    if (includeExpectation && requiresQueue && queueRows.length === 0) {
      setError({ message: "Add at least one queue for this routing expectation." });
      addQueue.current?.focus();
      return;
    }
    if (includePolicyCheck && !policyDraft.valid) {
      setError({ message: "Select and complete at least one policy condition." });
      policyFields.current?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus();
      return;
    }
    const expectation: ComparisonExpectation | null = includeExpectation ? {
      originVhost: String(form.get("origin-vhost")),
      originExchange: String(form.get("origin-exchange")),
      routingKey,
      expectation: expectationKind,
      queues: queueRows.map((row) => ({
        vhost: String(form.get(`queue-vhost-${row}`)), name: String(form.get(`queue-name-${row}`)),
      })),
    } : null;
    const policyCheck: ComparisonPolicyCheck | null = includePolicyCheck ? {
      vhost: String(form.get("policy-vhost")),
      queueName: String(form.get("policy-queue")),
      conditions: policyDraft.conditions,
    } : null;
    const quorumResilience = includeQuorum ? readComparisonQuorum(form) : null;
    const example = includePermission ? permissionExample(String(form.get("permission-principal")), permissionDraft) : null;
    const publication = includePublication && example?.operation === "basic.publish" ? example : null;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setResult(null);
    try {
      const report = await compareCaptures(before, after, {
        confirmSameCluster, expectation, policyCheck, quorumResilience,
        permissionExample: publication ? null : example, publicationExample: publication,
      }, controller.signal);
      if (!controller.signal.aborted) {
        setEditingInputs(false);
        setResult({ report, expectation, policyCheck });
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof ApiError && failure.code === "comparison_confirmation_required") {
          setError({
            message: "At least one export is missing a broker cluster ID. Confirm both captures came from the same cluster, then run the comparison again.",
            needsConfirmation: true,
          });
          requestAnimationFrame(() => confirmation.current?.focus());
        } else if (failure instanceof ApiError && failure.code === "comparison_cluster_conflict") {
          setError({ message: "The captures report conflicting broker cluster IDs. Choose two exports from the same cluster." });
        } else if (failure instanceof ApiError && failure.code === "analysis_capacity_unavailable") {
          setError({ message: "All analysis workers are busy. Your files are still selected. Try again in a moment." });
        } else {
          setError({ message: failure instanceof ApiError && failure.message !== failure.code
            ? failure.message : "Couldn’t compare the captures. Try again." });
        }
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  }

  function cancelComparison() {
    request.current?.abort();
    request.current = null;
    setPending(false);
    requestAnimationFrame(() => run.current?.focus());
  }

  return <dialog ref={dialog} className="capture-dialog comparison-dialog" aria-labelledby="compare-captures-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="capture-dialog__heading">
      <h2 id="compare-captures-title">Compare captures</h2>
      <div className="comparison-actions">
        {result && <button type="button" className="secondary-button" aria-expanded={showForm} aria-controls="comparison-form"
          onClick={() => setEditingInputs(!editingInputs)}>{showForm ? "Hide inputs" : "Edit inputs"}</button>}
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      </div>
    </header>
    <form id="comparison-form" className="capture-form" autoComplete="off" hidden={!showForm}
      onSubmit={(event) => void submit(event)}>
      <p className="comparison-intro">Choose the earlier and later exports from the same RabbitMQ cluster.</p>
      <fieldset className="comparison-inputs" disabled={pending} aria-label="Capture comparison inputs">
        <div className="comparison-columns">
          <CaptureFields side="before" onDefinitionsChange={() => setConfirmSameCluster(false)} />
          <CaptureFields side="after" onDefinitionsChange={() => setConfirmSameCluster(false)} />
        </div>
        <div className="comparison-check-group">
          <label className="comparison-check">
            <input ref={confirmation} type="checkbox" checked={confirmSameCluster}
              aria-describedby={error?.needsConfirmation ? "comparison-confirm-error" : "comparison-confirm-hint"}
              onChange={(event) => setConfirmSameCluster(event.target.checked)} />
            I confirm both captures came from the same cluster
          </label>
          {error?.needsConfirmation
            ? <p role="alert" id="comparison-confirm-error" className="capture-dialog__error">{error.message}</p>
            : <p className="field-hint" id="comparison-confirm-hint">Required only if either export is missing a broker cluster ID.</p>}
        </div>
        <label className="comparison-check">
          <input type="checkbox" checked={includeExpectation} onChange={(event) => setIncludeExpectation(event.target.checked)} />
          Check a routing expectation
        </label>
        <fieldset className="comparison-fields" disabled={!includeExpectation} hidden={!includeExpectation}>
          <legend>Routing expectation</legend>
          <p className="field-hint">Use the exact virtual host, exchange, and queue names from your captures.</p>
          <div className="comparison-columns">
            <label>Origin virtual host<input name="origin-vhost" defaultValue="/" /></label>
            <label>Origin exchange<input name="origin-exchange" /><span>Leave blank for the default exchange.</span></label>
          </div>
          <div className="comparison-columns">
            <div className="comparison-key-fields"><RoutingKeyField value={routingKey} onChange={setRoutingKey} /></div>
            <label>Expectation<select value={expectationKind} onChange={(event) => setExpectationKind(event.target.value as RoutingExpectation)}>
              {Object.entries(ROUTING_EXPECTATIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
          </div>
          {queueRows.map((row, index) => <fieldset className="comparison-fields" key={row}>
            <legend>Queue {index + 1}</legend>
            <div className="comparison-columns">
              <label>Queue virtual host<input name={`queue-vhost-${row}`} defaultValue="/" /></label>
              <label>Queue name<input name={`queue-name-${row}`} required /></label>
            </div>
            <button type="button" className="text-button" onClick={() => {
              setQueueRows(queueRows.filter((id) => id !== row));
              addQueue.current?.focus();
            }}>Remove queue {index + 1}</button>
          </fieldset>)}
          {requiresQueue && queueRows.length === 0 && <p className="field-hint">This expectation requires at least one queue.</p>}
          <button ref={addQueue} type="button" className="secondary-button" onClick={() => {
            const row = queueSequence.current++;
            focusQueue.current = row;
            setQueueRows([...queueRows, row]);
          }}>Add queue</button>
        </fieldset>
        <label className="comparison-check">
          <input type="checkbox" checked={includePolicyCheck} onChange={(event) => setIncludePolicyCheck(event.target.checked)} />
          Check policy
        </label>
        <fieldset ref={policyFields} className="comparison-fields" disabled={!includePolicyCheck} hidden={!includePolicyCheck}>
          <legend>Queue policy check</legend>
          <div className="comparison-columns">
            <label>Virtual host for policy check<input name="policy-vhost" defaultValue="/" /></label>
            <label>Queue to check<input name="policy-queue" required /></label>
          </div>
          <PolicyCheckFields draft={policyDraft.draft} setDraft={policyDraft.setDraft} />
        </fieldset>
        <label className="comparison-check">
          <input type="checkbox" checked={includeQuorum} onChange={(event) => setIncludeQuorum(event.target.checked)} />
          Compare quorum resilience
        </label>
        <ComparisonQuorumFields enabled={includeQuorum} />
        <label className="comparison-check">
          <input type="checkbox" checked={includePermission} onChange={(event) => setIncludePermission(event.target.checked)} />
          Compare an AMQP permission example
        </label>
        <fieldset className="comparison-fields" disabled={!includePermission} hidden={!includePermission}>
          <legend>AMQP permission example</legend>
          <label>RabbitMQ principal<input name="permission-principal" required maxLength={4096} /></label>
          <PermissionExampleFields draft={permissionDraft} onChange={setPermissionDraft} />
          {permissionDraft.operation === "basic.publish" && <label className="comparison-check">
            <input type="checkbox" checked={includePublication} onChange={(event) => setIncludePublication(event.target.checked)} />
            Compare publication reachability
          </label>}
        </fieldset>
      </fieldset>
      <div className="comparison-actions">
        <button ref={run} type="submit" className="primary-button" disabled={pending}>Run comparison</button>
        {pending && <button type="button" className="secondary-button" onClick={cancelComparison}>Cancel comparison</button>}
      </div>
      {pending && <p role="status" className="capture-dialog__status">Uploading and comparing captures…</p>}
      {error && !error.needsConfirmation && <p role="alert" className="capture-dialog__error">{error.message}</p>}
    </form>
    {result && <ComparisonResults key={result.report.comparisonId} result={result.report}
      expectation={result.expectation} policyCheck={result.policyCheck} />}
  </dialog>;
}
