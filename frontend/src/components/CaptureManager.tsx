import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, type CaptureUploadInput } from "../api/topology";
import type { AnalysisSummary, UploadResponse } from "../types/topology";

interface CaptureManagerProps {
  open: boolean;
  selectedAnalysis: AnalysisSummary | null;
  sessionAnalyses: ReadonlyArray<AnalysisSummary>;
  operationActive: boolean;
  onClose: () => void;
  onUpload: (input: CaptureUploadInput) => Promise<UploadResponse>;
  onDelete: (analysis: AnalysisSummary) => Promise<void>;
}

type MutationState =
  | { kind: "idle" }
  | { kind: "uploading" }
  | { kind: "deleting" }
  | { kind: "error"; message: string }
  | { kind: "success"; message: string };

type CaptureAction = "create" | "replace" | "delete";
type PlacementDefaultState = "not_captured" | "unset" | "key";

const CAPTURE_ACTIONS = {
  create: "Upload a new capture",
  replace: "Replace a capture",
  delete: "Delete a capture",
} as const satisfies Record<CaptureAction, string>;

const DUPLICATE_ANALYSIS_ID = "A session capture already uses this ID. Choose a new ID or select Replace a capture.";

const ANALYSIS_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const PLACEMENT_TAG_KEY_LIMIT = 120;
type UploadField = "analysis_id" | "definitions_file" | "queues_file" | "exchanges_file" | "placement_tag_key";
type FieldErrors = Partial<Record<UploadField, string>>;
const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[href]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function uploadErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "The capture could not be uploaded. Try again.";
  if (error.status === 413) {
    return "The selected capture files exceed the configured aggregate upload limit.";
  }
  if (error.code === "session_analysis_exists") return DUPLICATE_ANALYSIS_ID;
  if (error.status === 404) return "This capture has expired or been deleted. Choose another capture or upload a new one.";
  if (error.code === "session_analysis_limit_reached") {
    return "This application session has reached its retained-capture limit. Delete a capture first.";
  }
  if (error.code === "session_store_capacity_reached") {
    return "The service is at its retained-capture capacity. Try again later.";
  }
  if (error.code === "analysis_capacity_unavailable") {
    const retry = error.retryAfter ? ` Retry after ${error.retryAfter} second(s).` : "";
    return `All analysis workers are busy.${retry}`;
  }
  if (error.code === "analysis_has_active_work") {
    return "That analysis has active upload or graph work. Stop it before replacing the capture.";
  }
  if (error.code === "quorum_placement_default_invalid" ||
    error.issues.some(({ field }) => field === "quorum_placement_default")) {
    return "Enter a displayable broker default tag key of up to 120 characters, or choose Captured as unset.";
  }
  if (error.status === 400) {
    return "The SDK could not validate this RabbitMQ capture. Check that the files are matching exports.";
  }
  if (error.status === 422) {
    return "Check the analysis ID, label, host values, and optional queue/exchange file pair.";
  }
  return "The capture could not be uploaded safely. Try again.";
}

function deleteErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "The capture could not be deleted. Try again.";
  if (error.code === "analysis_has_active_work") {
    return "This capture has active upload or graph work. Stop it before deleting.";
  }
  if (error.status === 404) {
    return "This session capture no longer exists. The application catalogue was refreshed.";
  }
  return "The session capture could not be deleted safely. Try again.";
}

export function CaptureManager({ open, ...props }: CaptureManagerProps) {
  return open ? <CaptureDialog {...props} /> : null;
}

