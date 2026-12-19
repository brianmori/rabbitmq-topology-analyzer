import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { QuorumFailureDomains } from "./QuorumFailureDomains";

it("applies exact assignments together and removes a cleared broker", async () => {
  const user = userEvent.setup();
  const onApply = vi.fn();
  render(<QuorumFailureDomains brokers={["rabbit@a", "rabbit@b"]}
    assignments={[{ broker: "rabbit@a", domain: "Zone A" }]} busy={false} onApply={onApply} />);
  await user.click(screen.getByText("Assign failure domains"));
  const apply = screen.getByRole("button", { name: "Apply failure domains" });
  const a = screen.getByRole("textbox", { name: "Failure domain for rabbit@a" });
  const b = screen.getByRole("textbox", { name: "Failure domain for rabbit@b" });
  expect(a).toHaveValue("Zone A");
  expect(apply).toHaveAttribute("aria-disabled", "true");
  await user.clear(a);
  await user.type(b, " Zone A ");
  expect(onApply).not.toHaveBeenCalled();
  await user.click(apply);
  expect(onApply).toHaveBeenCalledExactlyOnceWith([{ broker: "rabbit@b", domain: " Zone A " }]);
  expect(apply).toHaveFocus();
});
