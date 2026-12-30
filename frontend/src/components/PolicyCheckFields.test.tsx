import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { clearPolicyCheckRecovery, readStoredPolicyCheckRecovery, samePolicyCondition, writePolicyCheckRecovery } from "../operations/policyCheck";
import { usePolicyCheckDraft } from "../operations/policyCheckDraft";
import type { PolicyCheckCondition } from "../types/topology";
import { PolicyConditionResult } from "./PolicyCheckEvidence";
import { PolicyCheckFields } from "./PolicyCheckFields";

const conditions = [
  { kind: "consumer_timeout_at_most", timeoutMs: "9007199254740993" },
  { kind: "delayed_retry_type_is", retryType: "disabled" },
  { kind: "dead_letter_strategy_is", strategy: "at-most-once" },
  { kind: "delivery_limit_at_most", maxDeliveries: "0" },
] satisfies PolicyCheckCondition[];

function PolicyForm({ initial = [], submit }: {
  initial?: ReadonlyArray<PolicyCheckCondition>;
  submit: (conditions: ReadonlyArray<PolicyCheckCondition>) => void;
}) {
  const draft = usePolicyCheckDraft(initial);
  return <form onSubmit={(event) => { event.preventDefault(); submit(draft.conditions); }}>
    <PolicyCheckFields {...draft} />
    <button disabled={!draft.valid} type="submit">Run check</button>
  </form>;
}

afterEach(clearPolicyCheckRecovery);

it("keeps exact recovered values, enforces four mixed selections, and retains input order", async () => {
  const user = userEvent.setup();
  const submit = vi.fn();
  render(<PolicyForm initial={conditions} submit={submit} />);

  const exchange = screen.getByRole("checkbox", { name: "Check configured dead-letter exchange" });
  expect(screen.getByRole("status")).toHaveTextContent("4 of 4 conditions selected");
  expect(exchange).toBeDisabled();
  expect(screen.getByRole("textbox", { name: "Maximum acknowledgement timeout (ms)" })).toHaveValue("9007199254740993");
  expect(screen.getByRole("textbox", { name: "Maximum deliveries" })).toHaveValue("0");
  await user.click(screen.getByRole("button", { name: "Run check" }));
  expect(submit).toHaveBeenLastCalledWith(conditions);

  await user.click(screen.getByRole("checkbox", { name: "Check effective dead-letter strategy" }));
  expect(screen.getByRole("status")).toHaveTextContent("3 of 4 conditions selected");
  expect(exchange).toBeEnabled();
  await user.click(exchange);
  expect(screen.getByRole("textbox", { name: "Dead-letter exchange name" })).toHaveValue("");
  await user.click(screen.getByRole("button", { name: "Run check" }));
  expect(submit).toHaveBeenLastCalledWith([{ kind: "dead_letter_exchange_is", exchangeName: "" },
    conditions[3], conditions[1], conditions[0]]);
});

it("round-trips the four new recovery choices and compares the exact condition values", () => {
  const recovery = {
    source: "static", analysisId: "quorum-policy", snapshotRevision: `sha256:${"1".repeat(64)}`,
    idempotencyKey: "a-key", runId: null, queueNodeId: "queue-id", conditions,
  } as const;
  writePolicyCheckRecovery(recovery);
  expect(readStoredPolicyCheckRecovery()).toEqual(recovery);
  expect(conditions.every((condition) => samePolicyCondition(condition, { ...condition }))).toBe(true);
  expect(samePolicyCondition(conditions[0], { kind: "consumer_timeout_at_most", timeoutMs: "9007199254740992" })).toBe(false);
  const key = "rabbitmq-topology-active-policy-check";
  sessionStorage.setItem(key, JSON.stringify({ ...recovery, conditions: [{ kind: "delayed_retry_type_is", retryType: "invalid" }] }));
  expect(readStoredPolicyCheckRecovery()).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it("discards a pending recovery record with an unexpected condition field", () => {
  const key = "rabbitmq-topology-active-policy-check";
  sessionStorage.setItem(key, JSON.stringify({
    source: "static", analysisId: "quorum-policy", snapshotRevision: `sha256:${"1".repeat(64)}`,
    idempotencyKey: "a-key", runId: null, queueNodeId: "queue-id",
    conditions: [{ kind: "consumer_timeout_at_most", timeoutMs: "120000", scope: "queue" }],
  }));

  expect(readStoredPolicyCheckRecovery()).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it("labels an unlimited effective limit and keeps millisecond evidence exact", () => {
  const { rerender } = render(<PolicyConditionResult condition={conditions[3]} outcome={{
    verdict: "violated", selection: null,
    setting: { status: "known", value: "-1", evidence: [], uncertainties: [] },
  }} />);
  expect(screen.getByText("Effective delivery limit · Unlimited (-1)")).toBeVisible();

  rerender(<PolicyConditionResult condition={conditions[0]} outcome={{
    verdict: "satisfied", selection: null,
    setting: {
      status: "known", value: "9007199254740993", uncertainties: [],
      evidence: [{ source: "queue_argument", value: "9007199254740993", valueOmitted: false, policyName: null }],
    },
  }} />);
  expect(screen.getByText("Consumer acknowledgement timeout · 9007199254740993 ms")).toBeVisible();
  expect(screen.getByText("Queue argument · 9007199254740993 ms")).toBeVisible();
});

it("requires a retry choice and rejects a fractional ceiling", () => {
  render(<PolicyForm submit={vi.fn()} />);
  fireEvent.click(screen.getByRole("checkbox", { name: "Check effective delayed retry type" }));
  const run = screen.getByRole("button", { name: "Run check" });
  expect(run).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Expected delayed retry type"), { target: { value: "failed" } });
  expect(run).toBeEnabled();
  fireEvent.click(screen.getByRole("checkbox", { name: "Check effective delivery limit" }));
  fireEvent.change(screen.getByLabelText("Maximum deliveries"), { target: { value: "0.5" } });
  expect(run).toBeDisabled();
});
