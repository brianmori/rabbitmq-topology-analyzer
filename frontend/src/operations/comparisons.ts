import { ApiError } from "../api/topology";
import type { ComparisonGap } from "../types/comparisons";

export const gapLabels: Record<ComparisonGap, string> = {
  outside_shared_scope: "This evidence falls outside the virtual hosts shared by both captures.",
  definitions_not_captured: "The cluster definitions are unavailable.",
  vhosts_not_captured: "The definitions export is missing the virtual hosts section.",
  queues_not_captured: "The definitions export is missing the queues section.",
  exchanges_not_captured: "The definitions export is missing the exchanges section.",
  parameters_not_captured: "The definitions export is missing the parameters section.",
  policies_not_captured: "The definitions export is missing the policies section.",
  bindings_not_captured: "The definitions export is missing the bindings section.",
  binding_arguments_unavailable: "Some bindings have unavailable arguments, which limits which changes can be confirmed.",
  ambiguous_declaration: "The export gives conflicting declarations for the same identity.",
  observations_not_captured: "The queue and exchange observation files were omitted. Add both files to compare observed policy selections.",
  observation_scope_incomplete: "The observation files cover only part of this capture.",
  users_not_captured: "The definitions export is missing the users section.",
  user_not_declared: "The supplied users section has no declaration for this principal.",
  permissions_not_captured: "The definitions export is missing the ordinary permissions section.",
  topic_permissions_not_captured: "The definitions export is missing the topic permissions section.",
};

export type ComparisonPageState<Page> = { kind: "loading" } | { kind: "ready"; page: Page }
  | { kind: "error"; message: string; expired: boolean };

export function comparisonPageError(error: unknown) {
  const expired = error instanceof ApiError && error.status === 404;
  return { kind: "error", expired, message: expired
    ? "This comparison has expired. Submit the captures again to regenerate the report."
    : "The result page could not be loaded." } as const;
}

export function comparisonPageStatus(page: { total: number; offset: number; items: ReadonlyArray<unknown> }, empty: string) {
  if (page.total === 0) return empty;
  return page.items.length === 1 ? `Row ${page.offset + 1} of ${page.total}`
    : `Rows ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`;
}