function CaptureDialog({
  selectedAnalysis,
  sessionAnalyses,
  operationActive,
  onClose,
  onUpload,
  onDelete,
}: Omit<CaptureManagerProps, "open">) {
  const [action, setAction] = useState<CaptureAction>("create");
  const [targetId, setTargetId] = useState("");
  const [replacementLabel, setReplacementLabel] = useState("");
  const [analysisId, setAnalysisId] = useState("");
  const [label, setLabel] = useState("");
  const [definitionsFile, setDefinitionsFile] = useState<File | null>(null);
  const [queuesFile, setQueuesFile] = useState<File | null>(null);
  const [exchangesFile, setExchangesFile] = useState<File | null>(null);
  const [hostText, setHostText] = useState("");
  const [placementDefault, setPlacementDefault] = useState<PlacementDefaultState>("not_captured");
  const [placementTagKey, setPlacementTagKey] = useState("");
  const [mutation, setMutation] = useState<MutationState>({ kind: "idle" });
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const submitGeneration = useRef(0);
  const dialogRef = useRef<HTMLElement>(null);
  const createActionRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      if (dialog && !dialog.contains(document.activeElement)) {
        dialog.querySelector<HTMLElement>("[data-dialog-initial-focus]")?.focus();
      }
    });
    return () => {
      submitGeneration.current += 1;
      cancelAnimationFrame(frame);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const busy = mutation.kind === "uploading" || mutation.kind === "deleting";
  const target = sessionAnalyses.find((analysis) => analysis.analysisId === targetId);
  const replacement = action === "replace" ? target : undefined;

  function chooseTarget(id: string) {
    setTargetId(id);
    setReplacementLabel(sessionAnalyses.find((analysis) => analysis.analysisId === id)?.label ?? "");
    setMutation({ kind: "idle" });
  }

  function chooseAction(next: CaptureAction) {
    setAction(next);
    setFieldErrors({});
    chooseTarget(next !== "create" && selectedAnalysis?.source === "session" ? selectedAnalysis.analysisId : "");
  }

  function clearFieldError(field: UploadField) {
    setFieldErrors((current) => {
      const next = { ...current };
      delete next[field];
      return next;
    });
  }

  function confirmDelete(analysis: AnalysisSummary) {
    if (busy || operationActive) return;
    const generation = ++submitGeneration.current;
    setMutation({ kind: "deleting" });
    void onDelete(analysis)
      .then(() => {
        if (generation !== submitGeneration.current) return;
        onClose();
      })
      .catch((error: unknown) => {
        if (generation !== submitGeneration.current) return;
        setMutation({ kind: "error", message: deleteErrorMessage(error) });
      });
  }

  return createPortal(
    <div className="capture-dialog-backdrop">
      <section
        ref={dialogRef}
        className="capture-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="capture-dialog-title"
        aria-describedby="capture-dialog-description"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            if (!busy) {
              event.preventDefault();
              onClose();
            }
            return;
          }
          if (event.key !== "Tab") return;
          const focusable = [
            ...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? []),
          ].filter((element) => !element.closest("[hidden]") && !element.matches(":disabled"));
          if (focusable.length === 0) {
            event.preventDefault();
            return;
          }
          const first = focusable[0];
          const last = focusable.at(-1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="capture-dialog__heading">
          <h2 id="capture-dialog-title">Manage captures</h2>
          <button
            type="button"
            className="text-button"
            data-dialog-initial-focus
            disabled={busy}
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <p id="capture-dialog-description" className="capture-dialog__notice">
          Uploaded captures are private to this application session and expire after inactivity.
        </p>

        {(sessionAnalyses.length > 0 || action !== "create") && (
          <fieldset className="capture-action-picker" disabled={busy || operationActive}>
            <legend>Capture action</legend>
            {Object.entries(CAPTURE_ACTIONS).map(([value, caption]) => (
              <label key={value}>
                <input
                  ref={value === "create" ? createActionRef : undefined}
                  name="capture-action"
                  type="radio"
                  value={value}
                  checked={action === value}
                  disabled={value !== "create" && sessionAnalyses.length === 0}
                  onChange={() => chooseAction(value as CaptureAction)}
                />
                {caption}
              </label>
            ))}
          </fieldset>
        )}

        {action !== "create" && (
          <label className="capture-target">
            {action === "replace" ? "Capture to replace" : "Capture to delete"}
            <select value={target?.analysisId ?? ""} disabled={busy || operationActive}
              onChange={(event) => chooseTarget(event.target.value)}>
              <option value="">{sessionAnalyses.length > 0 ? "Choose a session capture" : "No session captures available"}</option>
              {sessionAnalyses.map((analysis) => (
                <option key={analysis.analysisId} value={analysis.analysisId}>
                  {analysis.label === analysis.analysisId ? analysis.label : `${analysis.label} (${analysis.analysisId})`}
                </option>
              ))}
            </select>
          </label>
        )}

        <form
          className="capture-form"
          hidden={action === "delete"}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || operationActive || action === "delete" || (action === "replace" && !replacement)) return;
            const errors: FieldErrors = {};
            if (action === "create" && !ANALYSIS_ID_PATTERN.test(analysisId)) {
              errors.analysis_id =
                "Use 1–64 lowercase letters, digits, dots, underscores or hyphens. The first and last characters must be letters or digits.";
            } else if (action === "create" && sessionAnalyses.some((analysis) => analysis.analysisId === analysisId)) {
              errors.analysis_id = DUPLICATE_ANALYSIS_ID;
            }
            if (!definitionsFile) {
              errors.definitions_file = "Choose a definitions export.";
            }
            if ((queuesFile === null) !== (exchangesFile === null)) {
              errors[queuesFile === null ? "queues_file" : "exchanges_file"] =
                "Queue and exchange observation files must be supplied together.";
            }
            if (placementDefault === "key" &&
              (!placementTagKey.trim() || Array.from(placementTagKey).length > PLACEMENT_TAG_KEY_LIMIT)) {
              errors.placement_tag_key = "Enter a nonblank tag key of up to 120 characters.";
            }
            setFieldErrors(errors);
            const firstInvalidField = Object.keys(errors)[0] as UploadField | undefined;
            if (firstInvalidField || !definitionsFile) {
              setMutation({ kind: "idle" });
              event.currentTarget
                .querySelector<HTMLInputElement>(
                  `[name="${firstInvalidField ?? "definitions_file"}"]`,
                )
                ?.focus();
              return;
            }
            const inClusterAmqpHosts = hostText
              .split(/\r?\n|,/)
              .map((host) => host.trim())
              .filter(Boolean);
            const generation = submitGeneration.current + 1;
            submitGeneration.current = generation;
            setMutation({ kind: "uploading" });
            void onUpload({
              analysisId: replacement?.analysisId ?? analysisId,
              label: (replacement ? replacementLabel : label) || undefined,
              uploadIntent: action,
              definitionsFile,
              queuesFile: queuesFile ?? undefined,
              exchangesFile: exchangesFile ?? undefined,
              inClusterAmqpHosts,
              ...(placementDefault === "not_captured" ? {} : {
                quorumPlacementDefault: { tagKey: placementDefault === "unset" ? null : placementTagKey },
              }),
            })
              .then((result) => {
                if (generation !== submitGeneration.current) return;
                setMutation({
                  kind: "success",
                  message: result.replaced
                    ? `Replaced ${result.analysis.label}.`
                    : `Uploaded ${result.analysis.label}.`,
                });
              })
              .catch((error: unknown) => {
                if (generation !== submitGeneration.current) return;
                setMutation({ kind: "error", message: uploadErrorMessage(error) });
              });
          }}
        >
          <div className={action === "create" ? "capture-form__grid" : undefined}>
            {action === "create" && <div>
              <label>
                Analysis ID
                <input
                  name="analysis_id"
                  value={analysisId}
                  required
                  pattern="[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?"
                  maxLength={64}
                  disabled={busy || operationActive}
                  aria-invalid={Boolean(fieldErrors.analysis_id)}
                  aria-describedby={`analysis-id-hint${fieldErrors.analysis_id ? " analysis-id-error" : ""}`}
                  onChange={(event) => {
                    setAnalysisId(event.target.value);
                    clearFieldError("analysis_id");
                  }}
                />
              </label>
              <p id="analysis-id-hint" className="field-hint">
                1–64 lowercase letters or digits; dots, underscores and hyphens are allowed inside.
              </p>
              {fieldErrors.analysis_id && (
                <p id="analysis-id-error" className="field-error" role="alert">
                  {fieldErrors.analysis_id}
                </p>
              )}
            </div>}
            <label>
              Display label (optional)
              <input
                name="label"
                value={action === "replace" ? replacementLabel : label}
                maxLength={120}
                disabled={busy || operationActive}
                onChange={(event) => action === "replace"
                  ? setReplacementLabel(event.target.value) : setLabel(event.target.value)}
              />
            </label>
          </div>
          <div>
            <label>
              Definitions export
              <input
                name="definitions_file"
                type="file"
                accept="application/json,.json"
                required
                disabled={busy || operationActive}
                aria-invalid={Boolean(fieldErrors.definitions_file)}
                aria-describedby={
                  fieldErrors.definitions_file ? "definitions-file-error" : undefined
                }
                onChange={(event) => {
                  setDefinitionsFile(event.target.files?.[0] ?? null);
                  clearFieldError("definitions_file");
                }}
              />
            </label>
            {fieldErrors.definitions_file && (
              <p id="definitions-file-error" className="field-error" role="alert">
                {fieldErrors.definitions_file}
              </p>
            )}
          </div>
          <fieldset
            className="capture-form__observations"
            disabled={busy || operationActive}
            aria-describedby="capture-observations-hint"
          >
            <legend>Queue and exchange exports (optional)</legend>
            <p id="capture-observations-hint" className="field-hint">
              If you provide these exports, upload both from the same capture.
            </p>
            <div>
              <label>
                Queue observations
                <input
                  name="queues_file"
                  type="file"
                  accept="application/json,.json"
                  aria-invalid={Boolean(fieldErrors.queues_file)}
                  aria-describedby={fieldErrors.queues_file ? "queues-file-error" : undefined}
                  onChange={(event) => {
                    setQueuesFile(event.target.files?.[0] ?? null);
                    clearFieldError("queues_file");
                    clearFieldError("exchanges_file");
                  }}
                />
              </label>
              {fieldErrors.queues_file && (
                <p id="queues-file-error" className="field-error" role="alert">
                  {fieldErrors.queues_file}
                </p>
              )}
            </div>
            <div>
              <label>
                Exchange observations
                <input
                  name="exchanges_file"
                  type="file"
                  accept="application/json,.json"
                  aria-invalid={Boolean(fieldErrors.exchanges_file)}
                  aria-describedby={fieldErrors.exchanges_file ? "exchanges-file-error" : undefined}
                  onChange={(event) => {
                    setExchangesFile(event.target.files?.[0] ?? null);
                    clearFieldError("queues_file");
                    clearFieldError("exchanges_file");
                  }}
                />
              </label>
              {fieldErrors.exchanges_file && (
                <p id="exchanges-file-error" className="field-error" role="alert">
                  {fieldErrors.exchanges_file}
                </p>
              )}
            </div>
          </fieldset>
          <label>
            In-cluster AMQP hosts (optional)
            <textarea
              name="in_cluster_amqp_host"
              rows={3}
              value={hostText}
              disabled={busy || operationActive}
              placeholder="rabbitmq-0.rabbitmq&#10;rabbitmq.example.net"
              onChange={(event) => setHostText(event.target.value)}
            />
            <span>Enter one host per line or separate hosts with commas.</span>
          </label>
          <div>
            <label>
              Broker default for quorum placement
              <select
                className="capture-placement-default"
                value={placementDefault}
                disabled={busy || operationActive}
                aria-describedby="capture-placement-default-hint"
                onChange={(event) => {
                  setPlacementDefault(event.target.value as PlacementDefaultState);
                  clearFieldError("placement_tag_key");
                }}
              >
                <option value="not_captured">Not captured</option>
                <option value="unset">Captured as unset</option>
                <option value="key">Captured key</option>
              </select>
            </label>
            <p id="capture-placement-default-hint" className="field-hint">
              Use the quorum_queue_member_placement_tag setting recorded during this capture window.
            </p>
          </div>
          {placementDefault === "key" && (
            <div>
              <label>
                Broker default tag key
                <input
                  name="placement_tag_key"
                  value={placementTagKey}
                  disabled={busy || operationActive}
                  required
                  aria-invalid={Boolean(fieldErrors.placement_tag_key)}
                  aria-describedby={fieldErrors.placement_tag_key ? "placement-tag-key-error" : undefined}
                  onChange={(event) => {
                    setPlacementTagKey(event.target.value);
                    clearFieldError("placement_tag_key");
                  }}
                />
              </label>
              {fieldErrors.placement_tag_key && (
                <p id="placement-tag-key-error" className="field-error" role="alert">
                  {fieldErrors.placement_tag_key}
                </p>
              )}
            </div>
          )}
          {action === "replace" && (
            <p className="capture-upload-intent">
              Changed files or capture evidence clear retained results. Identical inputs extend the capture’s expiry and keep its results.
            </p>
          )}
          <button type="submit" className="primary-button" disabled={busy || operationActive || (action === "replace" && !replacement)}>
            {mutation.kind === "uploading"
              ? "Uploading and processing…"
              : action === "replace"
                ? "Replace capture"
                : "Upload capture"}
          </button>
        </form>

        {action === "delete" && target && (
          <section className="capture-delete" aria-labelledby="capture-delete-title">
            <h3 id="capture-delete-title">Delete {target.label}?</h3>
            <p>This permanently removes the session capture and all of its retained results.</p>
            <div className="capture-delete__actions">
              <button type="button" className="secondary-button" disabled={busy} onClick={() => {
                chooseAction("create");
                createActionRef.current?.focus();
              }}>Cancel deletion</button>
              <button type="button" className="danger-button" disabled={busy || operationActive}
                onClick={() => confirmDelete(target)}>
                {mutation.kind === "deleting" ? "Deleting…" : "Delete capture and results"}
              </button>
            </div>
          </section>
        )}

        {operationActive && (
          <p className="capture-dialog__status" role="status">
            Upload and deletion are paused while graph analysis is active.
          </p>
        )}
        {mutation.kind === "error" && (
          <p className="capture-dialog__error" role="alert">
            {mutation.message}
          </p>
        )}
        {mutation.kind === "success" && (
          <p className="capture-dialog__status" role="status">
            {mutation.message}
          </p>
        )}
        {(mutation.kind === "uploading" || mutation.kind === "deleting") && (
          <p className="capture-dialog__status" role="status">
            {mutation.kind === "uploading"
              ? "Receiving and validating the captured snapshot…"
              : "Removing the selected capture and retained results…"}
          </p>
        )}
      </section>
    </div>,
    document.body,
  );
}
