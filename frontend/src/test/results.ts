import { fireEvent, screen } from "@testing-library/react";

export function selectResultsTab(name: string) {
  if (!screen.queryByRole("tablist", { name: "Topology analysis tabs" })) {
    fireEvent.click(screen.getByRole("button", { name: "Topology analysis" }));
  }
  fireEvent.click(screen.getByRole("tab", { name }));
}
