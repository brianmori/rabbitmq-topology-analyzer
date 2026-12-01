import { useId } from "react";

export type ResourceVisibility =
  | { kind: "visible" }
  | { kind: "hidden"; reason: string }
  | { kind: "unavailable" };

interface ResourceNavigationProps {
  label: string;
  visibility: ResourceVisibility;
  onNavigate: () => void;
}

export function ResourceNavigation({ label, visibility, onNavigate }: ResourceNavigationProps) {
  const reasonId = useId();
  if (visibility.kind === "unavailable") {
    return <><span>{label}</span>{" "}<span className="muted">Unavailable in the current topology.</span></>;
  }
  return (
    <>
      <button
        type="button"
        className="text-button"
        aria-describedby={visibility.kind === "hidden" ? reasonId : undefined}
        onClick={onNavigate}
      >
        {visibility.kind === "hidden" ? `Reveal ${label}` : label}
      </button>
      {visibility.kind === "hidden" && <span id={reasonId} className="muted">{visibility.reason}</span>}
    </>
  );
}
