import { useEffect, useRef, useState, type FormEvent } from "react";

import { ApiError, compareCaptures, type CaptureFiles } from "../api/topology";
import { ROUTING_EXPECTATIONS } from "../operations/routing";
import type { CaptureComparison, ComparisonExpectation } from "../types/comparisons";
import type { RoutingExpectation } from "../types/topology";
import { ComparisonResults } from "./ComparisonResults";
import { RoutingKeyField } from "./RoutingKeyField";

type CaptureSide = "before" | "after";

function CaptureFields({ side, onDefinitionsChange }: { side: CaptureSide; onDefinitionsChange: () => void }) {
  const title = side === "before" ? "Before" : "After";
  return <fieldset className="comparison-fields">
    <legend>{title}</legend>
    <label>
      Definitions export
      <input aria-label={`${title} definitions export`} name={`${side}-definitions`} type="file"
        accept="application/json,.json" required onChange={onDefinitionsChange} />
    </label>
    <p className="field-hint">Supply both observation exports together, if available.</p>
    <label>
      Queue observations
      <input aria-label={`${title} queue observations`} name={`${side}-queues`} type="file" accept="application/json,.json" />
    </label>
    <label>
      Exchange observations
      <input aria-label={`${title} exchange observations`} name={`${side}-exchanges`} type="file" accept="application/json,.json" />
    </label>
    <label>
      Local AMQP hosts (optional)
      <textarea aria-label={`${title} local AMQP hosts`} name={`${side}-hosts`} rows={2} />
      <span>Separate hosts with newlines or commas.</span>
    </label>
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
  if (Boolean(queuesFile) !== Boolean(exchangesFile)) throw new Error(`Select both ${label} observation files.`);
  const inClusterAmqpHosts = String(form.get(`${side}-hosts`) ?? "").split(/[\n,]/).map((host) => host.trim()).filter(Boolean);
  return { definitionsFile, queuesFile, exchangesFile, inClusterAmqpHosts };
}

export function CompareCaptures({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const queueSequence = useRef(0);
  const [queueRows, setQueueRows] = useState<ReadonlyArray<number>>([]);
  const [includeExpectation, setIncludeExpectation] = useState(false);
  const [confirmSameCluster, setConfirmSameCluster] = useState(false);
  const [routingKey, setRoutingKey] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ report: CaptureComparison; expectation: ComparisonExpectation | null } | null>(null);

  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    element?.showModal();
    return () => {
      request.current?.abort();
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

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
      setError(validationError instanceof Error ? validationError.message : "Select both captures.");
      return;
    }
    const expectation: ComparisonExpectation | null = includeExpectation ? {
      originVhost: String(form.get("origin-vhost")),
      originExchange: String(form.get("origin-exchange")),
      routingKey,
      expectation: form.get("expectation") as RoutingExpectation,
      queues: queueRows.map((row) => ({
        vhost: String(form.get(`queue-vhost-${row}`)), name: String(form.get(`queue-name-${row}`)),
      })),
    } : null;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setResult(null);
    try {
      const report = await compareCaptures(before, after, confirmSameCluster, expectation, controller.signal);
      if (!controller.signal.aborted) setResult({ report, expectation });
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof ApiError
        ? failure.message : "The capture comparison could not be completed.");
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
  }

  return <dialog ref={dialog} className="capture-dialog comparison-dialog" aria-labelledby="compare-captures-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="capture-dialog__heading">
      <h2 id="compare-captures-title">Compare captures</h2>
      <button type="button" className="secondary-button" onClick={onClose}>Close</button>
    </header>
    <p className="capture-dialog__notice">Compare two offline exports from the same RabbitMQ cluster.</p>
    <form className="capture-form" onSubmit={(event) => void submit(event)}>
      <fieldset className="comparison-inputs" disabled={pending} aria-label="Capture comparison inputs">
        <div className="comparison-columns">
          <CaptureFields side="before" onDefinitionsChange={() => setConfirmSameCluster(false)} />
          <CaptureFields side="after" onDefinitionsChange={() => setConfirmSameCluster(false)} />
        </div>
        <label className="comparison-check">
          <input type="checkbox" checked={confirmSameCluster} onChange={(event) => setConfirmSameCluster(event.target.checked)} />
          Confirm these captures came from the same cluster if a broker cluster ID is missing
        </label>
        <label className="comparison-check">
          <input type="checkbox" checked={includeExpectation} onChange={(event) => setIncludeExpectation(event.target.checked)} />
          Check a routing expectation
        </label>
        {includeExpectation && <fieldset className="comparison-fields">
          <legend>Routing expectation</legend>
          <div className="comparison-columns">
            <label>Origin virtual host<input name="origin-vhost" defaultValue="/" /></label>
            <label>Origin exchange<input name="origin-exchange" /><span>Leave blank for the default exchange.</span></label>
          </div>
          <RoutingKeyField value={routingKey} onChange={setRoutingKey} />
          <label>Expectation<select name="expectation">
            {Object.entries(ROUTING_EXPECTATIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {queueRows.map((row, index) => <fieldset className="comparison-fields" key={row}>
            <legend>Expected queue {index + 1}</legend>
            <div className="comparison-columns">
              <label>Queue virtual host<input name={`queue-vhost-${row}`} defaultValue="/" /></label>
              <label>Queue name<input name={`queue-name-${row}`} required /></label>
            </div>
            <button type="button" className="secondary-button" onClick={() => setQueueRows(queueRows.filter((id) => id !== row))}>Remove queue</button>
          </fieldset>)}
          <button type="button" className="secondary-button" onClick={() => setQueueRows([...queueRows, queueSequence.current++])}>Add expected queue</button>
        </fieldset>}
      </fieldset>
      <div className="comparison-actions">
        <button type="submit" className="primary-button" disabled={pending}>Run comparison</button>
        {pending && <button type="button" className="secondary-button" onClick={cancelComparison}>Cancel comparison</button>}
      </div>
      {pending && <p role="status" className="capture-dialog__status">Uploading and comparing captures…</p>}
      {error && <p role="alert" className="capture-dialog__error">{error}</p>}
    </form>
    {result && <ComparisonResults key={result.report.comparisonId} result={result.report} expectation={result.expectation} />}
  </dialog>;
}
