import type { Page } from "@playwright/test";

export async function openResultsTab(page: Page, name: string) {
  const drawer = page.getByRole("button", { name: "Topology analysis", exact: true });
  if (await drawer.getAttribute("aria-expanded") === "false") await drawer.click();
  await page.getByRole("tab", { name, exact: true }).click();
}
