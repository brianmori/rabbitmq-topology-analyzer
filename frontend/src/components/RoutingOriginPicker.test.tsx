import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { topologyFixture } from "../test/api-fixtures";
import { RoutingOriginPicker } from "./RoutingOriginPicker";

it("limits suggestions while keeping exact and unnamed exchanges selectable", async () => {
  const user = userEvent.setup();
  const onSelect = vi.fn();
  const exchange = topologyFixture.nodes[0];
  const unnamed = topologyFixture.nodes[1];
  const exchanges = Array.from({ length: 25 }, (_, index) => ({
    ...exchange,
    id: `n1.exchange-${index}`,
    data: { ...exchange.data, name: `tenant.${index}.x` },
  }));
  const exact = { ...exchange, data: { ...exchange.data, name: "x" } };
  render(<RoutingOriginPicker exchanges={[...exchanges, exact, unnamed]} selected={undefined} onSelect={onSelect} />);
  await user.selectOptions(screen.getByLabelText("Origin virtual host"), "vhost:/orders");
  const input = screen.getByRole("combobox", { name: "Origin exchange" });
  await user.type(input, "x");

  const options = within(screen.getByRole("listbox", { name: "Matching exchanges" })).getAllByRole("option");
  expect(options).toHaveLength(20);
  expect(options[0]).toHaveTextContent(/^x$/);
  expect(screen.getByText("Showing 20 of 27 matches. Type more to narrow the list.")).toBeVisible();
  onSelect.mockClear();
  await user.keyboard("{Enter}");
  expect(onSelect).not.toHaveBeenCalled();
  expect(input).toHaveValue("x");
  expect(input).toHaveAttribute("aria-expanded", "true");
  await user.keyboard("{ArrowDown}{Enter}");
  expect(onSelect).toHaveBeenLastCalledWith(exact.id);

  await user.type(input, "DEFAULT");
  await user.click(screen.getByRole("option", { name: "(unnamed default exchange)" }));
  expect(onSelect).toHaveBeenLastCalledWith(unnamed.id);
});

it("finds a literal exchange name that matches the unnamed exchange label", async () => {
  const user = userEvent.setup();
  const onSelect = vi.fn();
  const unnamed = topologyFixture.nodes[1];
  const named = {
    ...topologyFixture.nodes[0],
    data: { ...topologyFixture.nodes[0].data, name: "(unnamed default exchange)" },
  };
  render(<RoutingOriginPicker exchanges={[unnamed, named]} selected={undefined} onSelect={onSelect} />);
  await user.selectOptions(screen.getByLabelText("Origin virtual host"), "vhost:/orders");
  await user.type(screen.getByRole("combobox", { name: "Origin exchange" }), named.data.name);

  const options = within(screen.getByRole("listbox")).getAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual([
    '"(unnamed default exchange)"', "(unnamed default exchange)",
  ]);
  await user.click(options[0]);
  expect(onSelect).toHaveBeenLastCalledWith(named.id);
});
