import { openResultsTab } from "./results-support.js";
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import type { CycleDetail, CycleRunResponse, TopologyFindingsPage, TopologyResponse } from "../src/types/topology.js";
import { completedLayoutGeneration } from "./layout-support.js";

const cyclicDefinitions = resolve(import.meta.dirname, "fixtures/static/cycle.definitions.json");

declare global {
  interface Window {
    heldLayoutReply?: { deliver: () => void; terminated: boolean };
  }
}

test.use({
  launchOptions: {
    args: ["--host-resolver-rules=MAP topology.test 127.0.0.1", "--no-proxy-server"],
  },
});

async function layoutReady(page: Page) {
  await page.waitForFunction(() => {
    const canvas = document.querySelector(".topology-canvas");
    const generation = canvas?.getAttribute("data-layout-generation");
    return generation && generation !== "0" && generation === canvas?.getAttribute("data-layout-completed-generation");
  });
}

async function expectLegendMatchesDrawing(page: Page) {
  for (const kind of ["binding", "dead_letter", "alternate_exchange", "shovel"]) {
    const actual = page.locator(`.topology-canvas .topology-edge--${kind}`).first();
    if (await actual.count() === 0) continue;
    const sample = page.locator(`.legend-edge[data-relationship="${kind}"] path`);
    for (const property of ["stroke-dasharray", "stroke-linecap"]) {
      await expect.poll(async () => {
        const [legend, drawing] = await Promise.all([sample, actual].map((locator) =>
          locator.evaluate((element, property) => getComputedStyle(element).getPropertyValue(property), property)));
        return legend === drawing;
      }).toBe(true);
    }
  }
}

function isApiResponse(response: Response, method: string, pathname: string): boolean {
  return response.request().method() === method && new URL(response.url()).pathname === pathname;
}

async function textContrast(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    function luminance(color: string) {
      const channels = color.match(/\d+/g)!.slice(0, 3).map((channel) => Number(channel) / 255);
      return channels.map((channel) => channel <= 0.04045
        ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
        .reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
    }
    let surface = element;
    while (surface.parentElement && getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)") {
      surface = surface.parentElement;
    }
    const text = luminance(getComputedStyle(element).color);
    const background = luminance(getComputedStyle(surface).backgroundColor);
    return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
  });
}

function horizontalGraphCenterOffset(card: Element): number {
  const resource = card.getBoundingClientRect();
  const graph = card.closest(".topology-canvas")!.getBoundingClientRect();
  return Math.abs(resource.left + resource.width / 2 - graph.left - graph.width / 2);
}

async function expectGrantRowsToFit(grant: Locator) {
  const rows = grant.locator(":scope > div");
  await expect(rows.first()).toBeVisible();
  const clipped = await rows.evaluateAll((rows) => rows.flatMap((row) => {
    const bounds = row.getBoundingClientRect();
    return Array.from(row.querySelectorAll("dd > *")).filter((value) => {
      const rect = value.getBoundingClientRect();
      return rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1 || rect.right > bounds.right + 1;
    }).map((value) => ({ field: row.querySelector("dt")?.textContent, value: value.textContent }));
  }));
  expect(clipped).toEqual([]);
}

test("uploads an empty routing graph and inspects private users and permissions by principal", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const name = "Broker Admin / +";
  const user = (name: string, tags: string[] = []) => ({
    name, tags, password_hash: "test-private-hash-marker", hashing_algorithm: "rabbit_password_hashing_sha256",
  });
  const pattern = "^<b>orders</b>.*$";
  const longPattern = `^  ${"orders.".repeat(18)}queue$`;
  const serviceNames = Array.from({ length: 19 }, (_, index) => `service-${String(index).padStart(2, "0")}`);
  const definitions = {
    vhosts: [{ name: "/orders" },
      ...Array.from({ length: 21 }, (_, index) => ({ name: `/empty-${String(index).padStart(2, "0")}` }))],
    users: [user(name, ["management"]), user("z-no-grants"), ...serviceNames.map((service) => user(service))],
    permissions: [
      { user: name, vhost: "/orders", configure: longPattern, write: pattern, read: ".*" },
      { user: "grant-only", vhost: "/orders", configure: "^$", write: "^$", read: "" },
      ...serviceNames.map((service) => ({ user: service, vhost: "/orders", configure: "^$", write: "^$", read: "^$" })),
    ],
    topic_permissions: [{ user: name, vhost: "/orders", exchange: "events", write: "^created$", read: ".*" }],
  };
  const file = (capture: object) => ({
    name: "principals.definitions.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(capture)),
  });

  await page.goto("/");
  const open = page.getByRole("button", { name: "Users and permissions", exact: true });
  const report = page.getByRole("dialog", { name: "Users and permissions" });
  await page.getByRole("combobox", { name: "Capture", exact: true }).selectOption("static:service-accounts");
  await open.press("Enter");
  await report.getByRole("button", { name: "svc/billing+report", exact: true }).press("Enter");
  await expect(report.getByText(String.raw`^billing\.report\.requested$`, { exact: true })).toBeVisible();
  await report.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Manage captures" }).click();
  const upload = page.getByRole("dialog", { name: "Manage captures" });
  await upload.getByLabel("Analysis ID").fill("private-principals");
  await upload.getByLabel("Definitions export").setInputFiles(file(definitions));
  const uploaded = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/definitions/upload"));
  await upload.getByRole("button", { name: "Upload capture" }).press("Enter");
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  expect((await uploadResponse.json()).analysis.cluster.nodeCount).toBe(0);
  await expect(upload.getByText("Uploaded private-principals.")).toBeVisible();
  await upload.getByRole("button", { name: "Close" }).press("Enter");
  await expect(page.locator(".canvas-empty")).toContainText("Nothing to display");

  await open.press("Enter");
  const search = report.getByLabel("Search principals");
  const detail = report.getByRole("region", { name: "Principal detail" });
  await expect(search).toBeFocused();
  const resultCount = report.getByRole("region", { name: "By principal" }).getByRole("status");
  await expect(resultCount).toHaveText("Principals 1–20 of 22");
  const lastOnFirstPage = report.getByRole("button", { name: "service-17", exact: true });
  await lastOnFirstPage.click();
  await expect(detail.getByRole("heading", { name: "service-17", exact: true })).toBeInViewport();
  await expect(detail.getByText("No management tags")).toBeInViewport();
  expect(await textContrast(lastOnFirstPage)).toBeGreaterThanOrEqual(4.5);

  await report.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(resultCount).toHaveText("Principals 21–22 of 22");
  await expect(report.getByRole("button", { name: "Next", exact: true })).toBeFocused();
  await report.getByRole("button", { name: "z-no-grants", exact: true }).press("Enter");
  await expect(detail.getByText("No management tags")).toBeVisible();
  await expect(detail.getByText("0 captured grants", { exact: true })).toHaveCount(2);

  await search.fill("BROKER");
  const searchRead = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/topology/principals"));
  await search.press("Enter");
  const searchResponse = await searchRead;
  expect(new URL(searchResponse.url()).search).toBe("");
  expect(searchResponse.request().postDataJSON()).toMatchObject({ source: "session", search: "BROKER" });
  await expect(resultCount).toHaveText("Principals 1–1 of 1");
  const detailRead = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/topology/principals/detail"));
  await report.getByRole("button", { name, exact: true }).press("Enter");
  const detailResponse = await detailRead;
  expect(new URL(detailResponse.url()).search).toBe("");
  expect(detailResponse.request().postDataJSON()).toMatchObject({ source: "session", name });
  await expect(detail.getByText("management", { exact: true })).toBeVisible();
  const ordinary = detail.getByRole("region", { name: "Ordinary permissions" });
  await expect(ordinary.getByText("/orders", { exact: true })).toBeVisible();
  await expect(ordinary.locator("code").filter({ hasText: pattern })).toHaveText(pattern);
  await expect(ordinary.locator("b")).toHaveCount(0);
  await expect(ordinary.getByText("Literal wildcard")).toHaveCount(1);
  expect(await ordinary.locator("dl").getByText(longPattern, { exact: true }).textContent()).toBe(longPattern);
  await expectGrantRowsToFit(ordinary.locator("dl"));
  const topic = detail.getByRole("region", { name: "Topic permissions" });
  await expect(topic.getByText("events", { exact: true })).toBeVisible();
  await expect(topic.getByText("^created$", { exact: true })).toBeVisible();
  await expectGrantRowsToFit(topic.locator("dl"));

  await search.fill("GRANT-ONLY");
  await search.press("Enter");
  const grantOnly = report.getByRole("button", { name: "grant-only", exact: true });
  await grantOnly.press("Enter");
  await expect(detail.getByText("Unavailable or conflicting tag evidence")).toBeVisible();
  await expect(ordinary.getByText("Empty pattern")).toBeVisible();

  await report.getByRole("button", { name: "By vhost", exact: true }).press("Enter");
  const vhosts = report.getByRole("region", { name: "By vhost" });
  await expect(vhosts.getByRole("status")).toHaveText("Vhosts 1–20 of 22");
  await vhosts.getByRole("button", { name: "Next" }).press("Enter");
  await expect(vhosts.getByRole("status")).toHaveText("Vhosts 21–22 of 22");
  const vhostDetail = report.getByRole("region", { name: "Vhost detail" });
  const vhostTopic = vhostDetail.getByRole("region", { name: "Topic permissions" });
  const vhostOrdinary = vhostDetail.getByRole("region", { name: "Ordinary permissions" });
  await vhosts.getByRole("button", { name: "/empty-20", exact: true }).press("Enter");
  await expect(vhostTopic.getByText("0 captured grants", { exact: true })).toBeVisible();
  await vhosts.getByRole("button", { name: "/orders", exact: true }).press("Enter");
  const grantOnlyFromVhost = vhostOrdinary.getByRole("button", { name: "grant-only", exact: true });
  await expect(vhostOrdinary.getByText("Empty pattern", { exact: true })).toBeVisible();
  const brokerGrant = vhostOrdinary.locator("dl").filter({ has: page.getByRole("button", { name, exact: true }) });
  await expectGrantRowsToFit(brokerGrant);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectGrantRowsToFit(brokerGrant);
  await expectGrantRowsToFit(vhostTopic.locator("dl"));
  expect(await vhostDetail.evaluate((detail) => detail.scrollWidth - detail.clientWidth)).toBe(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await grantOnlyFromVhost.press("Enter");
  await expect(detail.getByRole("heading", { name: "grant-only", exact: true })).toBeVisible();
  await expect(detail.getByText("Unavailable or conflicting tag evidence")).toBeVisible();
  await report.getByRole("button", { name: "Back to vhost" }).press("Enter");
  await expect(vhosts.getByRole("status")).toHaveText("Vhosts 21–22 of 22");
  await expect(grantOnlyFromVhost).toBeFocused();

  const grantPageStatus = vhostOrdinary.getByRole("status");
  const grantDetailsPath = "**/api/topology/vhost-permissions/detail";
  let resumeGrantPage: (() => void) | undefined;
  const nextGrantPage = new Promise<void>((resolvePage) => { resumeGrantPage = resolvePage; });
  await page.route(grantDetailsPath, async (route) => {
    if (route.request().postDataJSON().permissionOffset === 20) await nextGrantPage;
    await route.continue();
  });
  try {
    await expect(grantPageStatus).toHaveText("Grants 1–20 of 21");
    await vhostOrdinary.getByRole("button", { name: "Next", exact: true }).press("Enter");
    await expect(grantPageStatus).toHaveText("Loading grants…");
    await expect(grantOnlyFromVhost).toBeDisabled();
    await expect(vhostTopic.getByRole("button", { name, exact: true })).toBeDisabled();
  } finally {
    resumeGrantPage?.();
  }
  await expect(grantPageStatus).toHaveText("Grants 21–21 of 21");
  await page.unroute(grantDetailsPath);
  const lastGrant = vhostOrdinary.getByRole("button", { name: "service-18", exact: true });
  await lastGrant.press("Enter");
  await expect(detail.getByRole("heading", { name: "service-18", exact: true })).toBeVisible();
  await report.getByRole("button", { name: "Back to vhost" }).press("Enter");
  await expect(grantPageStatus).toHaveText("Grants 21–21 of 21");
  await expect(lastGrant).toBeFocused();
  await report.getByRole("button", { name: "By principal", exact: true }).press("Enter");
  await expect(report.getByRole("button", { name: "Back to vhost" })).toHaveCount(0);

  const replacement = await page.request.post("/api/definitions/upload", {
    headers: { "X-Session-Token": (await uploadResponse.request().headerValue("X-Session-Token"))! },
    multipart: {
      analysis_id: "private-principals",
      definitions_file: file({ vhosts: definitions.vhosts, users: [user(name)], permissions: [] }),
    },
  });
  expect(replacement.status()).toBe(200);
  await grantOnly.press("Enter");
  await expect(report.getByRole("alert")).toHaveText("The selected snapshot revision is no longer current.");
  await expect(report.getByText("Unavailable or conflicting tag evidence")).toHaveCount(0);
  await report.getByRole("button", { name: "Refresh capture" }).press("Enter");
  await expect(report).toHaveCount(0);
  await open.press("Enter");
  await report.getByRole("button", { name, exact: true }).press("Enter");
  await expect(topic.getByText("Not captured", { exact: true })).toBeVisible();
  await expect(ordinary.getByText("0 captured grants", { exact: true })).toBeVisible();
  await report.getByRole("button", { name: "By vhost", exact: true }).press("Enter");
  const vhostSearch = vhosts.getByRole("searchbox", { name: "Search vhosts" });
  await vhostSearch.fill("/orders");
  await vhostSearch.press("Enter");
  await vhosts.getByRole("button", { name: "/orders", exact: true }).press("Enter");
  await expect(vhostTopic.getByText("Not captured", { exact: true })).toBeVisible();
  await expect(vhostOrdinary.getByText("0 captured grants", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(report).toHaveCount(0);
  await expect(open).toBeFocused();
});

test("filters principals before paging and inspects distinct conflicting grant candidates", async ({ page }) => {
  const sharedVhost = "/orders";
  const conflictName = "conflict / +";
  const marker = "fixture-exposure-private-hash";
  const grant = (name: string, read: string) => ({
    user: name, vhost: sharedVhost, configure: "^$", write: "^$", read,
  });
  const confirmed = Array.from({ length: 21 }, (_, index) => `service-${String(index).padStart(2, "0")}`);
  const conflict = grant(conflictName, ".*");
  const definitions = {
    vhosts: [{ name: sharedVhost }],
    users: [{ name: conflictName, tags: [], password_hash: marker, hashing_algorithm: "rabbit_password_hashing_sha256" }],
    permissions: [
      grant("anchored", "^.*$"), conflict, conflict,
      ...Array.from({ length: 20 }, (_, index) => grant(conflictName, `^candidate-${String(index).padStart(2, "0")}$`)),
      ...confirmed.map((name) => grant(name, ".*")),
    ],
  };
  const captureFile = (value: object) => ({
    name: "exposure.definitions.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)),
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures" }).press("Enter");
  const upload = page.getByRole("dialog", { name: "Manage captures" });
  await upload.getByLabel("Analysis ID").fill("permission-exposure");
  await upload.getByLabel("Definitions export").setInputFiles(captureFile(definitions));
  const uploaded = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/definitions/upload"));
  await upload.getByRole("button", { name: "Upload capture" }).press("Enter");
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  await expect(upload.getByText("Uploaded permission-exposure.")).toBeVisible();
  await upload.getByRole("button", { name: "Close" }).press("Enter");
  await expect(page.locator(".canvas-empty")).toContainText("Nothing to display");

  await page.getByRole("button", { name: "Users and permissions" }).press("Enter");
  const report = page.getByRole("dialog", { name: "Users and permissions" });
  const chooser = report.getByRole("region", { name: "By principal" });
  const search = chooser.getByRole("searchbox", { name: "Search principals" });
  const wildcards = chooser.getByRole("checkbox", { name: "Confirmed literal wildcards" });
  await wildcards.press("Space");
  await expect(chooser.getByRole("status")).toHaveText("Principals 1–20 of 21");
  await expect(chooser.getByRole("button", { name: "anchored" })).toHaveCount(0);
  await expect(chooser.getByRole("button", { name: conflictName })).toHaveCount(0);
  const nextPrincipal = chooser.getByRole("button", { name: "Next" });
  await nextPrincipal.press("Enter");
  await expect(nextPrincipal).toBeFocused();
  await expect(chooser.getByRole("status")).toHaveText("Principals 21–21 of 21");
  await search.fill("SERVICE-20");
  await search.press("Enter");
  await expect(chooser.getByRole("status")).toHaveText("Principals 1–1 of 1");
  await expect(wildcards).toBeChecked();

  await search.fill("");
  await search.press("Enter");
  await wildcards.press("Space");
  await chooser.getByRole("checkbox", { name: "Conflicting declarations" }).press("Space");
  await expect(chooser.getByRole("status")).toHaveText("Principals 1–1 of 1");
  await chooser.getByRole("button", { name: conflictName, exact: true }).press("Enter");
  const detail = report.getByRole("region", { name: "Principal detail" });
  const summary = detail.getByRole("region", { name: "Permission exposure" });
  const ordinary = detail.getByRole("region", { name: "Ordinary permissions" });
  await expect(ordinary.getByRole("status")).toHaveText(/Grants 1–20 of /);
  await ordinary.getByRole("button", { name: "Next" }).press("Enter");
  await expect(ordinary.getByRole("status")).toHaveText(/Grants 21–/);
  await expect(ordinary.locator("dl")).toHaveCount(2);
  await expect(summary.getByRole("button", { name: /^Confirmed .* wildcard fields/ })).toHaveCount(0);
  const count = summary.getByRole("button", { name: "Conflicting grant identities (1)" });
  const exposureRead = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/topology/principals/exposure"));
  await count.press("Enter");
  const response = await exposureRead;
  expect(response.status()).toBe(200);
  expect(await response.text()).not.toContain(marker);
  expect(new URL(response.url()).search).toBe("");
  expect(response.request().postDataJSON()).toMatchObject({ name: conflictName, kind: "conflicts", offset: 0 });
  const conflicts = summary.getByRole("region", { name: "Conflicting grant identities", exact: true });
  await expect(conflicts.getByRole("status")).toHaveText("Candidates 1–20 of 21");
  const first = conflicts.getByRole("listitem").first();
  await expect(first.getByText("Candidate 1 of 21")).toBeVisible();
  await first.getByText("View candidate patterns").press("Enter");
  await expect(first.getByText("Literal wildcard")).toBeVisible();
  const nextCandidate = conflicts.getByRole("button", { name: "Next" });
  await nextCandidate.press("Enter");
  await expect(nextCandidate).toBeFocused();
  await expect(conflicts.getByRole("status")).toHaveText("Candidates 21–21 of 21");

  const replacement = await page.request.post("/api/definitions/upload", {
    headers: { "X-Session-Token": (await uploadResponse.request().headerValue("X-Session-Token"))! },
    multipart: {
      analysis_id: "permission-exposure",
      definitions_file: captureFile({ ...definitions, permissions: [] }),
    },
  });
  expect(replacement.status()).toBe(200);
  await conflicts.getByRole("button", { name: "Previous" }).press("Enter");
  await expect(report.getByRole("alert")).toHaveText("The selected snapshot revision is no longer current.");
  await expect(report.getByRole("button", { name: "Refresh capture" })).toBeFocused();
});

test("compares offline captures and pages changes without switching the workbench", async ({ page }) => {
  const before = await readFile(resolve(import.meta.dirname, "fixtures/static/routing-fanout.definitions.json"));
  const after = JSON.parse(before.toString());
  after.bindings = after.bindings.filter((row: { source: string; destination: string }) =>
    row.source !== "publish" || row.destination !== "B");
  for (let index = 0; index < 21; index++) {
    after.queues.push({ ...after.queues[0], name: `added-${String(index).padStart(2, "0")}` });
  }

  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture", exact: true });
  await capture.selectOption("static:routing-fanout");
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  await expect(dialog.getByLabel("Before definitions export")).toBeFocused();
  await dialog.getByLabel("Before definitions export").setInputFiles({
    name: "before.json", mimeType: "application/json", buffer: before,
  });
  await dialog.getByLabel("After definitions export").setInputFiles({
    name: "after.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(after)),
  });
  await dialog.getByRole("checkbox", { name: "Check a routing expectation" }).check();
  await dialog.getByLabel("Origin exchange").fill("publish");
  await dialog.getByRole("button", { name: "Add queue", exact: true }).press("Enter");
  await expect(dialog.getByLabel("Queue name")).toBeFocused();
  await dialog.getByLabel("Queue name").fill("B");
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");

  const results = dialog.getByRole("region", { name: "Comparison results" });
  await expect(results.getByText("Before: satisfied", { exact: true })).toBeVisible();
  await expect(results.getByText("After: violated", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Before definitions export")).toBeHidden();
  await expect(results.getByRole("listitem")).toContainText("Removed binding: exchange “publish” in / → queue “B” in /");
  await results.getByLabel("Result category").selectOption("queues");
  await expect(results.getByRole("status")).toHaveText("Rows 1–20 of 21");
  await results.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(results.getByRole("status")).toHaveText("Row 21 of 21");
  await expect(results.getByRole("listitem")).toContainText("added-20");
  await results.getByLabel("Result category").selectOption("policy_selections");
  await expect(results.getByText(/Both captures: The queue and exchange observation files were omitted/)).toBeVisible();
  await results.getByRole("listitem").last().scrollIntoViewIfNeeded();
  await expect(dialog.getByRole("button", { name: "Close" })).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(capture).toHaveValue("static:routing-fanout");
});

test("compares private principal grants, wildcard edits and cluster tags against both topic section states", async ({ page }) => {
  const before = JSON.parse(await readFile(resolve(import.meta.dirname, "fixtures/static/service-accounts.definitions.json"), "utf8"));
  const account = before.users[0].name as string;
  const capturedHash = Buffer.from(Uint8Array.from({ length: 36 }, (_, index) => index)).toString("base64");
  before.users[0].password_hash = capturedHash;
  before.global_parameters = [{ name: "internal_cluster_id", value: "service-comparison" }];
  before.permissions[0].write = "^events$";
  before.permissions.push({ ...before.permissions[0] });
  for (const write of [".*", "^.*$"]) {
    before.permissions.push({ ...before.permissions[0], vhost: "/billing-idle", write });
  }
  const after = structuredClone(before);
  after.permissions.splice(1, 1);
  after.permissions[0].write = ".*";
  after.permissions[0].configure = `^prefix-${capturedHash}$`;
  after.users[0].tags.push("management");
  for (let index = 0; index < 20; index++) {
    const name = `account-${String(index).padStart(2, "0")}`;
    const user = { ...before.users[0], name, tags: [] };
    before.users.push(user);
    after.users.push(index === 0 ? { ...user, tags: ["monitoring"] } : user);
    if (index > 0) after.permissions.push({ ...after.permissions[0], user: name });
  }
  delete after.topic_permissions;
  const file = (name: string, capture: object) => ({
    name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(capture)),
  });

  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture", exact: true });
  await capture.selectOption("static:routing-fanout");
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const originalTransform = await viewport.evaluate((element) => element.style.transform);
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  const results = dialog.getByRole("region", { name: "Comparison results" });
  const category = results.getByLabel("Result category");
  await dialog.getByLabel("Before definitions export").setInputFiles(file("before.json", before));
  await dialog.getByLabel("After definitions export").setInputFiles(file("omitted.json", after));
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
  await category.selectOption("principals");
  await expect(results.getByRole("status")).toHaveText("Rows 1–20 of 21");
  await expect(results.getByText(/After: The definitions export is missing the topic permissions section/)).toBeVisible();
  const conflictNotice = /The export gives conflicting declarations for the same identity/;
  await expect(results.getByText(conflictNotice)).toBeVisible();
  await results.getByRole("button", { name: "Inspect changes for account-00" }).press("Enter");
  const tagOnly = dialog.getByRole("region", { name: "account-00", exact: true });
  await tagOnly.getByLabel("Principal evidence").selectOption("ordinary");
  await expect(tagOnly.getByRole("status")).toHaveText("No grant differences found.");
  await expect(tagOnly.getByText(conflictNotice)).toHaveCount(0);
  await tagOnly.getByRole("button", { name: "Back to principals" }).press("Enter");
  const next = results.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(next).toBeFocused();
  await expect(results.getByRole("status")).toHaveText("Row 21 of 21");
  const inspect = results.getByRole("button", { name: `Inspect changes for ${account}` });
  const isAccountPage = (url: URL) => /\/capture-comparisons\/[^/]+\/principals\/20$/.test(url.pathname);
  await page.route(isAccountPage, (route) => route.fulfill({ status: 503 }), { times: 1 });
  const evidenceResponse = page.waitForResponse((response) =>
    response.status() === 200 && response.request().method() === "GET" && isAccountPage(new URL(response.url())),
  );
  await inspect.press("Enter");
  const detail = dialog.getByRole("region", { name: account, exact: true });
  await expect(detail.getByRole("heading", { name: account })).toBeFocused();
  await detail.getByRole("button", { name: "Retry page" }).press("Enter");
  await expect(detail.getByRole("heading", { name: account })).toBeFocused();
  await expect(detail.getByText("^events$", { exact: true })).toBeVisible();
  await expect(detail.getByText("Pattern text omitted", { exact: true })).toBeVisible();
  await expect(detail.getByText(/Entered literal wildcard/)).toBeVisible();
  await expect(detail.getByText("Conflicting grant declarations", { exact: true })).toBeVisible();
  await expect(detail.getByText("Before candidate 1 of 2")).toBeVisible();
  const evidence = await evidenceResponse;
  expect(evidence.status()).toBe(200);
  expect(evidence.url()).not.toContain(encodeURIComponent(account));
  expect([...new URL(evidence.url()).searchParams.keys()]).toEqual(["kind", "offset"]);
  expect(await evidence.text()).not.toContain(capturedHash);
  const denied = await page.request.get(evidence.url(), { headers: { "X-Session-Token": crypto.randomUUID() } });
  expect(denied.status()).toBe(404);

  const kind = detail.getByLabel("Principal evidence");
  await kind.selectOption("management_tags");
  await expect(detail.getByText("Management tags apply at cluster scope.")).toBeVisible();
  await expect(detail.getByText("Tag added · management")).toBeVisible();
  await expect(detail.locator(".comparison-changes")).not.toContainText("/billing");
  await kind.selectOption("topic");
  await expect(detail.getByRole("status")).toHaveText("No grant differences could be confirmed.");
  await detail.getByRole("button", { name: "Back to principals" }).press("Enter");
  await expect(inspect).toBeFocused();
  await expect(results.getByRole("status")).toHaveText("Row 21 of 21");

  await dialog.getByRole("button", { name: "Edit inputs" }).press("Enter");
  await dialog.getByLabel("After definitions export").setInputFiles(file("empty.json", { ...after, topic_permissions: [] }));
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
  await category.selectOption("principals");
  await expect(results.getByRole("status")).toHaveText("Rows 1–20 of 21");
  await results.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await inspect.press("Enter");
  await kind.selectOption("topic");
  await expect(detail.getByText("Grant removed", { exact: true })).toBeVisible();
  await expect(detail.getByText("billing.events", { exact: true })).toBeVisible();
  await expect(detail.getByText(/Left literal wildcard/)).toBeVisible();
  await expect(detail.getByText(/missing the topic permissions section/)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(capture).toHaveValue("static:routing-fanout");
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(originalTransform);
});

test("compares virtual host capacity with exact values, keyboard paging, and missing evidence", async ({ page }) => {
  const fixture = JSON.parse(await readFile(resolve(import.meta.dirname, "fixtures/static/queue-limits.definitions.json"), "utf8"));
  const otherVhosts = Array.from({ length: 20 }, (_, index) => `/z-${String(index).padStart(2, "0")}`);
  const cap = (vhost: string, queues: number | string) => ({
    vhost, component: "vhost-limits", name: "limits", value: { "max-queues": queues, "max-connections": -1 },
  });
  const before = {
    ...fixture,
    vhosts: ["/payments", ...otherVhosts].map((name) => ({ name })),
    queues: fixture.queues.filter(({ vhost }: { vhost: string }) => vhost === "/payments"),
    parameters: [cap("/payments", 5), ...otherVhosts.map((vhost) => cap(vhost, 0))],
  };
  const after = {
    ...before,
    parameters: [cap("/payments", 1), ...otherVhosts.map((vhost) => cap(vhost, "EXACT_CAP"))],
  };
  const file = (name: string, definitions: object) => ({
    name, mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(definitions).replaceAll('"EXACT_CAP"', "9007199254740995")),
  });

  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture", exact: true });
  await capture.selectOption("static:routing-fanout");
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const originalTransform = await viewport.evaluate((element) => element.style.transform);
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  const result = dialog.getByRole("region", { name: "Comparison results" });
  const category = result.getByLabel("Result category");
  await dialog.getByLabel("Before definitions export").setInputFiles(file("before.json", before));
  await dialog.getByLabel("After definitions export").setInputFiles(file("after.json", after));
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
  await category.selectOption("vhost_capacity");
  await expect(result.getByText(/counts describe captured declarations, including streams/)).toBeVisible();
  await expect(result.getByRole("status")).toHaveText("Rows 1–20 of 21");

  const paymentsRow = result.getByRole("listitem").filter({ hasText: "Virtual host /payments" });
  const payments = paymentsRow.locator("summary");
  await payments.press("Enter");
  await expect(payments).toBeFocused();
  const evidence = result.getByRole("table", { name: "Virtual host /payments capacity" });
  await expect(evidence.getByRole("cell", { name: "2", exact: true })).toHaveCount(2);
  await expect(evidence.getByRole("cell", { name: "+3" })).toBeVisible();
  await expect(evidence.getByRole("cell", { name: "−1" })).toBeVisible();
  await expect(evidence.getByRole("cell", { name: "Unlimited (-1)" })).toHaveCount(2);

  const next = result.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(next).toBeFocused();
  await expect(result.getByRole("status")).toHaveText("Row 21 of 21");
  await result.locator("summary").filter({ hasText: "Virtual host /z-19" }).press("Enter");
  const exact = result.getByRole("table", { name: "Virtual host /z-19 capacity" });
  await expect(exact.getByRole("cell", { name: "Capped (9007199254740995)" })).toBeVisible();
  await expect(exact.getByRole("cell", { name: "+9007199254740995" })).toBeVisible();
  await expect(exact.getByRole("cell", { name: "Blocked (0)" })).toBeVisible();

  await dialog.getByRole("button", { name: "Edit inputs" }).press("Enter");
  await dialog.getByLabel("After definitions export").setInputFiles(file("omitted.json", { ...after, queues: undefined }));
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
  await category.selectOption("vhost_capacity");
  await expect(result.getByText(/After: The definitions export is missing the queues section/)).toBeVisible();
  await payments.press("Enter");
  await expect(evidence.getByRole("cell", { name: "Not captured" })).toBeVisible();
  await expect(evidence.getByRole("cell", { name: "Capped (1)" })).toBeVisible();
  await expect(paymentsRow.getByText("Confirmed changes · Maximum queues")).toBeVisible();
  await expect(paymentsRow.getByText("Comparison unavailable · Captured queue count")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(capture).toHaveValue("static:routing-fanout");
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(originalTransform);
});

test("compares an effective quorum delivery ceiling with the same selected policy", async ({ page }) => {
  const fixtures = resolve(import.meta.dirname, "fixtures/static");
  const definitions = await readFile(resolve(fixtures, "quorum-policy.definitions.json"), "utf8");
  await page.route("**/api/analyses", (route) => route.fulfill({ json: { static: [], session: [] } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
  await page.getByRole("button", { name: "Compare captures", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  for (const [side, limit] of [["Before", 5], ["After", -1]] as const) {
    const capture = JSON.parse(definitions);
    capture.policies[0].definition["delivery-limit"] = limit;
    await dialog.getByLabel(`${side} definitions export`).setInputFiles({
      name: `${side}.json`, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(capture)),
    });
    await dialog.getByRole("group", { name: side, exact: true }).getByText("Optional observations and hosts").press("Enter");
    await dialog.getByLabel(`${side} queue observations`).setInputFiles(resolve(fixtures, "quorum-policy.queues.json"));
    await dialog.getByLabel(`${side} exchange observations`).setInputFiles(resolve(fixtures, "quorum-resilience.exchanges.json"));
  }
  await dialog.getByRole("checkbox", { name: "Check policy", exact: true }).check();
  await dialog.getByLabel("Virtual host for policy check").fill("/payments");
  await dialog.getByLabel("Queue to check").fill("orders");
  await dialog.getByRole("checkbox", { name: "Require regular policy" }).check();
  await dialog.getByLabel("Regular policy name").fill("budget");
  await dialog.getByRole("checkbox", { name: "Check effective delivery limit" }).check();
  const ceiling = dialog.getByLabel("Maximum deliveries");
  await ceiling.fill("5");
  await dialog.getByRole("checkbox", { name: "Check consumer acknowledgement timeout" }).check();
  await dialog.getByLabel("Maximum acknowledgement timeout (ms)").fill("120000");
  await dialog.getByRole("checkbox", { name: "Check effective dead-letter strategy" }).check();
  await dialog.getByLabel("Expected dead-letter strategy").selectOption("at-most-once");
  await expect(dialog.getByText("4 of 4 conditions selected")).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Check effective delayed retry type" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
  const before = dialog.getByRole("region", { name: "Before policy check" });
  const after = dialog.getByRole("region", { name: "After policy check" });
  await expect(before.getByRole("heading")).toHaveText(/overall verdict · satisfied/);
  await expect(after.getByRole("heading")).toHaveText(/overall verdict · violated/);
  await expect(after.getByText(/Selects regular policy “budget”/).locator("..")).toContainText("satisfied");
  await expect(after.getByText("Effective delivery limit · Unlimited (-1)")).toBeVisible();
  await expect(after.getByText("Consumer acknowledgement timeout · 120000 ms", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Edit inputs" }).press("Enter");
  await expect(ceiling).toHaveValue("5");
  await expect(dialog.getByLabel("Expected dead-letter strategy")).toHaveValue("at-most-once");
  await dialog.getByRole("checkbox", { name: "Check effective dead-letter strategy" }).uncheck();
  await expect(dialog.getByRole("checkbox", { name: "Check effective delayed retry type" })).toBeEnabled();
});

test("compares queue policy with no selected capture and combines it with a routing expectation", async ({ page }) => {
  const fixtures = resolve(import.meta.dirname, "fixtures/static");
  const [definitions, queues, exchanges] = await Promise.all([
    readFile(resolve(fixtures, "policy-inventory.definitions.json"), "utf8"),
    readFile(resolve(fixtures, "policy-inventory.queues.json")),
    readFile(resolve(fixtures, "policy-inventory.exchanges.json")),
  ]);
  const captureWithLimit = (limit: number) => {
    const capture = JSON.parse(definitions);
    capture.policies[1].definition["max-length-bytes"] = limit;
    capture.queues[0].arguments["x-dead-letter-exchange"] = "";
    capture.bindings.push({ source: "events", vhost: "/east", destination: "events",
      destination_type: "queue", routing_key: "events", arguments: {} });
    return Buffer.from(JSON.stringify(capture));
  };

  // Only the catalogue is empty for this journey. The browser submits and pages real FastAPI comparison results.
  await page.route("**/api/analyses", (route) => route.fulfill({ json: { static: [], session: [] } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  const file = (name: string, buffer: Buffer) => ({ name, mimeType: "application/json", buffer });
  for (const [side, limit] of [["Before", 2048], ["After", 8192]] as const) {
    await dialog.getByLabel(`${side} definitions export`).setInputFiles(file(`${side}.json`, captureWithLimit(limit)));
    await dialog.getByRole("group", { name: side, exact: true })
      .getByText("Optional observations and hosts", { exact: true }).press("Enter");
    await dialog.getByLabel(`${side} queue observations`).setInputFiles(file("queues.json", queues));
    await dialog.getByLabel(`${side} exchange observations`).setInputFiles(file("exchanges.json", exchanges));
  }

  const includePolicy = dialog.getByRole("checkbox", { name: "Check policy", exact: true });
  await includePolicy.press("Space");
  const vhost = dialog.getByRole("textbox", { name: "Virtual host for policy check" });
  const queue = dialog.getByRole("textbox", { name: "Queue to check" });
  await vhost.fill("/east");
  await queue.fill("events");
  const run = dialog.getByRole("button", { name: "Run comparison" });
  await run.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText("Select and complete at least one policy condition.");
  const selectRegular = dialog.getByRole("checkbox", { name: "Require regular policy" });
  await expect(selectRegular).toBeFocused();
  await selectRegular.press("Space");
  const policyName = dialog.getByRole("textbox", { name: "Regular policy name" });
  await policyName.fill("shared");
  await dialog.getByRole("checkbox", { name: "Check effective byte limit" }).check();
  const maximum = dialog.getByRole("textbox", { name: "Maximum bytes" });
  await maximum.fill("4096");
  const includeExchange = dialog.getByRole("checkbox", { name: "Check configured dead-letter exchange" });
  await includeExchange.check();
  await run.press("Enter");

  const policy = dialog.getByRole("region", { name: "Policy check", exact: true });
  const before = policy.getByRole("region", { name: "Before policy check" });
  const after = policy.getByRole("region", { name: "After policy check" });
  await expect(before.getByRole("heading")).toHaveText(/overall verdict · satisfied/);
  await expect(after.getByRole("heading")).toHaveText(/overall verdict · violated/);
  await expect(before.getByText("Regular policy (shared) · 2048")).toBeVisible();
  await expect(after.getByText("Regular policy (shared) · 8192")).toBeVisible();
  await expect(after.getByText(/Configured dead-letter exchange is .*default exchange/)).toBeVisible();
  await expect(policy.getByText(/Target presence and message delivery are separate/)).toBeVisible();
  const routing = dialog.getByRole("region", { name: "Routing expectation" });
  await expect(routing).toHaveCount(0);

  const edit = dialog.getByRole("button", { name: "Edit inputs" });
  await edit.press("Enter");
  await expect(includePolicy).toBeChecked();
  await expect(vhost).toHaveValue("/east");
  await expect(queue).toHaveValue("events");
  await expect(policyName).toHaveValue("shared");
  await expect(maximum).toHaveValue("4096");
  await expect(includeExchange).toBeChecked();
  await expect(dialog.getByRole("textbox", { name: "Dead-letter exchange name" })).toHaveValue("");
  await maximum.fill("9007199254740993");
  await dialog.getByRole("checkbox", { name: "Check a routing expectation" }).check();
  await dialog.getByLabel("Origin virtual host").fill("/east");
  await dialog.getByLabel("Origin exchange").fill("events");
  await dialog.getByLabel("Routing key context").selectOption("concrete");
  await dialog.getByRole("textbox", { name: "Routing key", exact: true }).fill("events");
  await dialog.getByRole("button", { name: "Add queue" }).press("Enter");
  await dialog.getByLabel("Queue virtual host", { exact: true }).fill("/east");
  await dialog.getByLabel("Queue name", { exact: true }).fill("events");
  await run.press("Enter");
  await expect(routing.getByText("Before: satisfied", { exact: true })).toBeVisible();
  await expect(routing.getByText("After: satisfied", { exact: true })).toBeVisible();
  await expect(after.getByRole("heading")).toHaveText(/overall verdict · satisfied/);
  await expect(after.getByText("Effective byte limit at most 9007199254740993 bytes")).toBeVisible();

  await edit.press("Enter");
  await includePolicy.uncheck();
  await run.press("Enter");
  await expect(routing.getByText("After: satisfied", { exact: true })).toBeVisible();
  await expect(policy).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
});

test("compares publication reachability after binding, grant, and evidence changes", async ({ page }) => {
  const fixture = JSON.parse(await readFile(resolve(import.meta.dirname, "fixtures/static/publication-reachability.definitions.json"), "utf8"));
  const expanded = structuredClone(fixture);
  expanded.bindings.push({ ...fixture.bindings[0], destination: "B" });
  const wide = structuredClone(expanded);
  for (let index = 0; index < 19; index++) {
    const name = `extra-${String(index).padStart(2, "0")}`;
    wide.queues.push({ ...fixture.queues[0], name });
    wide.bindings.push({ ...fixture.bindings[0], destination: name });
  }
  const denied = structuredClone(expanded);
  denied.permissions[0].write = "^other$";
  const omitted = { ...fixture, bindings: undefined };
  const file = (value: object) => ({ name: "definitions.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });

  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture", exact: true });
  await capture.selectOption("static:routing-fanout");
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const viewportBefore = await viewport.evaluate((element) => element.style.transform);
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  const beforeFile = dialog.getByLabel("Before definitions export");
  const afterFile = dialog.getByLabel("After definitions export");
  await beforeFile.setInputFiles(file(fixture));
  await afterFile.setInputFiles(file(fixture));
  await dialog.getByRole("checkbox", { name: "Compare an AMQP permission example" }).check();
  await dialog.getByRole("textbox", { name: "RabbitMQ principal" }).fill("svc/publication +");
  await dialog.getByLabel("Virtual host for permission example").fill("/events");
  await dialog.getByRole("textbox", { name: /Exchange name for permission example/ }).fill("events");
  const example = dialog.getByRole("group", { name: "AMQP permission example", exact: true });
  await example.getByLabel("Effective key context").selectOption("concrete");
  const key = example.getByRole("textbox", { name: "Effective key", exact: true });
  await key.fill("orders");
  const include = example.getByRole("checkbox", { name: "Compare publication reachability" });
  await include.press("Space");
  const run = dialog.getByRole("button", { name: "Run comparison" });
  const edit = dialog.getByRole("button", { name: "Edit inputs" });
  const result = dialog.getByRole("region", { name: "Comparison results" });
  const summary = result.getByRole("region", { name: "Publication reachability comparison" });
  const category = result.getByLabel("Result category");
  const queue = (name: string) => result.getByRole("listitem").filter({ hasText: `${name} · vhost /events` });

  await run.press("Enter");
  await expect(summary.getByText("0 gained · 0 lost · 0 undetermined")).toBeVisible();
  await expect(queue("A").getByText("Reachable · Established route", { exact: true })).toHaveCount(2);
  await edit.press("Enter");
  await expect(include).toBeChecked();
  await expect(key).toHaveValue("orders");
  await afterFile.setInputFiles(file(wide));
  await run.press("Enter");
  await expect(queue("B").getByText("Reachability gained", { exact: true })).toBeVisible();
  await expect(summary.getByText("20 gained · 0 lost · 0 undetermined")).toBeVisible();
  const next = result.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(next).toBeFocused();
  await expect(result.getByRole("status")).toHaveText("Row 21 of 21");
  await expect(queue("extra-18").getByText("Reachability gained", { exact: true })).toBeVisible();

  await edit.press("Enter");
  await beforeFile.setInputFiles(file(wide));
  await afterFile.setInputFiles(file(fixture));
  await run.press("Enter");
  await expect(queue("B").getByText("Reachability lost", { exact: true })).toBeVisible();
  await expect(summary.getByText("0 gained · 20 lost · 0 undetermined")).toBeVisible();

  await edit.press("Enter");
  await beforeFile.setInputFiles(file(omitted));
  await afterFile.setInputFiles(file(expanded));
  await run.press("Enter");
  await expect(queue("B").getByText("Change undetermined", { exact: true })).toBeVisible();
  await expect(summary.getByText("0 gained · 0 lost · 2 undetermined")).toBeVisible();
  await category.selectOption("publication_before_issues");
  await expect(result.getByText("The bindings section was not captured.", { exact: true })).toBeVisible();
  await category.selectOption("publication_after_issues");
  await expect(result.getByRole("status")).toHaveText("No routing issues reported.");

  await edit.press("Enter");
  await beforeFile.setInputFiles(file(expanded));
  await afterFile.setInputFiles(file(denied));
  await run.press("Enter");
  await expect(queue("B").getByText("Unreachable · Established route", { exact: true })).toBeVisible();
  await expect(summary.getByRole("region", { name: "After publication evidence" }).getByText("Fail", { exact: true })).toBeVisible();
  await expect(queue("B").getByRole("button")).toHaveCount(0);

  await edit.press("Enter");
  await beforeFile.setInputFiles(file({ ...fixture, rabbitmq_version: "4.4.3" }));
  await afterFile.setInputFiles(file({ ...fixture, rabbitmq_version: "4.4.2" }));
  await run.press("Enter");
  await expect(summary.getByText(/0 gained · 0 lost · [1-9]\d* undetermined/)).toBeVisible();
  await expect(summary.getByRole("region", { name: "Before publication evidence" })
    .getByText("The captured broker version is outside the model.", { exact: true }).first()).toBeVisible();
  await expect(queue("A").getByText("Undetermined · Established route", { exact: true })).toBeVisible();
  await expect(queue("A").getByText("Reachable · Established route", { exact: true })).toBeVisible();
  await expect(queue("A").getByText("Change undetermined", { exact: true })).toBeVisible();
  await expect(result.getByText("fixture-publication-hash")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(capture).toHaveValue("static:routing-fanout");
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(viewportBefore);
});

test("reads publication routing gaps and an observed-only origin through FastAPI", async ({ page }) => {
  const fixture = JSON.parse(await readFile(resolve(import.meta.dirname, "fixtures/static/publication-reachability.definitions.json"), "utf8"));
  const file = (value: object) => ({ name: "capture.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });
  await page.route("**/api/analyses", (route) => route.fulfill({ json: { static: [], session: [] } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
  await page.getByRole("button", { name: "Compare captures", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  await dialog.getByLabel("Before definitions export").setInputFiles(file(fixture));
  const after = dialog.getByLabel("After definitions export");
  await after.setInputFiles(file({ ...fixture, permissions: undefined }));
  await dialog.getByRole("group", { name: "After", exact: true }).getByText("Optional observations and hosts").press("Enter");
  await dialog.getByLabel("After queue observations").setInputFiles(file([]));
  const exchanges = dialog.getByLabel("After exchange observations");
  await exchanges.setInputFiles(file([{ ...fixture.exchanges[0], type: "fanout", policy: null }]));
  await dialog.getByRole("checkbox", { name: "Compare an AMQP permission example" }).check();
  await dialog.getByRole("textbox", { name: "RabbitMQ principal" }).fill("svc/publication +");
  await dialog.getByLabel("Virtual host for permission example").fill("/events");
  const exchange = dialog.getByRole("textbox", { name: /Exchange name for permission example/ });
  await exchange.fill("events");
  await dialog.getByLabel("Effective key context").selectOption("concrete");
  await dialog.getByRole("textbox", { name: "Effective key", exact: true }).fill("orders");
  await dialog.getByRole("checkbox", { name: "Compare publication reachability" }).check();
  const run = dialog.getByRole("button", { name: "Run comparison" });
  await run.press("Enter");
  const result = dialog.getByRole("region", { name: "Comparison results" });
  const afterSummary = result.getByRole("region", { name: "After publication evidence" });
  await expect(afterSummary.getByText("Ordinary permissions were not captured.").first()).toBeVisible();
  await result.getByLabel("Result category").selectOption("publication_after_issues");
  await expect(result.getByText("The capture contains conflicting exchange types.", { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Edit inputs" }).press("Enter");
  await after.setInputFiles(file({ ...fixture, bindings: [], exchanges: [],
    permissions: [{ ...fixture.permissions[0], write: ".*" }] }));
  await exchanges.setInputFiles(file([{ ...fixture.exchanges[0], name: "observed-only", policy: null }]));
  await exchange.fill("observed-only");
  await run.press("Enter");
  await expect(afterSummary.getByText("Publication exchange observed-only · vhost /events", { exact: true })).toBeVisible();
  await expect(afterSummary.getByText("Applicable", { exact: true })).toBeVisible();
  await expect(afterSummary.getByRole("button", { name: /observed-only/ })).toHaveCount(0);
});

test("compares one AMQP permission example with explicit and missing topic evidence", async ({ page }) => {
  const text = await readFile(resolve(import.meta.dirname, "fixtures/static/permission-example.definitions.json"), "utf8");
  const before = JSON.parse(text);
  const removed = { ...before, topic_permissions: [] };
  const omitted = { ...before, topic_permissions: undefined };
  const file = (name: string, capture: object) => ({
    name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(capture)),
  });
  // Only the catalogue is empty. Submission, analysis, and report reads use FastAPI.
  await page.route("**/api/analyses", (route) => route.fulfill({ json: { static: [], session: [] } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  await dialog.getByLabel("Before definitions export").setInputFiles(file("before.json", before));
  const afterFile = dialog.getByLabel("After definitions export");
  await afterFile.setInputFiles(file("removed.json", removed));
  const include = dialog.getByRole("checkbox", { name: "Compare an AMQP permission example" });
  await include.press("Space");
  const principal = dialog.getByRole("textbox", { name: "RabbitMQ principal" });
  await principal.fill("svc/permission-check +");
  await dialog.getByLabel("Virtual host for permission example").fill("/events");
  await dialog.getByRole("textbox", { name: /Exchange name for permission example/ }).fill("events");
  const example = dialog.getByRole("group", { name: "AMQP permission example", exact: true });
  await example.getByLabel("Effective key context").selectOption("concrete");
  const key = example.getByRole("textbox", { name: "Effective key", exact: true });
  await key.fill("orders.cancelled");
  const run = dialog.getByRole("button", { name: "Run comparison" });
  await run.press("Enter");
  const result = dialog.getByRole("region", { name: "AMQP permission example" });
  const first = result.getByRole("region", { name: "Before permission explanation" });
  const second = result.getByRole("region", { name: "After permission explanation" });
  await expect(result.getByText(/Permission outcome changed/)).toBeVisible();
  await expect(first.getByText("Fail", { exact: true })).toBeVisible();
  await expect(first.getByText("Topic write · No match")).toBeVisible();
  await expect(second.getByText("Pass", { exact: true })).toBeVisible();
  await expect(second.getByText("Topic write · No additional topic grant")).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Comparison results" })).toBeFocused();

  const edit = dialog.getByRole("button", { name: "Edit inputs" });
  await edit.press("Enter");
  await expect(include).toBeChecked();
  await expect(principal).toHaveValue("svc/permission-check +");
  await expect(key).toHaveValue("orders.cancelled");
  await afterFile.setInputFiles(file("omitted.json", omitted));
  await run.press("Enter");
  await expect(result.getByText(/Permission change undetermined/)).toBeVisible();
  await expect(first.getByText("Fail", { exact: true })).toBeVisible();
  await expect(second.getByText("Undetermined", { exact: true })).toBeVisible();
  await expect(second.getByText("Topic permissions were not captured.").first()).toBeVisible();
  await expect(second.getByRole("list", { name: "Permission checks" })
    .getByText("Topic write · Undetermined")).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain("orders.cancelled");
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
});

test("compares quorum placement and shared failure evidence without changing the workbench", async ({ page }) => {
  const fixtures = resolve(import.meta.dirname, "fixtures/static");
  const [definitionsText, queueText, exchanges] = await Promise.all([
    readFile(resolve(fixtures, "quorum-resilience.definitions.json"), "utf8"),
    readFile(resolve(fixtures, "quorum-resilience.queues.json"), "utf8"),
    readFile(resolve(fixtures, "quorum-resilience.exchanges.json")),
  ]);
  const definitions = JSON.parse(definitionsText);
  const before = JSON.parse(queueText);
  for (let index = 0; index < 19; index++) {
    const name = `unknown-${index}`;
    definitions.queues.push({ ...definitions.queues[1], name });
    before.push({ ...before[1], name });
  }
  const after = structuredClone(before);
  const [a, b, c, d] = ["a", "b", "c", "d"].map((letter) => `rabbit@broker-${letter}`);
  after[0].members = after[0].online = [a, b, d];
  const file = (name: string, buffer: Buffer) => ({ name, mimeType: "application/json", buffer });

  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture", exact: true });
  await capture.selectOption("static:routing-fanout");
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const originalTransform = await viewport.evaluate((element) => element.style.transform);

  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  for (const [side, observations] of [["Before", before], ["After", after]] as const) {
    await dialog.getByLabel(`${side} definitions export`).setInputFiles(file("definitions.json", Buffer.from(JSON.stringify(definitions))));
    await dialog.getByRole("group", { name: side, exact: true }).getByText("Optional observations and hosts").press("Enter");
    await dialog.getByLabel(`${side} queue observations`).setInputFiles(file("queues.json", Buffer.from(JSON.stringify(observations))));
    await dialog.getByLabel(`${side} exchange observations`).setInputFiles(file("exchanges.json", exchanges));
  }
  const include = dialog.getByRole("checkbox", { name: "Compare quorum resilience" });
  await include.press("Space");
  for (const [side, assignments] of [["Before", [[a, "zone 1"], [b, "zone 2"], [c, "zone 3"]]],
    ["After", [[a, "zone 1"], [b, "zone 2"], [d, "zone 1"]]]] as const) {
    for (const [index, [broker, domain]] of assignments.entries()) {
      await dialog.getByRole("button", { name: `Add ${side} assignment` }).press("Enter");
      const assignment = dialog.getByRole("group", { name: `${side} assignment ${index + 1}`, exact: true });
      await expect(assignment.getByLabel("Broker node")).toBeFocused();
      await assignment.getByLabel("Broker node").fill(broker);
      await assignment.getByLabel("Failure domain").fill(domain);
    }
  }
  const failedDomains = dialog.getByLabel("Failed domains", { exact: true });
  await failedDomains.fill("zone 1");
  const run = dialog.getByRole("button", { name: "Run comparison" });
  await run.press("Enter");
  const result = dialog.getByRole("region", { name: "Comparison results" });
  const category = result.getByLabel("Result category");
  await expect(category).toHaveValue("quorum_placement");
  await expect(result.getByRole("status")).toHaveText("Rows 1–20 of 21");
  await expect(result.getByText("Queue orders in vhost /ops")).toBeVisible();
  const next = result.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(next).toBeFocused();
  await expect(result.getByRole("status")).toHaveText("Row 21 of 21");
  await expect(result.getByText("Queue orders in vhost /payments")).toBeVisible();
  await expect(result.getByText(`Members joined: ${d}`)).toBeVisible();
  await expect(result.getByText(`Members left: ${c}`)).toBeVisible();

  await category.selectOption("quorum_domains");
  const change = result.getByRole("listitem").filter({ hasText: `Broker ${d}` });
  await expect(change.getByText("Unmapped", { exact: true })).toBeVisible();
  await expect(change.getByText("zone 1", { exact: true })).toBeVisible();

  await category.selectOption("quorum_scenario");
  await expect(result.getByRole("status")).toHaveText("Rows 1–20 of 21");
  const incomplete = result.getByRole("listitem").filter({ hasText: "Queue orders in vhost /ops" });
  await expect(incomplete.getByRole("group", { name: "After failure evidence" }).getByText("Unknown", { exact: true }).first()).toBeVisible();
  await expect(incomplete.getByText("Known loss", { exact: false })).toHaveCount(0);
  await next.press("Enter");
  await expect(result.getByRole("status")).toHaveText("Row 21 of 21");
  const beforeEvidence = result.getByRole("group", { name: "Before failure evidence" });
  const afterEvidence = result.getByRole("group", { name: "After failure evidence" });
  await expect(beforeEvidence.getByText("Retained", { exact: true })).toHaveCount(2);
  await expect(beforeEvidence.getByText("0", { exact: true })).toBeVisible();
  await expect(afterEvidence.getByText("Below majority", { exact: true })).toHaveCount(2);
  await expect(afterEvidence.getByText("-1", { exact: true })).toBeVisible();
  await expect(result.getByText("Known loss of reported online majority")).toBeVisible();

  await dialog.getByRole("button", { name: "Edit inputs" }).press("Enter");
  await expect(include).toBeChecked();
  await expect(failedDomains).toHaveValue("zone 1");
  await expect(dialog.getByRole("group", { name: "After assignment 3" }).getByLabel("Broker node")).toHaveValue(d);
  await failedDomains.clear();
  await run.press("Enter");
  await expect(category).toHaveValue("quorum_placement");
  await expect(category.locator('option[value="quorum_scenario"]')).toHaveCount(0);
  await category.selectOption("quorum_domains");
  await expect(change.getByText("zone 1", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(capture).toHaveValue("static:routing-fanout");
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(originalTransform);
});

test("pages effective queue settings with Before and After evidence", async ({ page }) => {
  const fixture = await readFile(resolve(import.meta.dirname, "fixtures/static/routing-fanout.definitions.json"), "utf8");
  const before = JSON.parse(fixture);
  before.rabbitmq_version = "4.2.3";
  const after = structuredClone(before);
  for (let index = 0; index < 21; index++) {
    const name = `ttl-${String(index).padStart(2, "0")}`;
    for (const [capture, ttl] of [[before, 3_600_000], [after, 60_000]]) {
      capture.queues.push({
        ...capture.queues[0], name, arguments: { "x-queue-type": "classic", "x-message-ttl": ttl },
      });
    }
  }

  await page.goto("/");
  await page.getByRole("button", { name: "Compare captures", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  await dialog.getByLabel("Before definitions export").setInputFiles({
    name: "before.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(before)),
  });
  await dialog.getByLabel("After definitions export").setInputFiles({
    name: "after.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(after)),
  });
  await dialog.getByRole("button", { name: "Run comparison" }).click();

  const results = dialog.getByRole("region", { name: "Comparison results" });
  const category = results.getByLabel("Result category");
  await category.selectOption({ label: "Effective queue settings (21 rows)" });
  await expect(results.getByRole("status")).toHaveText("Rows 1–20 of 21");
  const next = results.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(results.getByRole("status")).toHaveText("Row 21 of 21");
  await expect(next).toBeFocused();
  const row = results.getByRole("listitem").filter({ hasText: "Queue “ttl-20” in vhost “/”" });
  await expect(row).toContainText("Message TTL · Confirmed change");
  await expect(row.getByText("Before", { exact: true })).toBeVisible();
  await expect(row.getByText("After", { exact: true })).toBeVisible();
  await expect(row.getByText("3600000 ms", { exact: true })).toBeVisible();
  await expect(row.getByText("60000 ms", { exact: true })).toBeVisible();
  await expect(row.getByRole("list", { name: "Before evidence" })).toHaveText("Queue argument · 3600000");
  await expect(row.getByRole("list", { name: "After evidence" })).toHaveText("Queue argument · 60000");
});

test("compares quorum delivery changes and unavailable timeouts without a scenario", async ({ page }) => {
  const fixture = (role: string) => resolve(import.meta.dirname, `fixtures/static/quorum-resilience.${role}.json`);
  const definitionText = await readFile(fixture("definitions"), "utf8");
  const observationText = await readFile(fixture("queues"), "utf8");
  const jsonFile = (name: string, value: unknown) =>
    ({ name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });

  await page.goto("/");
  await page.getByRole("button", { name: "Compare captures", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  for (const [side, version, limit] of [["Before", "4.2.9", 5], ["After", "4.4.2", -1]] as const) {
    const definitions = JSON.parse(definitionText);
    const observations = JSON.parse(observationText).slice(0, 1);
    definitions.rabbitmq_version = version;
    definitions.queues = definitions.queues.slice(0, 1);
    for (const queue of [definitions.queues[0], observations[0]]) {
      queue.arguments["x-delivery-limit"] = limit;
      delete queue.arguments["x-consumer-timeout"];
      delete queue.arguments["x-consumer-disconnected-timeout"];
    }
    await dialog.getByLabel(`${side} definitions export`).setInputFiles(jsonFile("definitions.json", definitions));
    await dialog.getByRole("group", { name: side, exact: true }).getByText("Optional observations and hosts").press("Enter");
    await dialog.getByLabel(`${side} queue observations`).setInputFiles(jsonFile("queues.json", observations));
    await dialog.getByLabel(`${side} exchange observations`).setInputFiles(fixture("exchanges"));
  }
  await expect(dialog.getByRole("checkbox", { name: "Compare quorum resilience" })).not.toBeChecked();
  const submitted = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/capture-comparisons"));
  await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
  expect((await submitted).status()).toBe(201);
  const results = dialog.getByRole("region", { name: "Comparison results" });
  await results.getByLabel("Result category").selectOption("effective_queue_settings");
  await expect(results.getByRole("status")).toHaveText("Rows 1–5 of 5");
  await expect(results.getByText("Incomplete evidence", { exact: true })).toBeVisible();
  const rows = results.locator(".comparison-changes > li");
  const limit = rows.filter({ hasText: "Delivery limit · Confirmed change" });
  await expect(limit.getByText("5", { exact: true })).toBeVisible();
  await expect(limit.getByText("Unlimited (-1)", { exact: true })).toBeVisible();
  const basis = rows.filter({ hasText: "Delivery count basis · Confirmed change" });
  await expect(basis.getByText("acquired", { exact: true })).toBeVisible();
  await expect(basis.getByText("failed", { exact: true })).toBeVisible();
  for (const label of ["Consumer acknowledgement timeout", "Disconnected consumer timeout"]) {
    const row = rows.filter({ hasText: `${label} · Evidence unavailable` });
    await expect(row.getByText("Inapplicable", { exact: true })).toBeVisible();
    await expect(row.getByText("Unknown", { exact: true })).toBeVisible();
    await expect(row.getByText("Broker default missing from the capture")).toBeVisible();
  }
});

test("pages overlapping stream evidence through FastAPI without a loaded graph", async ({ page }) => {
  const queueNames = Array.from({ length: 19 }, (_, index) => `stream-${String(index).padStart(2, "0")}`);
  const queues = [
    ...[...queueNames, "events-archive"].map((name) => ({ vhost: "/ops", name })),
    { vhost: "/payments", name: "events-archive" },
  ].map((queue) => ({
    ...queue, durable: true, auto_delete: false,
    arguments: { "x-queue-type": "stream", "x-stream-initial-offset": 0, "x-max-age": "2h" },
  }));
  const jsonFile = (name: string, value: unknown) => ({
    name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)),
  });
  const definitions = jsonFile("streams.definitions.json", {
    rabbitmq_version: "4.4.2", vhosts: [{ name: "/ops" }, { name: "/payments" }],
    global_parameters: [{ name: "internal_cluster_id", value: "comparison-stream-fixture" }],
    queues, exchanges: [], bindings: [], parameters: [], policies: [],
  });
  const observations = (offset: (vhost: string) => number | null) => jsonFile("streams.queues.json", queues.map((queue) => ({
    ...queue, type: "stream", node: "rabbit@fixture", state: "running",
    arguments: { ...queue.arguments, "x-stream-initial-offset": offset(queue.vhost) },
    policy: null, operator_policy: null, effective_policy_definition: {},
  })));
  const exchanges = resolve(import.meta.dirname, "fixtures/static/queue-limits.exchanges.json");

  // Only the catalogue is stubbed. Submissions and result pages use the real FastAPI/SDK worker.
  await page.route("**/api/analyses", (route) => route.fulfill({ json: { static: [], session: [] } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
  const open = page.getByRole("button", { name: "Compare captures", exact: true });
  await open.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  for (const [side, offset] of [["Before", 0], ["After", 42]] as const) {
    await dialog.getByLabel(`${side} definitions export`).setInputFiles(definitions);
    await dialog.getByRole("group", { name: side, exact: true }).getByText("Optional observations and hosts").press("Enter");
    await dialog.getByLabel(`${side} queue observations`).setInputFiles(observations(() => offset));
    await dialog.getByLabel(`${side} exchange observations`).setInputFiles(exchanges);
  }
  const run = async () => {
    const submitted = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/capture-comparisons"));
    await dialog.getByRole("button", { name: "Run comparison" }).press("Enter");
    expect((await submitted).status()).toBe(201);
  };
  await run();

  const results = dialog.getByRole("region", { name: "Comparison results" });
  const category = results.getByLabel("Result category");
  await category.focus();
  await category.selectOption("stream_evidence_changed");
  await expect(category).toBeFocused();
  await expect(results.getByRole("status")).toHaveText("Rows 1–20 of 21");
  const next = results.getByRole("button", { name: "Next", exact: true });
  await next.press("Enter");
  await expect(next).toBeFocused();
  await expect(results.getByRole("status")).toHaveText("Row 21 of 21");
  const rows = results.locator(".comparison-changes > li");
  await expect(rows).toContainText("Queue “events-archive” in vhost “/payments”");
  const before = rows.getByText("Before", { exact: true }).locator("xpath=following-sibling::dd[1]");
  const after = rows.getByText("After", { exact: true }).locator("xpath=following-sibling::dd[1]");
  await expect(before.getByText("0", { exact: true })).toHaveCount(2);
  await expect(after.getByText("42", { exact: true })).toBeVisible();
  await expect(after.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(after.getByText("Declared and observed arguments conflict.")).toBeVisible();
  await expect(results.getByText(/A stream can be recreated under the same name/)).toBeVisible();

  await category.selectOption("stream_evidence_conflicts");
  await expect(results.getByRole("status")).toHaveText("Rows 1–20 of 21");
  await category.selectOption("stream_evidence_unavailable");
  await expect(results.getByRole("status")).toHaveText("No unavailable stream inputs were reported.");
  await expect(results.getByText("Incomplete evidence")).toBeVisible();
  await category.selectOption("effective_queue_settings");
  await expect(results.getByRole("status")).toHaveText("No differences found.");

  const edit = dialog.getByRole("button", { name: "Edit inputs" });
  await edit.press("Enter");
  await expect(dialog.getByRole("button", { name: "Hide inputs" })).toBeFocused();
  await expect(dialog.getByLabel("Before definitions export")).toHaveValue(/streams\.definitions\.json/);
  await dialog.getByLabel("After queue observations").setInputFiles(observations((vhost) => vhost === "/payments" ? null : 0));
  await run();
  await expect(results.getByRole("heading", { name: "Comparison results" })).toBeFocused();
  for (const view of ["stream_evidence_changed", "stream_evidence_conflicts", "stream_evidence_unavailable"]) {
    await category.selectOption(view);
    await expect(results.getByRole("status")).toHaveText("Row 1 of 1");
    await expect(rows).toContainText("Queue “events-archive” in vhost “/payments”");
    const observed = after.getByText("Observed", { exact: true }).locator("xpath=following-sibling::dd[1]");
    await expect(observed.getByText(/Capture contains an explicit null/)).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await expect(page.getByRole("heading", { name: "No captures available" })).toBeVisible();
});

test("guides an analyst through missing capture inputs and cluster confirmation", async ({ page }) => {
  const before = await readFile(resolve(import.meta.dirname, "fixtures/static/routing-fanout.definitions.json"));
  const after = JSON.parse(before.toString());
  after.global_parameters = [];

  await page.goto("/");
  await page.getByRole("button", { name: "Compare captures", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Compare captures" });
  await dialog.getByLabel("Before definitions export").setInputFiles({
    name: "before.json", mimeType: "application/json", buffer: before,
  });
  await dialog.getByLabel("After definitions export").setInputFiles({
    name: "after.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(after)),
  });
  const submit = dialog.getByRole("button", { name: "Run comparison" });
  const routing = dialog.getByRole("checkbox", { name: "Check a routing expectation" });
  await routing.check();
  await submit.click();
  await expect(dialog.getByRole("alert")).toHaveText("Add at least one queue for this routing expectation.");
  await expect(dialog.getByRole("button", { name: "Add queue", exact: true })).toBeFocused();
  await routing.uncheck();

  const beforeFields = dialog.getByRole("group", { name: "Before", exact: true });
  await beforeFields.getByText("Optional observations and hosts", { exact: true }).click();
  const queues = beforeFields.getByLabel("Before queue observations");
  await queues.setInputFiles({ name: "queues.json", mimeType: "application/json", buffer: Buffer.from("[]") });
  await submit.click();
  await expect(dialog.getByRole("alert")).toHaveText("Add the other Before observation file or clear the selected one.");
  await beforeFields.getByRole("button", { name: "Clear observation files" }).click();
  await expect(queues).toHaveValue("");
  await submit.click();

  const confirmation = dialog.getByRole("checkbox", { name: "I confirm both captures came from the same cluster" });
  await expect(dialog.getByRole("alert")).toContainText("At least one export is missing a broker cluster ID");
  await expect(confirmation).toBeFocused();
  await confirmation.press("Space");
  await submit.click();
  await expect(dialog.getByText("The comparison uses your same-cluster confirmation.")).toBeVisible();
  await dialog.getByRole("button", { name: "Edit inputs" }).click();
  await expect(dialog.getByLabel("Before definitions export")).toHaveValue(/before\.json$/);
  await expect(dialog.getByLabel("After definitions export")).toHaveValue(/after\.json$/);
});

test("reads current quorum placement tag evidence on the exact captured queue", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture", exact: true }).selectOption("static:quorum-resilience");
  await layoutReady(page);
  const paymentsVhost = page.getByRole("group", { name: "Vhost scope" })
    .getByRole("checkbox", { name: "/payments", exact: true });
  await paymentsVhost.uncheck();
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);

  await openResultsTab(page, "Quorum resilience");
  const panel = page.getByRole("tabpanel", { name: "Quorum resilience" });
  const rows = panel.getByRole("list", { name: "Quorum queue evidence" }).locator(":scope > li");
  const payments = rows.filter({ hasText: "vhost /payments" });
  const ops = rows.filter({ hasText: "vhost /ops" });
  const expandedTag = (row: Locator) =>
    row.getByText("Current placement tag", { exact: true }).locator("..").locator("dd");

  await payments.locator("summary").press("Enter");
  await expect(payments.locator("summary")).toBeFocused();
  const placement = expandedTag(payments);
  await expect(placement.getByText("Known", { exact: true })).toBeVisible();
  await expect(placement.locator("code").first()).toHaveText("az");
  const evidence = placement.getByRole("list", { name: "Current placement tag evidence" });
  await expect(evidence.getByText("Broker default · az", { exact: true })).toBeVisible();
  await expect(placement).toContainText("west can be its value on a broker node");
  await expect(placement).toContainText("cannot establish intent at queue creation, actual replica distribution, or a policy violation");

  await ops.locator("summary").press("Enter");
  await expect(expandedTag(ops).getByText("Known", { exact: true })).toBeVisible();
  await expect(expandedTag(ops).getByText("Broker default · az", { exact: true })).toBeVisible();
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(transform);
  await payments.getByRole("button", { name: "Reveal orders · vhost /payments", exact: true }).press("Enter");
  const details = page.getByRole("region", { name: "Resource details" });
  await expect(details.getByText("orders", { exact: true })).toBeVisible();
  await expect(details.getByText("/payments", { exact: true })).toBeVisible();
  await expect(paymentsVhost).toBeChecked();
});

test("uploads and replaces separately captured quorum defaults by keyboard", async ({ page }) => {
  const fixture = (role: string) => resolve(import.meta.dirname, `fixtures/static/quorum-resilience.${role}.json`);
  const uploadButton = page.getByRole("button", { name: "Manage captures", exact: true });
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  const mode = dialog.getByRole("combobox", { name: "Broker default for quorum placement" });
  const tagKey = dialog.getByRole("textbox", { name: "Broker default tag key" });
  const panel = page.getByRole("tabpanel", { name: "Quorum resilience" });
  const orders = panel.getByRole("list", { name: "Quorum queue evidence" })
    .locator(":scope > li").filter({ hasText: "vhost /payments" });
  const toggle = orders.locator("summary");
  const evidence = orders.getByText("Current placement tag", { exact: true }).locator("..");
  const startPath = "/api/quorum-runs";
  const uploadPath = "/api/definitions/upload";
  const readPage = () => page.waitForResponse((response) =>
    response.request().method() === "GET" && /\/api\/quorum-runs\/[^/]+\/queues$/.test(new URL(response.url()).pathname));

  async function editCapture(replacing: boolean) {
    await uploadButton.press("Enter");
    if (replacing) {
      await dialog.getByRole("radio", { name: "Replace a capture" }).press("Space");
      await expect(dialog.getByLabel("Capture to replace")).toHaveValue("quorum-default-e2e");
    } else {
      await dialog.getByLabel("Analysis ID").fill("quorum-default-e2e");
    }
    await dialog.getByLabel("Definitions export").setInputFiles(fixture("definitions"));
    await dialog.getByLabel("Queue observations").setInputFiles(fixture("queues"));
    await dialog.getByLabel("Exchange observations").setInputFiles(fixture("exchanges"));
    await expect(mode).toHaveValue("not_captured");
  }

  async function submit(replacing: boolean, status: number) {
    const uploaded = page.waitForResponse((response) => isApiResponse(response, "POST", uploadPath));
    await dialog.getByRole("button", { name: replacing ? "Replace capture" : "Upload capture", exact: true }).press("Enter");
    const response = await uploaded;
    expect(response.status()).toBe(status);
    const payload = await response.json();
    if (status < 300) {
      expect(payload.analysis.captureCompleteness).toBe("complete");
      await expect(dialog.getByText(replacing ? "Replaced quorum-default-e2e." : "Uploaded quorum-default-e2e.")).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
      await expect(uploadButton).toBeFocused();
    }
    return payload;
  }

  async function readReport(status: string, detail: string) {
    const pending = readPage();
    await openResultsTab(page, "Quorum resilience");
    const response = await pending;
    expect(response.status()).toBe(200);
    await toggle.press("Enter");
    await expect(toggle).toBeFocused();
    await expect(evidence.getByText(status, { exact: true })).toBeVisible();
    await expect(evidence.getByText(detail, { exact: true })).toBeVisible();
    return response;
  }

  async function focusCapturedKey() {
    // Native select typeahead cycles through both options starting with C.
    // Arrow keys and End can open a platform menu instead of committing a value.
    await mode.press("c");
    await mode.press("c");
    await expect(mode).toHaveValue("key");
    await page.keyboard.press("Tab");
    await expect(tagKey).toBeFocused();
  }

  await page.goto("/");
  await editCapture(false);
  const upload = await submit(false, 201);
  await expect(page.getByRole("combobox", { name: "Capture", exact: true })).toHaveValue("session:quorum-default-e2e");
  const firstPage = await readReport("Unknown", "broker_default_not_captured");
  const owner = { "X-Session-Token": (await firstPage.request().allHeaders())["x-session-token"] };

  await editCapture(true);
  const identical = await submit(true, 200);
  expect(identical.analysis.snapshotRevision).toBe(upload.analysis.snapshotRevision);
  await expect(evidence.getByText("broker_default_not_captured", { exact: true })).toBeVisible();
  expect((await page.request.get(firstPage.url(), { headers: owner })).status()).toBe(200);

  await editCapture(true);
  await focusCapturedKey();
  const unsafe = "amqps://fixture:private-marker@example.invalid";
  await tagKey.fill(unsafe);
  const rejected = await submit(true, 422);
  expect(JSON.stringify(rejected)).not.toContain(unsafe);
  await expect(dialog.getByRole("alert")).toContainText("Enter a displayable broker default tag key");
  expect((await page.request.get(firstPage.url(), { headers: owner })).status()).toBe(200);

  await mode.selectOption("unset");
  await expect(mode).toHaveValue("unset");
  await expect(tagKey).toHaveCount(0);
  const unset = await submit(true, 200);
  expect(unset.analysis.snapshotRevision).not.toBe(upload.analysis.snapshotRevision);
  expect((await page.request.get(firstPage.url(), { headers: owner })).status()).toBe(404);
  const staleStart = await page.request.post(startPath, {
    headers: { ...owner, "Idempotency-Key": "94c96338-e2ca-4565-bc53-062b6409f450" },
    data: {
      source: "session", analysisId: "quorum-default-e2e", snapshotRevision: upload.analysis.snapshotRevision,
    },
  });
  expect(staleStart.status()).toBe(409);
  expect((await staleStart.json()).error.code).toBe("snapshot_revision_mismatch");
  await readReport("Unset", "Broker default · Captured null");

  await editCapture(true);
  await focusCapturedKey();
  await tagKey.fill("az");
  const known = await submit(true, 200);
  expect(known.analysis.snapshotRevision).not.toBe(unset.analysis.snapshotRevision);
  const catalogue = await (await page.request.get("/api/analyses")).json();
  expect(known.analysis.snapshotRevision).toBe(
    catalogue.static.find(({ analysisId }: { analysisId: string }) => analysisId === "quorum-resilience").snapshotRevision,
  );
  await readReport("Known", "Broker default · az");
  await expect(evidence.locator("code").first()).toHaveText("az");
});

test("recovers when the first quorum lookup beats admission without storing tag text", async ({ page }) => {
  const brokerA = "rabbit@broker-a";
  const brokerB = "rabbit@broker-b";
  const brokerC = "rabbit@broker-c";
  const recoveryKey = "rabbitmq-topology-active-quorum-run";
  const storedRecovery = () => page.evaluate((key) => {
    const raw = sessionStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, recoveryKey);
  const starts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/quorum-runs") {
      starts.push(request.postData() ?? "");
    }
  });
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture", exact: true }).selectOption("static:quorum-resilience");
  await layoutReady(page);
  await openResultsTab(page, "Quorum resilience");
  const panel = page.getByRole("tabpanel", { name: "Quorum resilience" });
  await expect(panel.getByText("Quorum queues 1–2 of 2")).toBeVisible();
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);
  await panel.locator("summary").filter({ hasText: /^Placement domains$/ }).press("Enter");
  const field = (index: number) => panel.getByRole("group", { name: `Observation ${index}`, exact: true });
  for (const [index, broker, value] of [[1, brokerA, "west"], [2, brokerB, "west"], [3, brokerC, "east"]] as const) {
    await panel.getByRole("button", { name: "Add tag observation" }).press("Enter");
    const brokerSelect = field(index).getByRole("combobox", { name: "Broker" });
    await expect(brokerSelect).toBeFocused();
    await brokerSelect.selectOption(broker);
    await field(index).getByRole("textbox", { name: "Tag key", exact: true }).fill("az");
    await field(index).getByRole("textbox", { name: "Tag value", exact: true }).fill(value);
  }
  expect(starts).toHaveLength(1);
  const apply = panel.getByRole("button", { name: "Apply tag observations" });
  const firstValue = field(1).getByRole("textbox", { name: "Tag value", exact: true });
  const marker = "secret=fixture-tag-marker";
  await firstValue.fill(marker);
  const rejected = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/quorum-runs"));
  await apply.press("Enter");
  const rejection = await rejected;
  expect(rejection.status()).toBe(422);
  expect(await rejection.text()).not.toContain(marker);
  await expect(panel.getByText("Use a displayable tag key and value, or mark the value unknown.")).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(marker);
  await firstValue.fill("west");
  await apply.press("Enter");
  const evaluated = panel.getByText("Evaluated tag observations", { exact: true });
  await expect(evaluated).toBeVisible();
  await expect(apply).toBeFocused();

  const paymentsToggle = panel.getByText("Placement evidence for orders · vhost /payments", { exact: true });
  await paymentsToggle.press("Enter");
  const west = panel.getByRole("region", { name: "Domain west", exact: true });
  const east = panel.getByRole("region", { name: "Domain east", exact: true });
  const valueFor = (group: Locator, field: string) => group.getByText(field, { exact: true }).locator("..").locator("dd");
  await expect(valueFor(west, "Replicas remaining after loss")).toHaveText("1");
  await expect(valueFor(west, "Reported online remaining after loss")).toHaveText("1");
  await expect(valueFor(west, "Reported online margin after loss")).toHaveText("−1");
  await expect(west.getByText("Below required majority", { exact: true })).toHaveCount(2);
  await expect(valueFor(east, "Replicas remaining after loss")).toHaveText("2");
  await expect(valueFor(east, "Reported online margin after loss")).toHaveText("0");
  await expect(east.getByText("Meets required majority", { exact: true })).toHaveCount(2);
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(transform);

  await field(2).getByRole("checkbox", { name: "Value unknown" }).press("Space");
  await expect(valueFor(west, "Replicas remaining after loss")).toHaveText("1");
  let releaseReply!: () => void;
  const holdReply = new Promise<void>((resolve) => { releaseReply = resolve; });
  let forwardStart!: (forward: () => ReturnType<typeof page.request.post>) => void;
  const interceptedStart = new Promise<() => ReturnType<typeof page.request.post>>((resolve) => { forwardStart = resolve; });
  await page.route("**/api/quorum-runs", async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    const data = request.postDataJSON();
    // Forward the original payload to FastAPI only after recovery has looked
    // for its key. The browser never receives the admission response.
    forwardStart(() => page.request.post("/api/quorum-runs", {
      headers: { "Idempotency-Key": headers["idempotency-key"], "X-Session-Token": headers["x-session-token"] },
      data,
    }));
    await holdReply;
    await route.abort().catch(() => undefined);
  });
  const startsBeforeEdit = starts.length;
  try {
    await apply.press("Enter");
    const forward = await interceptedStart;
    const identifiers = await storedRecovery();
    expect(identifiers).toEqual({
      source: "static", analysisId: "quorum-resilience", snapshotRevision: expect.stringMatching(/^sha256:/),
      idempotencyKey: expect.any(String), runId: null,
    });
    await expect(valueFor(west, "Replicas remaining after loss")).toHaveText("1");
    const miss = page.waitForResponse((response) =>
      isApiResponse(response, "GET", "/api/quorum-runs/by-key") && response.status() === 404);
    await page.reload();
    await miss;
    expect(await storedRecovery()).toEqual(identifiers);
    const lookup = page.waitForResponse((response) =>
      isApiResponse(response, "GET", "/api/quorum-runs/by-key") && response.status() === 200);
    const admitted = await forward();
    expect(admitted.status()).toBe(202);
    const admission = await admitted.json() as { runId: string };
    const recovered = await lookup;
    expect((await recovered.json()).runId).toBe(admission.runId);
  } finally {
    releaseReply();
  }
  await page.unroute("**/api/quorum-runs");
  await expect(evaluated).toBeVisible();
  expect(starts).toHaveLength(startsBeforeEdit + 1);
  await paymentsToggle.press("Enter");
  await expect(valueFor(west, "Replica majority after loss")).toHaveText("Unknown");
  await expect(valueFor(west, "Reported online majority after loss")).toHaveText("Unknown");
  await expect(panel.getByRole("list", { name: "Matching tag observations" }))
    .toContainText(`${brokerB} · az · Value unknown`);

  await panel.locator("summary").filter({ hasText: /^Placement domains$/ }).press("Enter");
  await expect(field(2).getByRole("checkbox", { name: "Value unknown" })).toBeChecked();
  const clear = panel.getByRole("button", { name: "Clear tag observations" });
  await clear.press("Enter");
  await expect(evaluated).toHaveCount(0);
  await expect(clear).toBeFocused();
  expect(JSON.parse(starts.at(-1)!)).toMatchObject({ nodeTags: [], failureDomains: [], failedDomains: [] });
});

test("reviews quorum placement and applies broker loss from the checkboxes", async ({ page }) => {
  const scenarios: string[][] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/quorum-runs") {
      scenarios.push(request.postDataJSON().failedNodes);
    }
  });
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture" }).selectOption("static:quorum-resilience");
  await layoutReady(page);
  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  await queues.uncheck();
  expect(scenarios).toEqual([]);
  await openResultsTab(page, "Quorum resilience");
  const panel = page.getByRole("tabpanel", { name: "Quorum resilience" });
  await expect(panel.getByText("Quorum queues 1–2 of 2")).toBeVisible();
  expect(scenarios).toEqual([[]]);
  const rows = panel.getByRole("list", { name: "Quorum queue evidence" }).locator(":scope > li");
  const known = rows.filter({ hasText: "vhost /payments" });
  const incomplete = rows.filter({ hasText: "vhost /ops" });
  const evidence = (row: Locator, field: string) =>
    row.getByText(field, { exact: true }).locator("..").locator("dd");
  const afterLoss = (row: Locator) =>
    row.getByText("Reported online majority after loss", { exact: true }).locator("..").locator("strong");
  await known.locator("summary").press("Enter");
  await expect(evidence(known, "Captured replica members"))
    .toHaveText("rabbit@broker-a, rabbit@broker-b, rabbit@broker-c");
  await expect(evidence(known, "Captured leader")).toHaveText("rabbit@broker-a");
  await expect(evidence(known, "Required majority")).toHaveText("2");
  await expect(evidence(known, "Reported online majority margin at capture")).toHaveText("+1");
  await expect(known.getByText("Reported online majority at capture", { exact: true })).toBeVisible();
  await expect(known.getByText("Meets required majority", { exact: true })).toBeVisible();
  await expect(incomplete.getByText("Unknown", { exact: true }).first()).toBeVisible();

  const picker = panel.getByRole("group", { name: "Captured broker nodes to lose hypothetically" });
  const brokerA = picker.getByRole("checkbox", { name: "rabbit@broker-a", exact: true });
  await brokerA.press("Space");
  await expect(panel.getByRole("heading", { name: "Hypothetical loss of rabbit@broker-a", exact: true })).toBeVisible();
  await expect(afterLoss(known)).toHaveText("Meets required majority");
  await expect(brokerA).toBeFocused();

  await picker.getByRole("checkbox", { name: "rabbit@broker-b", exact: true }).press("Space");
  await expect(picker.getByRole("checkbox", { name: "rabbit@broker-d", exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Hypothetical loss of rabbit@broker-a, rabbit@broker-b" })).toBeVisible();
  await expect(evidence(known, "Remaining replica majority"))
    .toHaveText("Below required majority");
  await expect(afterLoss(known)).toHaveText("Below required majority");
  await expect(known.getByText("Reported online majority at capture", { exact: true })).toBeHidden();
  await known.locator("summary").press("Enter");
  await expect(evidence(known, "Reported online majority at capture")).toHaveText("Meets required majority");
  await expect(evidence(incomplete, "Remaining replica majority")).toHaveText("Unknown");
  await expect(afterLoss(incomplete)).toHaveText("Unknown");

  await known.getByRole("button", { name: "Reveal orders · vhost /payments", exact: true }).press("Enter");
  const details = page.getByRole("region", { name: "Resource details" });
  await expect(details.getByText("orders", { exact: true })).toBeVisible();
  await expect(details.getByText("/payments", { exact: true })).toBeVisible();
  await expect(queues).toBeChecked();
  await page.getByRole("tab", { name: "Quorum resilience" }).press("Enter");
  await expect(known.getByText("Below required majority", { exact: true })).toHaveCount(2);

  // Apply both quick edits as one scenario with no simulated loss.
  await picker.evaluate((element) => {
    for (const checkbox of element.querySelectorAll<HTMLInputElement>("input:checked")) checkbox.click();
  });
  await expect(panel.getByRole("heading", { name: /^Hypothetical loss of/ })).toHaveCount(0);
  await expect(known.getByText("Reported online majority at capture", { exact: true })).toBeVisible();
  await expect(known.getByText("Meets required majority", { exact: true })).toBeVisible();
  await expect(incomplete.getByText("Reported online majority at capture", { exact: true }).locator("..").locator("strong"))
    .toHaveText("Unknown");
  await expect(panel.getByText("Showing the previous evaluation.", { exact: true })).toHaveCount(0);
  expect(scenarios).toEqual([[], ["rabbit@broker-a"], ["rabbit@broker-a", "rabbit@broker-b"], []]);
});

test("models simultaneous quorum domain and broker loss and recovers the exact active scenario", async ({ page }) => {
  const brokerA = "rabbit@broker-a";
  const brokerB = "rabbit@broker-b";
  const brokerC = "rabbit@broker-c";
  const assignments = [{ broker: brokerA, domain: "zone 1" }, { broker: brokerB, domain: "zone 1" }, { broker: brokerC, domain: "zone 2" }];
  const starts: Array<{ failedNodes: string[]; failedDomains: string[]; failureDomains: typeof assignments }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/quorum-runs") {
      starts.push(request.postDataJSON());
    }
  });
  let holdPolls = false;
  await page.route("**/api/quorum-runs/*?*", (route) => holdPolls ? route.abort() : route.continue());
  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture" });
  await capture.selectOption("static:quorum-resilience");
  await layoutReady(page);
  await openResultsTab(page, "Quorum resilience");
  const panel = page.getByRole("tabpanel", { name: "Quorum resilience" });
  await expect(panel.getByText("Quorum queues 1–2 of 2")).toBeVisible();
  const viewport = page.locator(".react-flow__viewport");
  const originalTransform = await viewport.evaluate((element) => element.style.transform);

  const editor = panel.getByText("Assign failure domains", { exact: true });
  await editor.press("Enter");
  for (const { broker, domain } of assignments) {
    await panel.getByRole("textbox", { name: `Failure domain for ${broker}`, exact: true }).fill(domain);
  }
  expect(starts).toHaveLength(1);
  const apply = panel.getByRole("button", { name: "Apply failure domains" });
  await apply.press("Enter");
  await expect(panel.getByText("Evaluated failure-domain assignments")).toBeVisible();
  await expect(apply).toBeFocused();

  const lossDomains = panel.getByRole("group", { name: "Failure domains to lose hypothetically" });
  const zone1 = lossDomains.getByRole("checkbox", { name: "zone 1", exact: true });
  await zone1.press("Space");
  await expect(panel.getByRole("heading", { name: "Hypothetical loss of domains zone 1", exact: true })).toBeVisible();
  await expect(zone1).toBeFocused();
  const rows = panel.getByRole("list", { name: "Quorum queue evidence" }).locator(":scope > li");
  const payments = rows.filter({ hasText: "vhost /payments" });
  const ops = rows.filter({ hasText: "vhost /ops" });
  const evidence = (row: Locator, field: string) => row.getByText(field, { exact: true }).locator("..").locator("dd");
  await payments.locator("summary").press("Enter");
  await expect(evidence(payments, "Required majority")).toHaveText("2");
  await expect(evidence(payments, "Replica members lost in scenario")).toHaveText(`${brokerA}, ${brokerB}`);
  await expect(evidence(payments, "Captured leader lost in scenario")).toHaveText("Yes");
  await expect(evidence(payments, "Unmapped replica members")).toHaveText("None");
  await expect(evidence(payments, "Reported online majority margin after loss")).toHaveText("−1");
  await expect(payments.getByText("Below required majority", { exact: true })).toHaveCount(2);
  await expect(evidence(ops, "Remaining replica majority")).toHaveText("Unknown");
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(originalTransform);

  const brokerPicker = panel.getByRole("group", { name: "Captured broker nodes to lose hypothetically" });
  const loseA = brokerPicker.getByRole("checkbox", { name: brokerA, exact: true });
  holdPolls = true;
  const startCount = starts.length;
  // Flip the domain off and back on and select a broker inside that domain in one batch of edits.
  await panel.evaluate((element) => {
    const inputFor = (label: string) => Array.from(element.querySelectorAll("label"))
      .find((item) => item.textContent?.trim() === label)?.querySelector<HTMLInputElement>("input[type=checkbox]");
    const zone = inputFor("zone 1");
    zone?.click();
    inputFor("rabbit@broker-a")?.click();
    zone?.click();
  });
  await expect.poll(() => page.evaluate(() => {
    const stored = sessionStorage.getItem("rabbitmq-topology-active-quorum-run");
    return stored ? JSON.parse(stored) : null;
  })).toMatchObject({ runId: expect.any(String), idempotencyKey: expect.any(String) });
  expect(starts).toHaveLength(startCount + 1);
  expect(starts.at(-1)).toMatchObject({ failedNodes: [brokerA], failedDomains: ["zone 1"], failureDomains: assignments });
  holdPolls = false;
  await page.reload();
  await expect(panel.getByRole("heading", { name: `Hypothetical loss of ${brokerA} and domains zone 1` })).toBeVisible();
  expect(starts).toHaveLength(startCount + 1);
  await expect(zone1).toBeChecked();
  await expect(loseA).toBeChecked();
  await editor.press("Enter");
  await expect(panel.getByRole("textbox", { name: `Failure domain for ${brokerC}`, exact: true })).toHaveValue("zone 2");
  await payments.locator("summary").press("Enter");
  await expect(evidence(payments, "Replica members lost in scenario")).toHaveText(`${brokerA}, ${brokerB}`);
  await expect(evidence(payments, "Reported online majority margin after loss")).toHaveText("−1");

  const clear = panel.getByRole("button", { name: "Clear loss selection" });
  await clear.press("Enter");
  await expect(panel.getByRole("heading", { name: /^Hypothetical loss of/ })).toHaveCount(0);
  await expect(clear).toBeFocused();
  expect(starts.at(-1)).toMatchObject({ failedNodes: [], failedDomains: [], failureDomains: assignments });
  await expect(zone1).not.toBeChecked();
  await expect(loseA).not.toBeChecked();
});

test("reviews RabbitMQ 4.3 declaration compatibility and opens exact graph targets", async ({ page }) => {
  const analysisId = "rabbitmq-43-compatibility";
  await page.goto("/");
  const graphResponse = page.waitForResponse((response) =>
    isApiResponse(response, "GET", "/api/topology") &&
    new URL(response.url()).searchParams.get("analysis_id") === analysisId,
  );
  await page.getByRole("combobox", { name: "Capture" }).selectOption(`static:${analysisId}`);
  const graph: TopologyResponse = await (await graphResponse).json();
  await layoutReady(page);
  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  await queues.uncheck();

  const tab = "Declaration compatibility";
  await openResultsTab(page, tab);
  const panel = page.getByRole("tabpanel", { name: tab });
  const rule = panel.getByRole("combobox", { name: "Compatibility rule" });
  await expect(rule.locator("option")).toHaveText(["Non-durable classic queues", "Binding durability", "Topic binding wildcard limit"]);
  expect((await rule.boundingBox())!.width).toBeLessThan((await panel.boundingBox())!.width / 2);
  const setting = panel.getByText("deprecated_features.permit.transient_nonexcl_queues = false", { exact: true });
  await expect(setting).toBeVisible();
  expect(await setting.evaluate((code) =>
    code.previousElementSibling?.tagName === "P" &&
    code.previousElementSibling.getBoundingClientRect().bottom <= code.getBoundingClientRect().top,
  )).toBe(true);
  const rows = panel.getByRole("list", { name: "Compatibility results" }).getByRole("listitem");
  const shared = rows.filter({ hasText: "queue shared in vhost /compatibility" });
  await expect(shared.getByText("Rejected by default")).toBeVisible();
  await expect(rows.filter({ hasText: "queue exclusive in vhost /compatibility" }).getByText("Not affected by this rule")).toBeVisible();
  const unknown = rows.filter({ hasText: "queue unknown in vhost /compatibility" });
  await expect(unknown.getByText("Indeterminate")).toBeVisible();
  await expect(unknown.getByText("Queue exclusivity evidence is missing.")).toBeVisible();
  await shared.getByRole("button", { name: "Reveal queue shared in vhost /compatibility" }).press("Enter");
  const sharedId = graph.nodes.find((node) => node.data.name === "shared")!.id;
  await expect(page.getByRole("region", { name: "Resource details" }).getByText(sharedId, { exact: true })).toBeVisible();
  await expect(queues).toBeChecked();

  await page.getByRole("tab", { name: tab }).click();
  await expect(shared.getByText("Rejected by default")).toBeVisible();
  await rule.selectOption("binding_durability");
  await expect(setting).toHaveCount(0);
  await expect(panel.getByText("Semi-durable", { exact: true })).toBeVisible();
  const dangling = rows.filter({ hasText: "MISSING queue missing in vhost /compatibility" });
  await expect(dangling).toHaveCount(2);
  await expect(dangling.getByText("Unknown", { exact: true })).toHaveCount(2);
  await expect(dangling.getByText(/Destination durability evidence missing/)).toHaveCount(2);
  const missingIds = new Set(graph.nodes.filter((node) => node.data.isMissing).map((node) => node.id));
  const parallel = graph.edges.filter((edge) => edge.type === "binding" && missingIds.has(edge.target));
  expect(parallel).toHaveLength(2);
  for (const edge of parallel) {
    await dangling.getByRole("button", { name: new RegExp(`^Binding ${edge.id} ·`) }).press("Enter");
    await expect(page.getByRole("region", { name: "Relationship details" }).getByText(edge.id, { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: tab }).click();
  }

  await page.setViewportSize({ width: 320, height: 740 });
  const narrowRule = (await rule.boundingBox())!;
  expect(narrowRule.x).toBeGreaterThanOrEqual(0);
  expect(narrowRule.x + narrowRule.width).toBeLessThanOrEqual(320);
  await rule.selectOption("rabbitmq_4_3_queue_declaration");
  await expect(setting).toBeVisible();
  await expect(shared.getByText("Rejected by default")).toBeVisible();
});

test("checks topic binding redeclaration against a target release and reveals an exact dangling edge", async ({ page }) => {
  const analysisId = "topic-binding-compatibility";
  await page.goto("/");
  const graphResponse = page.waitForResponse((response) =>
    isApiResponse(response, "GET", "/api/topology") && new URL(response.url()).searchParams.get("analysis_id") === analysisId,
  );
  await page.getByRole("combobox", { name: "Capture" }).selectOption(`static:${analysisId}`);
  const graph: TopologyResponse = await (await graphResponse).json();
  await layoutReady(page);
  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  await queues.uncheck();
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);
  const tab = "Declaration compatibility";
  await openResultsTab(page, tab);
  const panel = page.getByRole("tabpanel", { name: tab });
  const rule = panel.getByRole("combobox", { name: "Compatibility rule" });
  await expect(panel.getByText("No non-durable classic queues in this capture.")).toBeVisible();
  await rule.selectOption("topic_binding_wildcard_limit");
  const target = panel.getByRole("textbox", { name: "Target RabbitMQ version" });
  const filter = panel.getByRole("combobox", { name: "Show bindings" });
  await expect(target).toHaveValue("4.4.2");
  await expect(panel.getByText("Captured broker versions: 4.2.9")).toBeVisible();
  await expect(panel.getByText("Target 4.4.2 · Verified · Wildcard limit: 2")).toBeVisible();
  const rows = panel.getByRole("list", { name: "Compatibility results" }).getByRole("listitem");
  await expect(rows.filter({ hasText: "a.#.b.#.c#" }).getByText(/# wildcards: 2/)).toBeVisible();
  await expect(rows.filter({ hasText: "a.#.b.#.c#" }).getByText("Within limit")).toBeVisible();
  await expect(panel.getByText(/Binding key: Withheld/)).toBeVisible();
  await expect(rows.filter({ hasText: "direct-entry" })).toHaveCount(0);

  await target.fill("4.3.4");
  await target.press("Enter");
  await expect(panel.getByText("Target 4.3.4 · Verified · No wildcard cap")).toBeVisible();
  await expect(target).toBeFocused();
  const dangling = rows.filter({ hasText: "MISSING queue absent-queue in vhost /compatibility" });
  await expect(dangling.getByText("Within limit")).toHaveCount(2);

  await target.fill("4.4.3");
  await target.press("Enter");
  await filter.selectOption("indeterminate");
  await expect(panel.getByText("Target 4.4.3 · Unverified release")).toBeVisible();
  await expect(panel.getByText("Target release unverified", { exact: true })).toHaveCount(6);
  await expect(panel.getByText("Source type unknown", { exact: true })).toBeVisible();

  await target.fill("4.3.5");
  await target.press("Enter");
  await filter.selectOption("exceeds_limit");
  await expect(panel.getByText("Target 4.3.5 · Verified · Wildcard limit: 2")).toBeVisible();
  await expect(panel.getByRole("status")).toHaveText("Bindings 1–4 of 4");
  expect(await viewport.evaluate((element) => element.style.transform)).toBe(transform);

  const missing = graph.nodes.find((node) => node.data.name === "absent-queue" && node.data.isMissing)!;
  const [first, second] = graph.edges.filter((edge) => edge.target === missing.id);
  await dangling.getByRole("button", { name: new RegExp(`^Reveal Binding ${first.id} ·`) }).press("Enter");
  const details = page.getByRole("region", { name: "Relationship details" });
  await expect(details.getByText(first.id, { exact: true })).toBeVisible();
  await expect(queues).toBeChecked();
  await page.getByRole("tab", { name: tab }).click();
  await expect(target).toHaveValue("4.3.5");
  await expect(filter).toHaveValue("exceeds_limit");
  await dangling.getByRole("button", { name: new RegExp(`^Binding ${second.id} ·`) }).press("Enter");
  await expect(details.getByText(second.id, { exact: true })).toBeVisible();
});

test("reviews SDK dead-letter evidence and reveals captured queues", async ({ page }) => {
  let starts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/routing-runs/dead-letter-coverage") {
      starts += 1;
    }
  });
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture" }).selectOption("static:routing-dead-letter");
  await layoutReady(page);
  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  await queues.uncheck();
  expect(starts).toBe(0);
  await openResultsTab(page, "Dead-letter coverage");
  const panel = page.getByRole("tabpanel", { name: "Dead-letter coverage" });
  await expect(panel.getByText("Queues 1–7 of 7")).toBeVisible();
  expect(starts).toBe(1);
  const rows = panel.getByRole("list", { name: "Queue dead-letter evidence" }).locator(":scope > li");
  function row(queue: string) {
    return rows.filter({ has: page.getByText(`Evidence for ${queue} · vhost /`, { exact: true }) });
  }
  await expect(row("dead-target")).toContainText("No dead-letter exchange configured");
  await expect(row("missing-source")).toContainText("Dead-letter exchange missing from capture");
  await expect(row("unmatched-source")).toContainText("No matching destination");
  await expect(row("stream-source")).toContainText("Inapplicable to stream queues");
  const unknown = row("unknown-source");
  await expect(unknown).toContainText("Routing undetermined");
  await unknown.locator("summary").click();
  await expect(unknown.getByText("Original message routing keys (no override)")).toBeVisible();
  await expect(unknown.getByText(/Original message routing keys or a binding key are unavailable/)).toBeVisible();
  const partial = row("partial-source");
  await partial.locator("summary").click();
  await expect(partial.getByText("Not captured", { exact: true })).toBeVisible();
  await expect(partial.getByText("unverified-dead · vhost /", { exact: true })).toBeVisible();
  await expect(partial.getByRole("button", { name: /unverified-dead/ })).toHaveCount(0);

  const policy = row("policy-source");
  await expect(policy).toContainText("Destination possible");
  await policy.locator("summary").press("Enter");
  await expect(policy.getByText("Empty key", { exact: true })).toBeVisible();
  await expect(policy.getByRole("button", { name: "dead · vhost /", exact: true })).toBeVisible();
  await policy.getByRole("button", { name: "Reveal dead-target · vhost /", exact: true }).press("Enter");
  const inspector = page.getByRole("region", { name: "Resource details" });
  await expect(inspector.getByText("dead-target", { exact: true })).toBeVisible();
  await expect(queues).toBeChecked();
  await page.getByRole("tab", { name: "Dead-letter coverage" }).click();
  await expect(policy.getByText("Empty key", { exact: true })).toBeVisible();
  expect(starts).toBe(1);
  await policy.getByRole("button", { name: "policy-source · vhost /", exact: true }).click();
  await expect(inspector.getByText("policy-source", { exact: true })).toBeVisible();
});

test("keeps the dead-letter exchange and independently established destinations when keys conflict", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture" }).selectOption("static:routing-dead-letter-key-conflict");
  await layoutReady(page);
  await openResultsTab(page, "Dead-letter coverage");
  const panel = page.getByRole("tabpanel", { name: "Dead-letter coverage" });
  const rows = panel.getByRole("list", { name: "Queue dead-letter evidence" }).locator(":scope > li");
  for (const [exchangeType, status] of [["direct", "Routing undetermined"], ["fanout", "Destination possible"]]) {
    const summary = page.getByText(`Evidence for ${exchangeType}-source · vhost /`, { exact: true });
    const row = rows.filter({ has: summary });
    await expect(row.getByText(status, { exact: true })).toBeVisible();
    await row.locator("summary").press("Enter");
    await expect(summary).toBeFocused();
    await expect(row.getByRole("button", { name: `dead-${exchangeType} · vhost /`, exact: true })).toBeVisible();
    await expect(row.getByText("Conflicting routing-key evidence", { exact: true })).toBeVisible();
    await expect(row.getByText(/Captured policy evidence disagrees on the dead-letter routing key/)).toBeVisible();
    await expect(row.getByText(/no override/i)).toHaveCount(0);
    if (exchangeType === "fanout") {
      await expect(row.getByRole("button", { name: "dead-target · vhost /", exact: true })).toBeVisible();
    } else {
      await expect(row.getByText("None established", { exact: true })).toBeVisible();
    }
  }
});

test("shows TTL and expiry from observed quorum arguments", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture" }).selectOption("static:queue-limits-missing-arguments");
  await layoutReady(page);
  await openResultsTab(page, "Queue limits and stream retention");
  const panel = page.getByRole("tabpanel", { name: "Queue limits and stream retention" });
  await panel.getByText("Limits and evidence for events · vhost /ops", { exact: true }).press("Enter");
  for (const value of [3000, 8000]) {
    await expect(panel.getByText(`${value} ms`, { exact: true })).toBeVisible();
    await expect(panel.getByText(`Observed queue argument · ${value}`, { exact: true })).toBeVisible();
  }
});

test("searches queue limits and shows the evidence available in each capture", async ({ page }) => {
  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture" });
  await capture.selectOption("static:queue-limits");
  await layoutReady(page);
  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  await queues.uncheck();
  await openResultsTab(page, "Queue limits and stream retention");
  const panel = page.getByRole("tabpanel", { name: "Queue limits and stream retention" });
  const vhost = panel.getByRole("searchbox", { name: "Virtual Host", exact: true });
  const name = panel.getByRole("searchbox", { name: "Queue name", exact: true });
  const rows = panel.getByRole("list", { name: "Captured queue limits" }).locator(":scope > li");
  function row(queue: string, host: string) {
    return rows.filter({ has: page.getByText(`Limits and evidence for ${queue} · vhost ${host}`, { exact: true }) });
  }

  await expect(panel.getByRole("status")).toHaveText("Queues 1–5 of 5");
  const [hostBox, nameBox] = await Promise.all([vhost.boundingBox(), name.boundingBox()]);
  expect(hostBox!.width).toBeLessThanOrEqual(280);
  expect(nameBox!.width).toBeCloseTo(hostBox!.width, 0);
  expect(nameBox!.y).toBeCloseTo(hostBox!.y, 0);
  expect(nameBox!.x - hostBox!.x - hostBox!.width).toBeLessThanOrEqual(16);
  await vhost.fill("PAY");
  await name.fill("EVENTS");
  await name.press("Enter");
  await expect(panel.getByRole("status")).toHaveText("Queues 1–2 of 2");
  const classic = row("events", "/payments");
  await classic.locator("summary").press("Enter");
  await expect(classic.getByText("1000 ms", { exact: true })).toBeVisible();
  await expect(classic.getByText("Effective policy · 1000")).toBeVisible();
  await expect(classic.getByText("Regular policy (short-events) · 1000")).toBeVisible();

  const stream = row("events-archive", "/payments");
  await stream.locator("summary").click();
  await expect(stream.getByText(/Stream retention configured/)).toBeVisible();
  await expect(stream.getByText("7200000 ms", { exact: true })).toBeVisible();
  await expect(stream.getByText("9007199254740993 bytes", { exact: true })).toBeVisible();
  await expect(stream.getByText("Queue argument · 2h")).toBeVisible();
  await expect(stream.getByText("Inapplicable", { exact: true }).first()).toBeVisible();

  await vhost.fill("OPS");
  await panel.getByRole("button", { name: "Search queues" }).click();
  await expect(panel.getByRole("status")).toHaveText("Queues 1–1 of 1");
  const quorum = row("events", "/ops");
  const limitsToggle = quorum.getByText("Limits and evidence for events · vhost /ops", { exact: true });
  const limits = limitsToggle.locator("..");
  await limitsToggle.click();
  await expect(limits.getByText("30000 ms", { exact: true })).toBeVisible();
  await expect(limits.getByText("8192 bytes", { exact: true })).toBeVisible();
  await expect(limits.getByText("reject-publish", { exact: true })).toBeVisible();
  await expect(limits.getByText("Unset", { exact: true }).first()).toBeVisible();
  await quorum.getByRole("button", { name: "Reveal events · vhost /ops", exact: true }).press("Enter");
  const inspector = page.getByRole("region", { name: "Resource details" });
  await expect(inspector.getByText("/ops", { exact: true })).toBeVisible();
  await expect(inspector.getByText("quorum", { exact: true })).toBeVisible();
  await expect(queues).toBeChecked();

  await capture.selectOption("static:queue-limits-definitions");
  await openResultsTab(page, "Queue limits and stream retention");
  await classic.locator("summary").click();
  await expect(classic.getByText("Unknown", { exact: true }).first()).toBeVisible();
  await expect(classic.getByText("Queue argument · 4000")).toBeVisible();
  await expect(classic.getByText("Selected policy missing from the capture").first()).toBeVisible();
  await stream.locator("summary").click();
  await expect(stream.getByText("9007199254740993 bytes", { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const searchFields = vhost.or(name);
  await expect(searchFields.first()).toHaveAccessibleName("Virtual Host");
  // Compare both fields at the same scroll position after resizing.
  const [narrowHost, narrowName] = await searchFields.evaluateAll((fields) =>
    fields.map((field) => {
      const { top, bottom, left, right } = field.getBoundingClientRect();
      return { top, bottom, left, right };
    }));
  expect(narrowName.top).toBeGreaterThanOrEqual(narrowHost.bottom);
  for (const field of [narrowHost, narrowName]) {
    expect(field.left).toBeGreaterThanOrEqual(0);
    expect(field.right).toBeLessThanOrEqual(390);
  }
});

test("reads stream segment size evidence separately from retention through FastAPI", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture" }).selectOption("static:stream-segment-size");
  await layoutReady(page);
  const payments = page.getByRole("group", { name: "Vhost scope" })
    .getByRole("checkbox", { name: "/payments", exact: true });
  await payments.uncheck();
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);

  await openResultsTab(page, "Queue limits and stream retention");
  const panel = page.getByRole("tabpanel", { name: "Queue limits and stream retention" });
  const rows = panel.getByRole("list", { name: "Captured queue limits" }).locator(":scope > li");
  const archiveToggle = page.getByText("Limits and evidence for events-archive · vhost /payments", { exact: true });
  const archive = rows.filter({ has: archiveToggle });
  await archiveToggle.press("Enter");
  await expect(archiveToggle).toBeFocused();
  await expect(archive.getByText(/Stream retention configured/)).toBeVisible();
  await expect(archive.getByText("7200000 ms", { exact: true })).toBeVisible();
  await expect(archive.getByText("9007199254740993 bytes", { exact: true })).toBeVisible();
  const segment = archive.getByText("Stream segment size at creation", { exact: true }).locator("..");
  await expect(segment.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(segment.getByText("Declared", { exact: true })).toBeVisible();
  await expect(segment.getByText("Observed", { exact: true })).toBeVisible();
  await expect(segment.getByText("1048576 bytes", { exact: true })).toHaveCount(2);
  await expect(segment.getByText(/configuration RabbitMQ used when it created this stream is missing/)).toBeVisible();

  const unboundedToggle = page.getByText("Limits and evidence for unbounded · vhost /ops", { exact: true });
  const unbounded = rows.filter({ has: unboundedToggle });
  await unboundedToggle.press("Enter");
  await expect(unbounded.getByText(/Stream retention unset/)).toBeVisible();
  const unboundedSegment = unbounded.getByText("Stream segment size at creation", { exact: true }).locator("..");
  await expect(unboundedSegment.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(unboundedSegment.getByText("4194304 bytes", { exact: true })).toHaveCount(2);
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(transform);

  await archive.getByRole("button", { name: "Reveal events-archive · vhost /payments", exact: true }).press("Enter");
  const details = page.getByRole("region", { name: "Resource details" });
  await expect(details.getByText("events-archive", { exact: true })).toBeVisible();
  await expect(details.getByText("/payments", { exact: true })).toBeVisible();
  await expect(payments).toBeChecked();
});

test("reads stream initial offset conflicts and exact log positions through FastAPI", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Capture" }).selectOption("static:stream-initial-offset");
  await layoutReady(page);
  const payments = page.getByRole("group", { name: "Vhost scope" })
    .getByRole("checkbox", { name: "/payments", exact: true });
  await payments.uncheck();
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);

  await openResultsTab(page, "Queue limits and stream retention");
  const panel = page.getByRole("tabpanel", { name: "Queue limits and stream retention" });
  await expect(panel.getByRole("status")).toHaveText("Queues 1–5 of 5");
  await panel.getByRole("searchbox", { name: "Queue name" }).fill("EVENTS-ARCHIVE");
  await panel.getByRole("button", { name: "Search queues" }).press("Enter");
  await expect(panel.getByRole("status")).toHaveText("Queues 1–2 of 2");

  for (const vhost of ["/payments", "/ops"]) {
    const disclosure = panel.getByText(`Limits and evidence for events-archive · vhost ${vhost}`, { exact: true });
    const row = disclosure.locator("../..");
    await disclosure.press("Enter");
    await expect(disclosure).toBeFocused();
    const offset = row.getByText("Stream initial offset (log position)", { exact: true }).locator("..");
    for (const [term, value] of [
      ["Applied at creation", "Unknown"],
      ["Declared", vhost === "/payments" ? "0" : "4611686018427387903"],
      ["Observed", vhost === "/payments" ? "42" : "4611686018427387903"],
    ]) {
      const reading = offset.getByText(term, { exact: true }).locator("xpath=following-sibling::dd[1]").locator("strong");
      await expect(reading).toHaveText(value);
    }
    const conflict = offset.getByText("Declared and observed arguments conflict.");
    if (vhost === "/payments") {
      await expect(conflict).toBeVisible();
      await expect(offset.getByText("conflicting_evidence", { exact: true })).toBeVisible();
      await expect(row.getByText(/Stream retention configured/)).toBeVisible();
      await expect(row.getByText("7200000 ms", { exact: true })).toBeVisible();
      await expect(row.getByText("9007199254740993 bytes", { exact: true })).toBeVisible();
    } else {
      await expect(conflict).toHaveCount(0);
      await expect(row.getByText(/Stream retention unset/)).toBeVisible();
    }
  }

  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(transform);
  await panel.getByRole("button", { name: "Reveal events-archive · vhost /payments", exact: true }).press("Enter");
  const details = page.getByRole("region", { name: "Resource details" });
  await expect(details.getByText("events-archive", { exact: true })).toBeVisible();
  await expect(details.getByText("/payments", { exact: true })).toBeVisible();
  await expect(payments).toBeChecked();
});

test("reads quorum delivery and consumer timeout evidence by keyboard and reveals the exact queue", async ({ page }) => {
  const fixture = (role: string) => resolve(import.meta.dirname, `fixtures/static/quorum-resilience.${role}.json`);
  const definitions = JSON.parse(await readFile(fixture("definitions"), "utf8"));
  const observations = JSON.parse(await readFile(fixture("queues"), "utf8"));
  definitions.queues[0].arguments["x-delayed-retry-type"] = "all";
  observations[0].arguments["x-delayed-retry-type"] = "all";
  const jsonFile = (name: string, value: unknown) =>
    ({ name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });
  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("quorum-delivery");
  await dialog.getByLabel("Definitions export").setInputFiles(jsonFile("definitions.json", definitions));
  await dialog.getByLabel("Queue observations").setInputFiles(jsonFile("queues.json", observations));
  await dialog.getByLabel("Exchange observations").setInputFiles(fixture("exchanges"));
  await dialog.getByRole("button", { name: "Upload capture" }).press("Enter");
  await expect(dialog.getByText("Uploaded quorum-delivery.", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await layoutReady(page);
  const scope = page.getByRole("group", { name: "Vhost scope" });
  const paymentsVhost = scope.getByRole("checkbox", { name: "/payments", exact: true });
  await paymentsVhost.uncheck();
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);

  await openResultsTab(page, "Queue limits and stream retention");
  const panel = page.getByRole("tabpanel", { name: "Queue limits and stream retention" });
  const rows = panel.getByRole("list", { name: "Captured queue limits" }).locator(":scope > li");
  const findRow = (queue: string, vhost: string) =>
    rows.filter({ has: page.getByText(`Limits and evidence for ${queue} · vhost ${vhost}`, { exact: true }) });
  const payments = findRow("orders", "/payments");
  const ops = findRow("orders", "/ops");
  const paymentsDelivery = payments.getByLabel("Quorum delivery for orders · vhost /payments", { exact: true });
  const opsDelivery = ops.getByLabel("Quorum delivery for orders · vhost /ops", { exact: true });
  const value = (row: Locator, field: string) =>
    row.getByText(field, { exact: true }).locator("..").locator("dd > strong");
  await expect(findRow("classic-orders", "/ops").getByText("Quorum delivery", { exact: true })).toHaveCount(0);
  await paymentsDelivery.press("Enter");
  await expect(paymentsDelivery).toBeFocused();
  await expect(value(payments, "Delivery limit")).toHaveText("20");
  await expect(value(payments, "Delivery count basis")).toHaveText("failed");
  await expect(value(payments, "Configured retry type")).toHaveText("all");
  await expect(value(payments, "Effective retry type")).toHaveText("Disabled");
  await expect(payments.getByText("retry_disabled_without_minimum", { exact: true })).toBeVisible();
  for (const [label, duration] of [["Consumer acknowledgement timeout", "120000 ms"],
    ["Disconnected consumer timeout", "60000 ms"]]) {
    await expect(value(payments, label)).toHaveText(duration);
    await expect(payments.getByRole("list", { name: `${label} evidence` })).toHaveText(`Queue argument · ${duration}`);
  }
  await opsDelivery.press("Enter");
  await expect(value(ops, "Configured retry type")).toHaveText("Disabled");
  await expect(ops.getByText("retry_disabled_without_minimum", { exact: true })).toHaveCount(0);
  await expect(value(ops, "Consumer acknowledgement timeout")).toHaveText("Unknown");
  await expect(value(ops, "Disconnected consumer timeout")).toHaveText("Unknown");
  await expect(ops.getByText("broker_default_not_captured", { exact: true })).toHaveCount(2);
  await expect(opsDelivery).toBeFocused();
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(transform);

  await payments.getByRole("button", { name: "Reveal orders · vhost /payments", exact: true }).press("Enter");
  const details = page.getByRole("region", { name: "Resource details" });
  await expect(details.getByText("orders", { exact: true })).toBeVisible();
  await expect(details.getByText("/payments", { exact: true })).toBeVisible();
  await expect(paymentsVhost).toBeChecked();
});

test("inspects policy declarations and broker selections independently", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture" });
  await capture.selectOption("static:policy-inventory");
  await layoutReady(page);
  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  await queues.uncheck();
  await openResultsTab(page, "Policy inventory");
  const panel = page.getByRole("tabpanel", { name: "Policy inventory" });
  const declarations = panel.getByRole("region", { name: "Declared policies" });
  const selections = panel.getByRole("region", { name: "Observed selections" });
  const rows = selections.getByRole("list", { name: "Resource policy selections" }).getByRole("listitem");
  const allObservations = selections.getByRole("button", { name: "View all resource observations" });
  const selectPolicy = (label: string) => declarations.getByRole("button", { name: label, exact: true });

  await expect(declarations.getByRole("listitem")).toHaveCount(4);
  await expect(page.getByRole("tab", { name: "Policy inventory", exact: true })).toBeFocused();
  await expect(rows).toHaveCount(0);
  expect(await textContrast(allObservations)).toBeGreaterThanOrEqual(4.5);
  await allObservations.click();
  await expect(rows.filter({ hasText: "Queue events-null · vhost /east" })).toHaveText([
    /Regular policy · No policy selected \(observed\)/,
    /Operator policy · Selection evidence unavailable/,
  ]);
  const pattern = declarations.getByText("^events", { exact: true }).first();
  await expect(pattern).toBeVisible();
  expect(await pattern.evaluate((code) => {
    const label = code.closest("dd")?.previousElementSibling;
    return label?.tagName === "DT" && label.getBoundingClientRect().bottom <= code.getBoundingClientRect().top;
  })).toBe(true);
  await expect(declarations.getByText("opaque-policy-value")).toHaveCount(0);

  await selectPolicy("Regular policy shared · vhost /east").press("Enter");
  await expect(rows).toHaveCount(3);
  await expect(rows.getByRole("button", { name: "Exchange events · vhost /east", exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: "observation-only" })).toContainText("Unavailable in the current topology.");
  await rows.getByRole("button", { name: "Reveal Queue events · vhost /east", exact: true }).press("Enter");
  const inspector = page.getByRole("region", { name: "Resource details" });
  await expect(inspector.getByText("/east", { exact: true })).toBeVisible();
  await expect(queues).toBeChecked();

  await page.getByRole("tab", { name: "Policy inventory" }).click();
  await expect(rows).toHaveCount(3);
  await selectPolicy("Operator policy shared · vhost /east").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.getByRole("button", { name: "Queue events · vhost /east", exact: true })).toBeVisible();
  await selectPolicy("Regular policy shared · vhost /west").click();
  await expect(rows.getByRole("button", { name: "Queue events · vhost /west", exact: true })).toBeVisible();

  await capture.selectOption("static:policy-inventory-definitions");
  await openResultsTab(page, "Policy inventory");
  await expect(rows).toHaveCount(0);
  await selectPolicy("Regular policy shared · vhost /east").click();
  await expect(selections.getByRole("status")).toHaveText("No confirmed selections for this policy in this capture.");
  await allObservations.click();
  await expect(rows).toHaveCount(12);
  await expect(selections.getByText(/Selection evidence unavailable/)).toHaveCount(12);
  await expect(selections.getByText(/No policy selected/)).toHaveCount(0);
});

test("inspects policy exchange references and potential ties in the selected capture", async ({ page }) => {
  await page.goto("/");
  const capture = page.getByRole("combobox", { name: "Capture" });
  await capture.selectOption("static:policy-findings");
  await layoutReady(page);
  const exchanges = page.getByRole("checkbox", { name: /Exchanges/ });
  await exchanges.uncheck();
  await openResultsTab(page, "Policy inventory");
  const panel = page.getByRole("tabpanel", { name: "Policy inventory" });
  await panel.getByRole("button", { name: "Findings", exact: true }).press("Enter");
  const findings = panel.getByRole("region", { name: "Policy findings" });
  const missing = findings.getByRole("listitem").filter({ hasText: "unused-alternate" });
  await expect(missing.getByText("Missing", { exact: true })).toBeVisible();
  await expect(missing.getByText("Exchange absent-alternate · vhost /audit", { exact: true })).toBeVisible();
  const captured = findings.getByRole("listitem").filter({ hasText: "policy orders-a" });
  await expect(captured.getByText("Present", { exact: true })).toBeVisible();
  await captured.getByRole("button", { name: "Reveal Exchange errors-a · vhost /audit" }).press("Enter");
  const inspector = page.getByRole("region", { name: "Resource details" });
  await expect(inspector.getByText("errors-a", { exact: true })).toBeVisible();
  await expect(exchanges).toBeChecked();

  await page.getByRole("tab", { name: "Policy inventory", exact: true }).click();
  await expect(missing.getByText("Missing", { exact: true })).toBeVisible();
  const kind = findings.getByRole("combobox", { name: "Finding type" });
  await kind.selectOption("priority_tie");
  const tie = findings.locator("details").filter({ hasText: "Potential tie" });
  await tie.locator("summary").press("Enter");
  const difference = tie.getByRole("row").filter({ hasText: "dead-letter-exchange" });
  await expect(difference.getByRole("button", { name: "Exchange errors-a · vhost /audit" })).toBeVisible();
  await expect(difference.getByRole("button", { name: "Exchange errors-b · vhost /audit" })).toBeVisible();
  await expect(difference).toContainText("Classic queues, Quorum queues");
  await expect(tie.getByRole("list", { name: "Broker-observed selections for orders-a" })).toContainText("orders-primary");
  await expect(tie.getByRole("list", { name: "Broker-observed selections for orders-b" })).toContainText("orders-secondary");

  await capture.selectOption("static:policy-findings-definitions");
  await openResultsTab(page, "Policy inventory");
  await panel.getByRole("button", { name: "Findings", exact: true }).click();
  await expect(kind).toHaveValue("exchange_reference");
  await expect(missing.getByText("Undetermined", { exact: true })).toBeVisible();
  await expect(missing.getByText("Exchange absent-alternate · vhost /audit", { exact: true })).toBeVisible();
  await expect(captured).toHaveCount(0);
});

test("loads the catalogue and runs real analyses over plain HTTP on a private hostname", async ({
  page,
  baseURL,
}) => {
  const origin = new URL("/", baseURL);
  origin.hostname = "topology.test";
  await page.goto(origin.href);
  expect(await page.evaluate(() => isSecureContext)).toBe(false);
  await expect(page.getByRole("combobox", { name: "Capture" })).toHaveValue("static:e2e-static-cycle");

  const scc = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/scc-runs"));
  await openResultsTab(page, "Components");
  await page.getByRole("button", { name: "Run cyclic components" }).click();
  expect((await scc).status()).toBe(202);
  await expect(page.getByRole("status", { name: "Cyclic-component operation status" })).toContainText("1 cyclic component found.");

  const cycle = page.waitForResponse((response) => isApiResponse(response, "POST", "/api/cycle-runs"));
  await openResultsTab(page, "Cycles");
  await page.getByRole("button", { name: "Run structural cycles" }).click();
  expect((await cycle).status()).toBe(202);
  await expect(page.getByRole("status", { name: "Structural-cycle operation status" })).toContainText("1 structural cycle found.");
});

test("traces the captured shovel path and reveals its other inputs one hop at a time", async ({ page }) => {
  const graphResponse = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology"));
  await page.goto("/");
  const initial: TopologyResponse = await (await graphResponse).json();
  expect(initial.traceSupported).toBe(true);

  const queue = (name: string, vhost: string) => ({
    name, vhost, durable: true, auto_delete: false, arguments: { "x-queue-type": "classic" },
  });
  const exchange = (name: string) => ({
    name, vhost: "destination", type: "fanout", durable: true, auto_delete: false,
    internal: false, arguments: {},
  });
  const shovel = (name: string, source: string) => ({
    name, vhost: "origin", component: "shovel",
    value: { "src-uri": "amqp:///origin", "src-queue": source,
      "dest-uri": "amqp:///destination", "dest-exchange": "fanout" },
  });
  const binding = (source: string, destination: string) => ({
    source, destination, vhost: "destination", destination_type: "queue", routing_key: "", arguments: {},
  });
  const definitions = {
    vhosts: [{ name: "origin" }, { name: "destination" }],
    policies: [],
    queues: [queue("Queue A", "origin"), queue("Queue B", "origin"),
      queue("Destination one", "destination"), queue("Destination two", "destination")],
    exchanges: [exchange("fanout"), exchange("other exchange")],
    parameters: [shovel("primary shovel", "Queue A"), shovel("other shovel", "Queue B")],
    bindings: [binding("fanout", "Destination one"), binding("fanout", "Destination two"),
      binding("other exchange", "Destination one")],
  };
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-trace");
  await dialog.getByLabel("Definitions export").setInputFiles({
    name: "trace.definitions.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(definitions)),
  });
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-trace.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await layoutReady(page);

  const canvas = page.locator(".topology-canvas");
  const resource = (label: string) => canvas.getByRole("button", { name: `Inspect ${label}` });
  const root = resource("queue Queue A, vhost origin");
  const fanout = resource("exchange fanout, vhost destination");
  const otherShovel = resource("shovel other shovel, vhost origin");
  const otherExchange = resource("exchange other exchange, vhost destination");
  const otherQueue = resource("queue Queue B, vhost origin");
  const destination = resource("queue Destination one, vhost destination");
  const secondDestination = resource("queue Destination two, vhost destination");
  const destinationVhost = page.getByRole("checkbox", { name: "destination", exact: true });
  const search = page.getByRole("searchbox", { name: "Resource name" });
  await search.fill("Queue A");
  await page.getByRole("group", { name: "Visible resource matches" })
    .getByRole("button", { name: "queue Queue A, vhost origin" }).click();
  await expect.poll(() => root.evaluate(horizontalGraphCenterOffset)).toBeLessThan(3);
  await expect(otherExchange).toBeVisible();
  await destinationVhost.uncheck();
  await expect(destination).toHaveCount(0);
  const controls = page.getByRole("form", { name: "Trace controls" });
  const depth = controls.getByRole("spinbutton", { name: "Depth (hops)" });
  const apply = controls.getByRole("button", { name: "Apply trace" });
  const otherInputs = page.getByRole("checkbox", { name: "Show other inputs" });
  const presentation = page.getByRole("region", { name: "Graph presentation" });
  const results = page.getByRole("region", { name: "Trace results" });
  const boundaryList = results.getByText("Path ends and depth cutoffs", { exact: true });
  await depth.fill("1");
  await apply.click();
  await expect(resource("shovel primary shovel, vhost origin")).toContainText("More downstream");
  await expect(fanout).toHaveCount(0);
  await expect(results.getByRole("status")).toContainText("2 resources");
  await expect(results.getByRole("status")).toContainText("1 depth cutoff");
  await boundaryList.press("Enter");
  await expect(results.getByRole("heading", { name: "Downstream depth cutoffs" })).toBeVisible();
  await expect(results.getByRole("button", { name: /primary shovel.*origin/i })).toBeVisible();

  await depth.fill("3");
  await apply.click();
  await expect(destination).toContainText("Downstream end");
  await expect(presentation).toContainText("vhost scope");
  await expect(results.getByRole("status")).toContainText("5 resources");
  await expect(results.getByRole("status")).toContainText("2 path ends");
  await expect(results.getByRole("heading", { name: "Downstream depth cutoffs" })).toHaveCount(0);
  await expect(results.getByRole("heading", { name: "Downstream path ends" })).toBeVisible();
  const layoutGeneration = await completedLayoutGeneration(page);
  // Let viewport effects scheduled after fitting run before checking the drawing.
  await page.evaluate(() => new Promise<void>((resolveFrame) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
  }));
  await expect(root).toHaveClass(/resource-node--search-match/);
  expect(await root.evaluate(horizontalGraphCenterOffset)).toBeGreaterThan(30);
  expect(await destination.evaluate((card) => {
    const box = card.getBoundingClientRect();
    const frame = card.closest(".topology-canvas")!.getBoundingClientRect();
    return box.left >= frame.left && box.right <= frame.right &&
      box.top >= frame.top && box.bottom <= frame.bottom;
  })).toBe(true);
  await results.getByRole("button", { name: /Destination one.*destination/ }).press("Enter");
  const inspection = page.getByRole("tabpanel", { name: "Inspection" });
  await expect(inspection.getByText("Destination one", { exact: true })).toBeVisible();
  await expect(inspection.getByText("Downstream end", { exact: true })).toBeVisible();
  await expect.poll(() => destination.evaluate(horizontalGraphCenterOffset)).toBeLessThan(3);
  expect(await completedLayoutGeneration(page)).toBe(layoutGeneration);
  await search.fill("Destination two");
  await expect.poll(() => secondDestination.evaluate(horizontalGraphCenterOffset)).toBeLessThan(3);
  const traceResponse = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology/trace"));
  await apply.click();
  expect((await traceResponse).ok()).toBe(true);
  await expect(canvas).not.toHaveAttribute("data-layout-generation", layoutGeneration);
  await completedLayoutGeneration(page);
  await expect(search).toHaveValue("Destination two");
  await expect(secondDestination).toHaveClass(/resource-node--search-match/);
  await expect.poll(() => secondDestination.evaluate(horizontalGraphCenterOffset)).toBeGreaterThan(30);
  await search.fill("");
  await canvas.getByRole("button", { name: "Fit view" }).click();
  await expect(secondDestination).toBeVisible();
  await expect(otherShovel).toHaveCount(0);
  await expect(otherExchange).toHaveCount(0);
  await fanout.click();
  await otherInputs.check();
  await expect(otherShovel).toBeVisible();
  await expect(otherQueue).toHaveCount(0);
  await otherShovel.click();
  await otherInputs.check();
  await expect(otherQueue).toBeVisible();

  await depth.fill("4");
  await apply.click();
  await expect(presentation).toContainText("4 hops");
  await expect(results.getByRole("status")).toContainText("4 hops.");
  await expect(otherShovel).toBeVisible();
  await expect(otherQueue).toBeVisible();
  await expect(otherInputs).toBeChecked();
  await fanout.click();
  await otherInputs.uncheck();
  await expect(otherShovel).toHaveCount(0);
  await expect(otherQueue).toHaveCount(0);

  await destination.click();
  await otherInputs.check();
  await expect(otherExchange).toBeVisible();
  await expect(controls.getByText("Trace from Queue A (origin)")).toBeVisible();
  await controls.getByRole("combobox", { name: "Direction" }).selectOption("upstream");
  await controls.getByRole("checkbox", { name: "All hops" }).check();
  await apply.click();
  await expect(root).toContainText("Upstream end");
  await expect(fanout).toHaveCount(0);

  await controls.getByRole("combobox", { name: "Direction" }).selectOption("both");
  await apply.click();
  await expect(root).toContainText("Upstream end");
  await expect(destination).toContainText("Downstream end");
  await expect(otherShovel).toHaveCount(0);

  await controls.getByRole("button", { name: "Clear trace" }).click();
  await expect(results).toHaveCount(0);
  await expect(otherShovel).toBeVisible();
  await expect(destination).toHaveCount(0);
  await expect(destinationVhost).not.toBeChecked();
});

test("lists every resource and relationship in a closed trace", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Inspect exchange loop-x, vhost /" }).click();
  const controls = page.getByRole("form", { name: "Trace controls" });
  await controls.getByRole("checkbox", { name: "All hops" }).check();
  await controls.getByRole("button", { name: "Apply trace" }).click();

  const summary = page.getByRole("region", { name: "Trace results" });
  await expect(summary.getByRole("status")).toContainText("0 path ends, 0 depth cutoffs");
  await summary.getByRole("button", { name: "View trace membership" }).press("Enter");
  const traceTab = page.getByRole("tab", { name: "Trace", exact: true });
  const routingTab = page.getByRole("tab", { name: "Routing expectation", exact: true });
  await expect(traceTab).toBeFocused();
  await traceTab.press("ArrowRight");
  await expect(routingTab).toBeFocused();
  await routingTab.press("ArrowLeft");
  await expect(traceTab).toBeFocused();
  const panel = page.getByRole("tabpanel", { name: "Trace", exact: true });
  const resources = panel.getByRole("region", { name: "Resources" });
  await expect(resources.getByRole("listitem"))
    .toHaveText(["queue loop-q in vhost /", "exchange loop-x in vhost /"]);
  const relationships = panel.getByRole("region", { name: "Relationships" }).getByRole("listitem");
  await expect(relationships).toHaveCount(2);
  await expect(relationships.filter({ hasText: "exchange loop-x in vhost / → queue loop-q in vhost /" }))
    .toContainText("binding");
  await expect(relationships.filter({ hasText: "queue loop-q in vhost / → exchange loop-x in vhost /" }))
    .toContainText("dead letter");

  const generation = await completedLayoutGeneration(page);
  await resources.getByRole("button", { name: "queue loop-q in vhost /" }).press("Enter");
  const inspection = page.getByRole("tabpanel", { name: "Inspection" });
  await expect(inspection.getByText("loop-q", { exact: true })).toBeVisible();
  const card = page.getByRole("button", { name: "Inspect queue loop-q, vhost /" });
  await expect.poll(() => card.evaluate(horizontalGraphCenterOffset)).toBeLessThan(3);
  expect(await completedLayoutGeneration(page)).toBe(generation);
});

test("preserves a trace viewport when exploration filters keep the same drawing", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Inspect exchange loop-x, vhost /" }).click();
  await page.getByRole("button", { name: "Apply trace" }).click();
  const results = page.getByRole("region", { name: "Trace results" });
  await expect(results).toContainText("2 resources, 2 relationships");

  const canvas = page.locator(".topology-canvas");
  const viewport = canvas.locator(".react-flow__viewport");
  const transform = () => viewport.evaluate((element) => element.style.transform);
  const generation = await completedLayoutGeneration(page);
  const fitted = await transform();
  await canvas.getByRole("button", { name: "Zoom in" }).click();
  await expect.poll(transform).not.toBe(fitted);
  const zoomed = await transform();

  await page.getByRole("checkbox", { name: "Queues ▤" }).uncheck();
  await expect(page.getByRole("region", { name: "Graph presentation" }))
    .toContainText("resource visibility");
  await expect(canvas.getByRole("button", { name: "Inspect queue loop-q, vhost /" })).toBeVisible();
  expect(await completedLayoutGeneration(page)).toBe(generation);
  expect(await transform()).toBe(zoomed);
});

test("inspects direct references and traces other inputs on a missing endpoint", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const name = "W".repeat(250);
  const vhost = "M".repeat(250);
  const definitions = {
    vhosts: [{ name: vhost }],
    queues: [{
      name: "orders-q", vhost, durable: true, auto_delete: false,
      arguments: { "x-queue-type": "classic", "x-dead-letter-exchange": "missing-target" },
    }],
    exchanges: [{
      name, vhost, type: "topic", durable: true, auto_delete: false, internal: false,
      arguments: { "alternate-exchange": "missing-target" },
    }],
    bindings: [],
    parameters: [],
    policies: [],
  };
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-missing-trace");
  await dialog.getByLabel("Definitions export").setInputFiles({
    name: "missing-trace.definitions.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(definitions)),
  });
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-missing-trace.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await layoutReady(page);

  const canvas = page.locator(".topology-canvas");
  const missing = canvas.getByRole("button", {
    name: `Inspect missing exchange missing-target, vhost ${vhost}`,
  });
  const deadLetter = canvas.getByRole("button", { name: /^Inspect dead letter relationship/ });
  const controls = page.getByRole("form", { name: "Trace controls" });
  await missing.click();
  await expect(controls).toHaveCount(0);
  const inspection = page.getByRole("tabpanel", { name: "Inspection" });
  const directReferences = inspection.getByRole("button", { name: "Direct references" });
  expect(await textContrast(directReferences)).toBeGreaterThanOrEqual(4.5);
  await directReferences.click();
  const references = inspection.getByRole("list", { name: "Captured direct references" });
  await expect(references.getByText("Dead-letter exchange")).toBeVisible();
  await expect(references.getByText("Alternate exchange")).toBeVisible();
  await references.getByRole("button", { name: `queue orders-q in vhost ${vhost}` }).click();
  await expect(inspection.getByText("orders-q", { exact: true })).toBeVisible();
  await canvas.getByRole("button", { name: `Inspect exchange ${name}, vhost ${vhost}` }).click();
  const heading = controls.getByText(`Trace from ${name} (${vhost})`);
  await expect(heading).toBeVisible();
  expect(await controls.evaluate((form) => form.scrollWidth - form.clientWidth)).toBe(0);

  await controls.getByRole("spinbutton", { name: "Depth (hops)" }).fill("1");
  await controls.getByRole("button", { name: "Apply trace" }).click();
  await expect(page.getByRole("region", { name: "Trace results" })).toContainText("2 resources");
  await expect(deadLetter).toHaveCount(0);
  await layoutReady(page);
  await missing.click();
  const otherInputs = page.getByRole("checkbox", { name: "Show other inputs" });
  await otherInputs.check();
  await expect(deadLetter).toBeVisible();
  await otherInputs.uncheck();
  await expect(deadLetter).toHaveCount(0);
});

test("navigates topology findings to exact parallel edges and shows shovel evidence", async ({ page }) => {
  await page.goto("/");
  const binding = { source: "entry", vhost: "orders", destination: "missing", destination_type: "queue", routing_key: "orders" };
  const capture = {
    vhosts: [{ name: "orders" }, { name: "archive" }],
    queues: [{ name: "idle", vhost: "orders", durable: true, auto_delete: false,
      arguments: { "x-queue-type": "classic" } }],
    exchanges: [{ name: "entry", vhost: "orders", type: "topic", durable: true,
      auto_delete: false, internal: false, arguments: {} }],
    bindings: [
      { ...binding, arguments: { region: "one" } },
      { ...binding, arguments: { region: "two" } },
    ],
    parameters: [{ name: "ship", vhost: "orders", component: "shovel", value: {
      "src-protocol": "amqp091", "src-uri": "amqp://outside.invalid/orders", "src-queue": "idle",
      "dest-protocol": "amqp091", "dest-uri": ["amqp://outside.invalid/orders", "amqp://outside.invalid/archive"],
      "dest-queue": "idle",
    } }],
    policies: [],
  };
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-findings");
  await dialog.getByLabel("Definitions export").setInputFiles({
    name: "findings.definitions.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(capture)),
  });
  const graphResponse = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology"));
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-findings.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  const graph: TopologyResponse = await (await graphResponse).json();
  await layoutReady(page);
  await page.getByRole("checkbox", { name: "Queues ▤" }).uncheck();
  const findingsResponse = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology/findings"));
  await openResultsTab(page, "Topology findings");
  const panel = page.getByRole("tabpanel", { name: "Topology findings" });
  const findings: TopologyFindingsPage = await (await findingsResponse).json();
  expect(findings.snapshotRevision).toBe(graph.snapshotRevision);
  await expect(page.getByRole("tab", { name: "Topology findings", exact: true })).toBeFocused();
  await expect(panel.getByText("The default exchange can still route messages to this queue by name.")).toBeVisible();

  const category = panel.getByRole("combobox", { name: "Finding category" });
  expect((await category.boundingBox())!.width).toBeLessThan((await panel.boundingBox())!.width * 0.4);
  const vhost = panel.getByRole("combobox", { name: "Finding vhost" });
  const [categoryBox, vhostBox] = await Promise.all([category.boundingBox(), vhost.boundingBox()]);
  expect(vhostBox!.y).toBeCloseTo(categoryBox!.y, 0);
  expect(vhostBox!.x).toBeGreaterThan(categoryBox!.x + categoryBox!.width);
  expect(vhostBox!.x - (categoryBox!.x + categoryBox!.width)).toBeLessThanOrEqual(16);
  expect(vhostBox!.width).toBeLessThanOrEqual(320);
  await category.selectOption("shovel_unresolved_vhost");
  await expect(panel.getByRole("status").filter({ hasText: /^Findings / })).toBeVisible();
  await expect(panel.getByText("Source vhost orders · locality unconfirmed. Destination vhost unresolved · locality unconfirmed.")).toBeVisible();
  await category.selectOption("dangling_edge");
  const list = panel.getByRole("list", { name: "Topology findings" });
  const parallel = graph.edges.filter((edge) => edge.type === "binding");
  expect(parallel).toHaveLength(2);
  expect(parallel[0].id).not.toBe(parallel[1].id);
  const second = list.getByRole("button", { name: new RegExp(`^Reveal binding ${parallel[1].id}.*MISSING queue missing`) });
  await second.press("Enter");
  const details = page.getByRole("region", { name: "Relationship details" });
  await expect(details.getByText(parallel[1].id, { exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Queues ▤" })).toBeChecked();
  await layoutReady(page);
  await page.getByRole("tab", { name: "Topology findings" }).click();
  await list.getByRole("button", { name: new RegExp(`^binding ${parallel[0].id} `) }).click();
  await expect(details.getByText(parallel[0].id, { exact: true })).toBeVisible();
});

test("reads shovel acknowledgement and transport and reveals the exact hidden shovel", async ({ page }) => {
  const fixture = resolve(import.meta.dirname, "fixtures/shovel-safety.definitions.json");
  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("shovel-safety");
  await dialog.getByLabel("Definitions export").setInputFiles(fixture);
  const loaded = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology") &&
    new URL(response.url()).searchParams.get("analysis_id") === "shovel-safety");
  await dialog.getByRole("button", { name: "Upload capture" }).press("Enter");
  await expect(dialog.getByText("Uploaded shovel-safety.", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
  const graph: TopologyResponse = await (await loaded).json();
  const shovel = graph.nodes.find((node) => node.data.name === "shovel3.bc")!;
  await layoutReady(page);
  const shovelScope = page.getByRole("checkbox", { name: /^Shovels/ });
  await shovelScope.uncheck();
  await layoutReady(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);

  await openResultsTab(page, "Topology findings");
  const panel = page.getByRole("tabpanel", { name: "Topology findings" });
  const rows = panel.getByRole("list", { name: "Topology findings" }).getByRole("listitem");
  await expect(rows.getByText("Cross-vhost shovel (informational)", { exact: true }).first()).toBeVisible();
  await expect(panel.getByText("Source acknowledgement", { exact: true })).toHaveCount(0);

  const category = panel.getByRole("combobox", { name: "Finding category" });
  const safetyRead = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology/findings") &&
    new URL(response.url()).searchParams.get("kind") === "shovel_safety");
  await category.focus();
  await category.selectOption({ label: "Shovel acknowledgement and transport" });
  const response = await safetyRead;
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const safety: TopologyFindingsPage = await response.json();
  expect(safety.snapshotRevision).toBe(graph.snapshotRevision);
  await expect(category).toHaveValue("shovel_safety");
  await expect(category).toBeFocused();
  await expect(rows).toHaveCount(4);
  const row = (name: string) => rows.filter({
    has: page.getByRole("button", { name: `Reveal shovel ${name} in vhost topology-demo.control`, exact: true }),
  });
  await expect(row("shovel3.ab").getByText("Broker default", { exact: true })).toBeVisible();
  await expect(row("shovel3.ab").getByText("on-confirm", { exact: true })).toBeVisible();
  await expect(row("shovel3.bc").getByText("on-publish", { exact: true })).toBeVisible();
  await expect(row("shovel3.bc").getByText("Network AMQP (plaintext)", { exact: true })).toBeVisible();
  await expect(row("shovel3.bc").getByText("Network AMQPS (TLS)", { exact: true })).toBeVisible();
  await expect(row("shovel3.ca").getByText("Mixed", { exact: true })).toBeVisible();
  await expect(row("shovel3.ca").getByText("Invalid value", { exact: true })).toBeVisible();
  await expect(row("shovel3.noack").getByText("Automatic", { exact: true })).toBeVisible();
  await expect(panel).not.toContainText(/shovel-fixture-|shovel-(source|destination|failover)\.invalid/);
  await expect(panel.getByText(/On-confirm cannot prove exactly-once delivery/)).toBeVisible();

  const vhost = panel.getByRole("combobox", { name: "Finding vhost" });
  await vhost.fill("region-c");
  await vhost.press("ArrowDown");
  await vhost.press("Enter");
  await expect(rows).toHaveCount(2);
  await expect(vhost).toBeFocused();
  await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(transform);

  await row("shovel3.bc").getByRole("button", { name: /^Reveal shovel shovel3\.bc / }).press("Enter");
  const details = page.getByRole("region", { name: "Resource details" });
  await expect(details.getByText(shovel.id, { exact: true })).toBeVisible();
  await expect(shovelScope).toBeChecked();
  await openResultsTab(page, "Topology findings");
  await expect(category).toHaveValue("shovel_safety");
  await expect(rows).toHaveCount(2);
});

test("reveals and inspects both redundant topic bindings from topology findings", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-topic-bindings");
  await dialog.getByLabel("Definitions export").setInputFiles(resolve(import.meta.dirname, "fixtures/topic-bindings.definitions.json"));
  const graphResponse = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology"));
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-topic-bindings.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  const graph: TopologyResponse = await (await graphResponse).json();
  await layoutReady(page);
  await openResultsTab(page, "Topology findings");
  const panel = page.getByRole("tabpanel", { name: "Topology findings" });
  const category = panel.getByRole("combobox", { name: "Finding category" });
  await category.selectOption({ label: "Redundant topic binding" });
  const vhost = panel.getByRole("combobox", { name: "Finding vhost" });
  await expect(vhost).toBeEditable();
  await vhost.click();
  await expect(panel.getByRole("listbox", { name: "Matching virtual hosts" }).getByRole("option"))
    .toHaveText(["All vhosts"]);
  await vhost.fill("ORD");
  await expect(panel.getByRole("option", { name: "All vhosts", exact: true })).toBeVisible();
  const vhostPage = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology/findings") &&
    new URL(response.url()).searchParams.get("vhost") === "orders");
  await vhost.press("ArrowDown");
  await vhost.press("Enter");
  expect((await vhostPage).status()).toBe(200);
  await expect(panel.getByText("Findings 1–1 of 1")).toBeVisible();
  await expect(vhost).toBeFocused();
  await expect(vhost).toHaveValue("orders");
  const list = panel.getByRole("list", { name: "Topology findings" });
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("Topic exchange order-events in vhost orders → queue order-worker in vhost orders");
  await expect(list.getByText(/orders\.updated/)).toHaveCount(0);

  const queues = page.getByRole("checkbox", { name: "Queues ▤" });
  const details = page.getByRole("region", { name: "Relationship details" });
  for (const [label, key] of [["Literal binding", "orders.created"], ["Covering wildcard binding", "orders.#"]]) {
    const edge = graph.edges.find((item) => item.data.routingKey === key)!;
    await queues.uncheck();
    await list.getByRole("button", { name: `Reveal ${label} "${key}"`, exact: true }).press("Enter");
    await expect(details.getByText(edge.id, { exact: true })).toBeVisible();
    await expect(details.getByText(key, { exact: true })).toBeVisible();
    await expect(queues).toBeChecked();
    await page.getByRole("tab", { name: "Topology findings", exact: true }).click();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await vhost.fill("ORD");
  const matches = panel.getByRole("listbox", { name: "Matching virtual hosts" });
  await expect(matches.getByRole("option", { name: "orders", exact: true })).toBeVisible();
  const [categoryBox, fieldBox, popupBox] = await Promise.all([
    category.boundingBox(), vhost.boundingBox(), matches.boundingBox(),
  ]);
  expect(fieldBox!.y).toBeGreaterThanOrEqual(categoryBox!.y + categoryBox!.height);
  expect(popupBox!.x).toBeGreaterThanOrEqual(fieldBox!.x);
  expect(popupBox!.x + popupBox!.width).toBeLessThanOrEqual(fieldBox!.x + fieldBox!.width);
  expect(fieldBox!.x + fieldBox!.width).toBeLessThanOrEqual(390);
});

test("downloads the full SDK topology even when graph filters hide every resource", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 650 });
  const graphResponse = page.waitForResponse((response) => isApiResponse(response, "GET", "/api/topology"));
  await page.goto("/");
  const graph: TopologyResponse = await (await graphResponse).json();
  await layoutReady(page);
  await page.getByRole("button", { name: "Select none", exact: true }).click();
  await expect(page.getByText(/No vhosts selected/)).toBeVisible();

  const exportButton = page.getByRole("button", { name: "Export topology as JSON" });
  await expect(exportButton).toBeInViewport();
  await page.getByRole("banner").screenshot({ path: testInfo.outputPath("export-topology.png") });
  const downloading = page.waitForEvent("download");
  await exportButton.press("Enter");
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("e2e-static-cycle.topology.json");
  const exported = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(exported).toMatchObject({
    schemaVersion: 1,
    source: graph.source,
    analysisId: graph.analysisId,
    snapshotRevision: graph.snapshotRevision,
    captureCompleteness: "definitions_only",
    vhosts: ["/"],
  });
  expect(exported.nodes).toEqual(graph.nodes.map(({ id, type, data }) => ({ id, type, data })));
  expect(exported.edges).toEqual(graph.edges);
  await expect(page.getByText(/No vhosts selected/)).toBeVisible();

  await page.route("**/api/topology/export?*", (route) => route.fulfill({
    status: 409,
    json: { error: { code: "snapshot_revision_mismatch", message: "The selected snapshot revision is no longer current." } },
  }), { times: 1 });
  await exportButton.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("This capture changed or expired. Refresh it before exporting.");
  await page.getByRole("button", { name: "Refresh capture", exact: true }).press("Enter");
  await expect(exportButton).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const width of [1440, 1024]) {
  test(`keeps the real two-node fixture readable after framing at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 768 });
    await page.goto("/");
    await page.waitForFunction(() => {
      const canvas = document.querySelector(".topology-canvas");
      const generation = canvas?.getAttribute("data-layout-generation");
      return generation && generation !== "0" && generation === canvas?.getAttribute("data-layout-completed-generation");
    });
    for (const action of ["initial", "fit"]) {
      if (action === "fit") {
        await page.getByRole("button", { name: /zoom in/i }).click();
        await page.getByRole("button", { name: "Fit view", exact: true }).click();
      }
      const labels = await page.locator(".resource-node__copy strong").evaluateAll((labels) =>
        labels.map((label) => {
          const node = label.closest(".resource-node") as HTMLElement;
          const scale = node.getBoundingClientRect().width / node.offsetWidth;
          return Number.parseFloat(getComputedStyle(label).fontSize) * scale;
        }));
      expect(labels).toHaveLength(2);
      expect(Math.min(...labels)).toBeGreaterThanOrEqual(10);
    }
  });
}

test("finishes framing after a resource moves before the first animation frame", async ({ page }) => {
  // The worker and pointer events can run while viewport framing is paused.
  const startTime = Date.now();
  await page.clock.install({ time: startTime });
  await page.clock.pauseAt(startTime + 60_000);
  await page.goto("/");

  const canvas = page.locator(".topology-canvas");
  const queue = canvas.getByRole("button", { name: "Inspect queue loop-q, vhost /" });
  await expect(queue).toBeVisible();
  await expect(canvas).toHaveAttribute("data-layout-state", "ready");
  await expect(canvas).toHaveAttribute("data-layout-completed-generation", "0");
  const position = () => queue.evaluate((card) =>
    card.closest<HTMLElement>(".react-flow__node")!.style.transform);
  const original = await position();
  const { x, y, width, height } = (await queue.boundingBox())!;
  const center = { x: x + width / 2, y: y + height / 2 };
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x + 15, center.y + 16, { steps: 5 });
  await page.mouse.up();
  await expect.poll(position).not.toBe(original);
  const moved = await position();
  const generation = await canvas.getAttribute("data-layout-generation");

  await page.clock.resume();
  expect(await completedLayoutGeneration(page)).toBe(generation);
  expect(await position()).toBe(moved);

  await page.getByRole("searchbox", { name: "Resource name" }).fill("loop-q");
  await expect.poll(() => queue.evaluate(horizontalGraphCenterOffset)).toBeLessThan(3);
  expect(await completedLayoutGeneration(page)).toBe(generation);
});

test("recenters an already selected search match after fitting the whole graph", async ({ page }) => {
  await page.goto("/");
  const generation = await completedLayoutGeneration(page);
  const viewport = page.locator(".react-flow__viewport");
  const transform = () => viewport.evaluate((element) => (element as HTMLElement).style.transform);
  const fitted = await transform();

  await page.getByRole("searchbox", { name: "Resource name" }).fill("loop-");
  const matches = page.getByRole("group", { name: "Visible resource matches" });
  const queueMatch = matches.getByRole("button", { name: "queue loop-q, vhost /" });
  const queue = page.getByRole("button", { name: "Inspect queue loop-q, vhost /" });
  await queueMatch.click();
  await expect(queueMatch).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => queue.evaluate(horizontalGraphCenterOffset)).toBeLessThan(3);
  const centered = await transform();

  await page.getByRole("button", { name: "Fit view", exact: true }).click();
  await expect.poll(transform).toBe(fitted);
  await queueMatch.click();
  await expect.poll(transform).toBe(centered);
  expect(await completedLayoutGeneration(page)).toBe(generation);
});

test("keeps the newer drawing when a cancelled layout reply arrives late", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    let holdFirstReply = true;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!holdFirstReply || !String(url).includes("topology-layout.worker")) return;
        holdFirstReply = false;
        this.addEventListener("message", (event) => {
          event.stopImmediatePropagation();
          const receive = this.onmessage;
          const held = { deliver: () => receive?.call(this, event), terminated: false };
          const terminate = this.terminate.bind(this);
          this.terminate = () => {
            held.terminated = true;
            terminate();
          };
          window.heldLayoutReply = held;
        }, { once: true });
      }
    };
  });

  await page.goto("/");
  const canvas = page.locator(".topology-canvas");
  await expect(canvas.getByRole("status")).toHaveText("Laying out visible topology…");
  await page.waitForFunction(() => Boolean(window.heldLayoutReply));
  await page.getByRole("checkbox", { name: /^Queues/ }).uncheck();
  const generation = await completedLayoutGeneration(page);
  const exchange = canvas.getByRole("button", { name: "Inspect exchange loop-x, vhost /" });
  await expect(exchange).toBeVisible();
  const camera = canvas.locator(".react-flow__viewport");
  const cameraTransform = () => camera.evaluate((element) => (element as HTMLElement).style.transform);
  const transform = await cameraTransform();

  // Deliver a result already received from the worker across the cancelled request boundary.
  const terminated = await page.evaluate(async () => {
    const held = window.heldLayoutReply!;
    const wasTerminated = held.terminated;
    held.deliver();
    await new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return wasTerminated;
  });
  expect(terminated).toBe(true);
  expect(await completedLayoutGeneration(page)).toBe(generation);
  await expect(canvas.locator(".resource-node")).toHaveCount(1);
  await expect(exchange).toBeVisible();
  expect(await cameraTransform()).toBe(transform);
});

test("recovers from a layout worker load failure through Reset layout", async ({ page }) => {
  await page.route("**/assets/topology-layout.worker-*.js", (route) => route.abort("failed"), { times: 1 });
  await page.goto("/");
  const canvas = page.locator(".topology-canvas");
  await expect(canvas).toHaveAttribute("data-layout-state", "error");
  await expect(canvas.getByRole("status")).toHaveText("The layout worker is unavailable.");

  await page.getByRole("button", { name: "Reset layout" }).click();
  await completedLayoutGeneration(page);
  await expect(canvas.getByText("The layout worker is unavailable.")).toHaveCount(0);
  await expect(canvas.locator(".resource-node")).toHaveCount(2);
});

test("serves the production app through FastAPI and completes a real SDK workflow", async ({
  page,
}) => {
  test.setTimeout(60_000);

  const staticTopologyResponse = page.waitForResponse((response) =>
    isApiResponse(response, "GET", "/api/topology"),
  );
  await page.goto("/");

  const picker = page.getByRole("combobox", { name: "Capture" });
  await expect(page).toHaveTitle("RabbitMQ Topology Analyzer");
  await expect(picker).toHaveValue("static:e2e-static-cycle");
  await expect(page.locator(".topology-canvas")).toHaveAttribute("data-layout-state", "ready");

  const staticTopology = await staticTopologyResponse;
  expect(staticTopology.status()).toBe(200);
  expect(await staticTopology.json()).toMatchObject({
    source: "static",
    analysisId: "e2e-static-cycle",
    cluster: { clusterName: "E2E cycle broker" },
  });
  await expect(page.getByRole("button", { name: "Inspect queue loop-q, vhost /" })).toBeVisible();

  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-session-cycle");
  await dialog.getByLabel("Display label (optional)").fill("E2E session cycle");
  await dialog.getByLabel("Definitions export").setInputFiles(cyclicDefinitions);

  const uploadResponse = page.waitForResponse((response) =>
    isApiResponse(response, "POST", "/api/definitions/upload"),
  );
  await dialog.getByRole("button", { name: "Upload capture" }).click();

  const uploaded = await uploadResponse;
  expect(uploaded.status()).toBe(201);
  expect(await uploaded.json()).toMatchObject({
    analysis: {
      source: "session",
      analysisId: "e2e-session-cycle",
      label: "E2E session cycle",
      cluster: { clusterName: "E2E cycle broker" },
    },
    replaced: false,
  });
  await expect(dialog.getByText("Uploaded E2E session cycle.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();

  await expect(picker).toHaveValue("session:e2e-session-cycle");
  await expect(page.locator(".topology-canvas")).toHaveAttribute("data-layout-state", "ready");
  const snapshotStatus = page.locator(".analysis-picker .snapshot-status");
  await expect(snapshotStatus.getByText("Definitions only", { exact: true })).toBeVisible();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export topology as JSON" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("e2e-session-cycle.topology.json");
  expect(JSON.parse(await readFile(await download.path(), "utf8"))).toMatchObject({
    source: "session",
    analysisId: "e2e-session-cycle",
    label: "E2E session cycle",
  });

  const startResponse = page.waitForResponse((response) =>
    isApiResponse(response, "POST", "/api/scc-runs"),
  );
  await openResultsTab(page, "Components");
  await page.getByRole("button", { name: "Run cyclic components" }).click();

  const started = await startResponse;
  expect(started.status()).toBe(202);
  expect(await started.json()).toMatchObject({
    operation: "cyclic_scc",
    source: "session",
    analysisId: "e2e-session-cycle",
  });

  const results = page.getByRole("region", { name: "Cyclic components" });
  await expect(results.getByText("1 cyclic component found.")).toBeVisible({ timeout: 20_000 });
  const component = results.getByRole("checkbox", { name: /Cyclic component 1/ });
  await component.check();
  await expect(results.getByRole("button", { name: "Clear component filter" })).toBeVisible();
});

test("replaces a capture at the five-slot limit and uploads again after deletion", async ({ page }) => {
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Capture" });
  const open = page.getByRole("button", { name: "Manage captures" });
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  const id = dialog.getByLabel("Analysis ID");
  const definitions = dialog.getByLabel("Definitions export");
  const close = dialog.getByRole("button", { name: "Close" });
  const sessionOptions = picker.locator('option[value^="session:"]');
  expect(await textContrast(open)).toBeGreaterThanOrEqual(4.5);

  async function submit(action: "Upload capture" | "Replace capture", status: number) {
    const response = page.waitForResponse((candidate) =>
      isApiResponse(candidate, "POST", "/api/definitions/upload"));
    await dialog.getByRole("button", { name: action, exact: true }).click();
    const submitted = await response;
    expect(submitted.status()).toBe(status);
    return submitted;
  }

  await open.click();
  await definitions.setInputFiles(cyclicDefinitions);
  for (let index = 1; index <= 5; index += 1) {
    await id.fill(`quota-${index}`);
    await submit("Upload capture", 201);
    await expect(dialog.getByText(`Uploaded quota-${index}.`, { exact: true })).toBeVisible();
  }
  await id.fill("quota-6");
  await submit("Upload capture", 409);
  await expect(dialog.getByRole("alert")).toContainText("reached its retained-capture limit");
  await close.click();
  await expect(picker).toHaveValue("session:quota-5");
  await expect(sessionOptions).toHaveCount(5);

  await picker.selectOption("session:quota-1");
  await open.click();
  await expect(id).toHaveValue("");
  await dialog.getByRole("radio", { name: "Replace a capture" }).check();
  await expect(dialog.getByLabel("Capture to replace")).toHaveValue("quota-1");
  await definitions.setInputFiles(resolve(import.meta.dirname, "fixtures/shovel3.definitions.json"));
  const replaced = await submit("Replace capture", 200);
  expect(await replaced.json()).toMatchObject({ replaced: true, analysis: { analysisId: "quota-1" } });
  await expect(dialog.getByText("Replaced quota-1.", { exact: true })).toBeVisible();
  await close.click();
  await expect(sessionOptions).toHaveCount(5);

  await picker.selectOption("session:quota-2");
  await open.click();
  await dialog.getByRole("radio", { name: "Delete a capture" }).check();
  await expect(dialog.getByRole("heading", { name: "Delete quota-2?" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel deletion" }).press("Enter");
  await expect(dialog.getByRole("radio", { name: "Upload a new capture" })).toBeFocused();
  await close.click();
  await expect(sessionOptions).toHaveCount(5);
  await open.click();
  await dialog.getByRole("radio", { name: "Delete a capture" }).check();
  await dialog.getByRole("button", { name: "Delete capture and results" }).press("Enter");
  await expect(dialog).toBeHidden();
  await expect(sessionOptions).toHaveCount(4);
  await expect(picker.locator('option[value="session:quota-2"]')).toHaveCount(0);

  await open.click();
  await id.fill("quota-6");
  await definitions.setInputFiles(cyclicDefinitions);
  await submit("Upload capture", 201);
  await expect(dialog.getByText("Uploaded quota-6.", { exact: true })).toBeVisible();
  await close.click();
  await expect(picker).toHaveValue("session:quota-6");
  await expect(sessionOptions).toHaveCount(5);
});

test("explores a large upload without mounting the entire graph", async ({ page }) => {
  const capture = JSON.parse(await readFile(cyclicDefinitions, "utf8"));
  const queue = capture.queues[0];
  capture.queues.push(...Array.from({ length: 1_500 }, (_, index) => ({
    ...queue, name: `bulk-queue-${index}`, arguments: { "x-queue-type": "classic" },
  })));
  capture.bindings.push({ ...capture.bindings[0], routing_key: "loop-second" });

  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("large-layout");
  await dialog.getByLabel("Definitions export").setInputFiles({
    name: "large-layout.definitions.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(capture)),
  });
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded large-layout.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();

  const canvas = page.locator(".topology-canvas");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "1502");
  const generation = await completedLayoutGeneration(page);
  await expect(canvas.locator(".large-graph-overview")).toBeVisible();
  await expect(canvas.locator(".resource-node")).toHaveCount(0);
  const overviewBindings = canvas.locator(".large-graph-overview .topology-edge--binding");
  const overviewBeforeDrag = (await overviewBindings.getAttribute("d"))!;
  const search = page.getByRole("searchbox", { name: "Resource name" });
  await search.fill("loop-q");
  const queueCard = canvas.getByRole("button", { name: "Inspect queue loop-q, vhost /" });
  await expect(queueCard).toBeVisible();
  await expect(canvas.locator(".large-graph-overview")).toHaveCount(0);
  expect(await canvas.locator(".resource-node").count()).toBeLessThan(100);

  const bindings = canvas.locator(".react-flow__edge .topology-edge--binding");
  const bindingPaths = () => bindings.evaluateAll(
    (edges) => edges.map((edge) => [edge.id, edge.getAttribute("d")] as const),
  );
  const paths = new Map(await bindingPaths());
  expect(paths.size).toBe(2);
  expect(new Set(paths.values()).size).toBe(2);

  // Wait for the browser to hit the queue after switching from the overview.
  await queueCard.hover();
  const viewport = canvas.locator(".react-flow__viewport");
  const transform = await viewport.evaluate((element) => element.style.transform);
  const queuePosition = () => queueCard.evaluate((card) => {
    const node = card.closest<HTMLElement>(".react-flow__node")!;
    const { m41: x, m42: y } = new DOMMatrixReadOnly(node.style.transform);
    return { x, y };
  });
  const start = await queuePosition();
  const before = (await queueCard.boundingBox())!;
  const pointer = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
  await page.mouse.down();
  await page.mouse.move(pointer.x + 29, pointer.y + 23, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await queuePosition()).x - start.x).toBeGreaterThan(10);
  await expect.poll(async () => {
    const movedPaths = await bindingPaths();
    return movedPaths.length === 2 && movedPaths.every(([id, path]) => paths.has(id) && path !== paths.get(id));
  }).toBe(true);
  const { x: movedX, y: movedY } = await queuePosition();
  const queueHeight = await queueCard.evaluate((card) => (card as HTMLElement).offsetHeight);
  for (const [, path] of await bindingPaths()) {
    // Routed paths end with a line command to the target port. Read the
    // coordinates directly for the very tall compound layout in this fixture.
    const [x, y] = path!.slice(path!.lastIndexOf("L") + 1).split(" ").map(Number);
    expect(Math.abs(x! - movedX)).toBeLessThan(1);
    expect(y).toBeGreaterThan(movedY);
    expect(y).toBeLessThan(movedY + queueHeight);
  }
  expect(await viewport.evaluate((element) => element.style.transform)).toBe(transform);

  const inspector = canvas.getByRole("button", { name: /Inspect binding.*routing key loop-second$/ });
  await inspector.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Relationship details" }).getByText("loop-second", { exact: true }))
    .toBeVisible();

  // Search and the overview use the moved geometry while preserving layout.
  await search.fill("LOOP-Q");
  const cardWidth = await queueCard.evaluate((element) => (element as HTMLElement).offsetWidth);
  const canvasWidth = await canvas.evaluate((element) => element.clientWidth);
  await expect.poll(() => viewport.evaluate((element, { x, cardWidth, canvasWidth }) => {
    const { m11: zoom, m41: translateX } = new DOMMatrixReadOnly(element.style.transform);
    return Math.abs((x + cardWidth / 2) * zoom + translateX - canvasWidth / 2);
  }, { x: movedX, cardWidth, canvasWidth })).toBeLessThan(3);
  await page.getByRole("button", { name: "Fit view", exact: true }).click();
  await expect(canvas.locator(".large-graph-overview")).toBeVisible();
  await expect(overviewBindings).not.toHaveAttribute("d", overviewBeforeDrag);
  expect(await completedLayoutGeneration(page)).toBe(generation);
});

async function expectClearRoutes(page: Page) {
  const canvas = page.locator(".topology-canvas");
  await page.waitForFunction(() => {
    const canvas = document.querySelector(".topology-canvas");
    const completed = canvas?.getAttribute("data-layout-completed-generation");
    return completed !== "0" && completed === canvas?.getAttribute("data-layout-generation");
  });
  await canvas.scrollIntoViewIfNeeded();
  const collisions = await canvas.evaluate((canvas) => {
    type Point = { x: number; y: number };
    const selfCrosses = (points: Point[]) => {
      const bins = new Map<string, number[]>();
      const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;
      const intersects = (a: Point, b: Point, c: Point, d: Point) => {
        const r = { x: b.x - a.x, y: b.y - a.y };
        const s = { x: d.x - c.x, y: d.y - c.y };
        const offset = { x: c.x - a.x, y: c.y - a.y };
        const denominator = cross(r, s);
        if (Math.abs(denominator) < 0.000001) {
          if (Math.abs(cross(offset, r)) > 0.000001) return false;
          const axis = Math.abs(r.x) > Math.abs(r.y) ? "x" : "y";
          return Math.max(Math.min(a[axis], b[axis]), Math.min(c[axis], d[axis])) <=
            Math.min(Math.max(a[axis], b[axis]), Math.max(c[axis], d[axis]));
        }
        const along = cross(offset, s) / denominator;
        const other = cross(offset, r) / denominator;
        return along >= 0 && along <= 1 && other >= 0 && other <= 1;
      };
      for (let index = 1; index < points.length; index += 1) {
        const start = points[index - 1]!;
        const end = points[index]!;
        const keys: string[] = [];
        for (let x = Math.floor(Math.min(start.x, end.x) / 16); x <= Math.floor(Math.max(start.x, end.x) / 16); x += 1) {
          for (let y = Math.floor(Math.min(start.y, end.y) / 16); y <= Math.floor(Math.max(start.y, end.y) / 16); y += 1) keys.push(`${x}:${y}`);
        }
        const candidates = new Set(keys.flatMap((key) => bins.get(key) ?? []));
        for (const previous of candidates) {
          if (previous < index - 1 && intersects(points[previous - 1]!, points[previous]!, start, end)) return true;
        }
        for (const key of keys) {
          const entries = bins.get(key) ?? [];
          entries.push(index);
          bins.set(key, entries);
        }
      }
      return false;
    };
    const obstacles = [...canvas.querySelectorAll(".resource-node, .vhost-group__label")].map((element) => ({
      name: element.textContent,
      rect: element.getBoundingClientRect(),
    }));
    return [...canvas.querySelectorAll<SVGPathElement>(".topology-edge")].flatMap((path) => {
      const matrix = path.getScreenCTM()!;
      const length = path.getTotalLength();
      const samples = Math.ceil(length / 2);
      const hits = new Set<string>();
      const points: Point[] = [];
      for (let index = 0; index <= samples; index += 1) {
        const point = path.getPointAtLength(index * length / samples);
        points.push({ x: point.x, y: point.y });
        const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
        for (const { name, rect } of obstacles) {
          if (screen.x > rect.left + 0.5 && screen.x < rect.right - 0.5 &&
            screen.y > rect.top + 0.5 && screen.y < rect.bottom - 0.5) hits.add(name ?? "");
        }
      }
      if (selfCrosses(points)) hits.add("self-crossing or retraced path");
      return [...hits].map((node) => ({ edge: path.id, node }));
    });
  });
  expect(collisions).toEqual([]);
}

async function expectSeparateChannels(page: Page) {
  const violations = await page.locator(".topology-canvas").evaluate((canvas) => {
    type Point = { x: number; y: number };
    type Segment = { edge: string; start: Point; end: Point; horizontal: boolean };
    const segments: Segment[] = [];
    const borders = [...canvas.querySelectorAll(".vhost-group.react-flow__node")].map((node) => node.getBoundingClientRect());
    const failures: string[] = [];
    for (const path of canvas.querySelectorAll<SVGPathElement>(".topology-edge")) {
      const length = path.getTotalLength();
      const samples = Math.ceil(length / 2);
      let run: Segment | null = null;
      let previous = path.getPointAtLength(0);
      const save = () => {
        if (run && Math.hypot(run.end.x - run.start.x, run.end.y - run.start.y) > 20) segments.push(run);
        run = null;
      };
      for (let index = 1; index <= samples; index += 1) {
        const point = path.getPointAtLength(index * length / samples);
        const horizontal = Math.abs(point.y - previous.y) < 0.0001;
        const vertical = Math.abs(point.x - previous.x) < 0.0001;
        if (!horizontal && !vertical) save();
        else if (run && run.horizontal === horizontal) run.end = { x: point.x, y: point.y };
        else {
          save();
          run = { edge: path.id, start: { x: previous.x, y: previous.y }, end: { x: point.x, y: point.y }, horizontal };
        }
        previous = point;
      }
      save();
      const inverse = path.getScreenCTM()!.inverse();
      for (const segment of segments.filter((segment) => segment.edge === path.id)) {
        const along = segment.horizontal ? "x" : "y";
        const across = segment.horizontal ? "y" : "x";
        for (const border of borders) {
          const low = new DOMPoint(border.left, border.top).matrixTransform(inverse);
          const high = new DOMPoint(border.right, border.bottom).matrixTransform(inverse);
          if (Math.max(segment.start[along], segment.end[along]) <= low[along] ||
            Math.min(segment.start[along], segment.end[along]) >= high[along]) continue;
          if (Math.min(Math.abs(segment.start[across] - low[across]), Math.abs(segment.start[across] - high[across])) < 23.5) {
            failures.push(`${path.id} runs too close to a container border`);
          }
        }
      }
    }
    for (const [index, segment] of segments.entries()) {
      const along = segment.horizontal ? "x" : "y";
      const across = segment.horizontal ? "y" : "x";
      for (const other of segments.slice(index + 1)) {
        if (segment.edge === other.edge || segment.horizontal !== other.horizontal) continue;
        const overlap = Math.min(Math.max(segment.start[along], segment.end[along]), Math.max(other.start[along], other.end[along])) -
          Math.max(Math.min(segment.start[along], segment.end[along]), Math.min(other.start[along], other.end[along]));
        if (Math.abs(segment.start[across] - other.start[across]) < 0.5 && overlap > 8) {
          failures.push(`${segment.edge} and ${other.edge} share a path segment`);
        }
      }
    }
    return failures;
  });
  expect(violations).toEqual([]);
}

test("routes real SDK loops around every resource and the vhost title in exploration, SCC and cycle views", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Manage captures" })).toBeVisible();
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-routing-loops");
  await dialog.getByLabel("Definitions export").setInputFiles(resolve(import.meta.dirname, "fixtures/loops.definitions.json"));
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-routing-loops.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  const canvas = page.locator(".topology-canvas");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "17");
  await expectClearRoutes(page);
  await expectSeparateChannels(page);
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 2382, height: 1700 });
  await page.getByRole("button", { name: "Fit view", exact: true }).click();
  await expectClearRoutes(page);
  await expectSeparateChannels(page);
  await canvas.screenshot({ path: testInfo.outputPath("loops-exploration.png") });
  await page.setViewportSize(viewport);
  await page.getByRole("button", { name: "Fit view", exact: true }).click();
  await openResultsTab(page, "Components");
  await page.getByRole("button", { name: "Run cyclic components" }).click();
  await expect(page.getByRole("region", { name: "Cyclic components" }).getByText("7 cyclic components found.")).toBeVisible();
  const components = page.getByRole("checkbox", { name: /Cyclic component/ });
  for (const component of await components.all()) await component.check();
  await expectClearRoutes(page);
  await expectSeparateChannels(page);
  await page.screenshot({ path: testInfo.outputPath("loops-components.png") });
  await openResultsTab(page, "Cycles");
  await page.getByRole("button", { name: "Run structural cycles" }).click();
  await page.locator(".cycle-summary-row").filter({ hasText: "alternate.a" }).click();
  await expect(canvas).toHaveAttribute("data-layout-node-count", "2");
  await expectClearRoutes(page);
  await expectSeparateChannels(page);
  await page.screenshot({ path: testInfo.outputPath("loops-alternate-cycle.png") });
});

test("searches message-loop candidates and focuses exact SDK cycle paths", async ({ page }) => {
  const fixture = async (name: string) =>
    JSON.parse(await readFile(resolve(import.meta.dirname, "fixtures", name), "utf8"));
  const [loops, shovels] = await Promise.all([
    fixture("loops.definitions.json"), fixture("shovel3.definitions.json"),
  ]);
  for (const section of ["vhosts", "queues", "exchanges", "bindings", "parameters"]) {
    loops[section].push(...shovels[section]);
  }
  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-candidates");
  await dialog.getByLabel("Definitions export").setInputFiles({
    name: "candidates.definitions.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(loops)),
  });
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-candidates.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await layoutReady(page);

  const startsCycle = (response: Response) => isApiResponse(response, "POST", "/api/cycle-runs");
  await openResultsTab(page, "Cycles");
  const sidebar = page.getByRole("complementary", { name: "Topology exploration controls" });
  const limitLabel = "Single-vhost cycle limit";
  const drawerLimit = page.getByRole("tabpanel", { name: "Cycles" }).getByRole("spinbutton", { name: limitLabel });
  await expect(sidebar.getByRole("spinbutton", { name: limitLabel })).toHaveCount(0);
  await expect(drawerLimit).toHaveAccessibleDescription(/The limit counts single-vhost cycles across the capture/);
  await drawerLimit.fill("21");
  const structuralStart = page.waitForResponse(startsCycle);
  await page.getByRole("button", { name: "Run structural cycles" }).click();
  const structuralResponse = await structuralStart;
  expect(structuralResponse.request().postDataJSON()).toMatchObject({ maxCycles: 21 });
  const structural: CycleRunResponse = await structuralResponse.json();
  const summaries = page.locator(".cycle-summary-row");
  await expect(summaries.filter({ hasText: "alternate.a" })).toBeVisible();

  await page.getByRole("combobox", { name: "Cycle search mode" }).selectOption("message_loop_candidates");
  await expect(summaries).toHaveCount(0);
  await page.getByRole("spinbutton", { name: "Candidate limit" }).fill("2");
  const candidateStart = page.waitForResponse(startsCycle);
  await page.getByRole("button", { name: "Search cycles" }).click();
  const started = await candidateStart;
  expect(started.status()).toBe(202);
  const candidates: CycleRunResponse = await started.json();
  expect(candidates.operation).toBe("message_loop_candidates");
  expect(candidates.runId).not.toBe(structural.runId);
  await expect(page.getByRole("status", { name: "Message-loop candidate search status" })).toContainText("2 message-loop candidates found. Results were truncated");
  await expect(summaries).toHaveCount(2);
  await expect(summaries.filter({ hasText: "alternate.a" })).toHaveCount(0);

  const details = page.getByRole("article", { name: /Cycle \d+ path/ });
  await summaries.filter({ hasText: "dead-ae." }).click();
  await expect(details).toContainText("dead letter edge");
  const shovelDetailResponse = page.waitForResponse((response) =>
    response.request().method() === "GET" &&
    /^\/cycles\/\d+$/.test(new URL(response.url()).pathname.replace(`/api/cycle-runs/${candidates.runId}`, "")),
  );
  await summaries.filter({ hasText: "shovel3.ab" }).click();
  const shovelDetail: CycleDetail = await (await shovelDetailResponse).json();
  await expect(details).toContainText("shovel edge");
  const canvas = page.locator(".topology-canvas");
  await expect(canvas).toHaveAttribute("data-layout-node-count", String(shovelDetail.nodeIds.length));
  const drawnEdges = canvas.locator(".react-flow__edge");
  await expect(drawnEdges).toHaveCount(shovelDetail.edgeIds.length);
  expect((await drawnEdges.evaluateAll((edges) => edges.map((edge) => edge.getAttribute("data-id")))).sort())
    .toEqual([...shovelDetail.edgeIds].sort());
});

test("explains focused scope and restores exploration while retaining real SDK results", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  let topologyRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/topology") topologyRequests += 1;
  });
  await page.goto("/");
  await layoutReady(page);
  await page.getByRole("button", { name: "Select none" }).click();
  await openResultsTab(page, "Components");
  await page.getByRole("button", { name: "Run cyclic components" }).click();
  await page.getByRole("checkbox", { name: /Cyclic component 1/ }).check();
  await layoutReady(page);
  const toggle = page.getByRole("button", { name: "Topology analysis", exact: true });
  await toggle.click();
  const mode = page.getByRole("region", { name: "Graph presentation" });
  await page.locator(".topology-canvas").scrollIntoViewIfNeeded();
  await expect(mode).toBeInViewport();
  await expect(mode).toContainText("Component focus: Cyclic component 1");
  await expect(mode).toContainText("overrides vhost scope: 2 resources");
  await mode.getByRole("button", { name: "Clear component filter" }).click();
  await expect(mode).toContainText("Exploration view");
  await expect(page.getByText(/No vhosts selected/)).toBeVisible();
  expect(topologyRequests).toBe(1);

  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await dialog.getByLabel("Analysis ID").fill("e2e-scope-shovel");
  await dialog.getByLabel("Definitions export").setInputFiles(resolve(import.meta.dirname, "fixtures/shovel3.definitions.json"));
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-scope-shovel.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await layoutReady(page);
  await page.getByRole("button", { name: "Select none" }).click();
  const scope = page.getByRole("group", { name: "Vhost scope" });
  await scope.getByRole("checkbox", { name: "topology-demo.region-a", exact: true }).check();
  await layoutReady(page);
  const canvas = page.locator(".topology-canvas");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "2");
  await openResultsTab(page, "Components");
  await page.getByRole("button", { name: "Run cyclic components" }).click();
  await page.getByRole("checkbox", { name: /Cyclic component 1/ }).check();
  await layoutReady(page);
  await expectLegendMatchesDrawing(page);
  await toggle.click();
  await canvas.scrollIntoViewIfNeeded();
  await expect(mode).toBeInViewport();
  await expect(mode).toContainText("overrides vhost scope: 7 resources");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "9");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openResultsTab(page, "Cycles");
  await page.getByRole("button", { name: "Run structural cycles" }).click();
  await expect(page.getByRole("status", { name: "Structural-cycle operation status" })).toContainText("1 structural cycle found.");
  await page.locator(".cycle-summary-row").filter({ hasText: "shovel3.ab" }).click();
  await expect(mode).toContainText("Cycle 1 focus");
  await layoutReady(page);
  await toggle.click();
  await canvas.scrollIntoViewIfNeeded();
  await expect(mode).toBeInViewport();
  await expect(mode).toContainText("Cycle 1 focus");
  await expect(mode).toContainText("overrides vhost scope: 7 resources");
  await expectLegendMatchesDrawing(page);
  const shovelEdge = page.getByRole("button", { name: /^Inspect shovel relationship .* from shovel shovel3.ab in vhost topology-demo.control to exchange shovel3.in in vhost topology-demo.region-b/ });
  await expect(shovelEdge).toHaveCSS("opacity", "1");
  const edgeId = await shovelEdge.getAttribute("data-edge-id");
  await shovelEdge.click();
  await page.getByRole("button", { name: /^View details for relationship/ }).click();
  const details = page.getByRole("region", { name: "Relationship details" });
  await expect(details.locator(".relationship-summary")).toHaveText("shovel shovel3.ab in vhost topology-demo.control → exchange shovel3.in in vhost topology-demo.region-b");
  await expect(details.locator(".relationship-summary")).toBeInViewport();
  await expect(details.getByText(edgeId!, { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("shovel-relationship-details.png") });
  await toggle.click();
  await mode.getByRole("button", { name: "Clear cycle filter" }).click();
  await layoutReady(page);
  await expect(mode).toContainText("Component focus: Cyclic component 1");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "9");
  await mode.getByRole("button", { name: "Clear component filter" }).click();
  await layoutReady(page);
  await expect(mode).toContainText("Exploration view");
  await expect(mode).not.toContainText("overrides");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "2");
  await expect(scope.getByRole("checkbox", { name: "topology-demo.region-a", exact: true })).toBeChecked();
  await expect(scope.getByRole("checkbox", { name: "topology-demo.region-b", exact: true })).not.toBeChecked();
  await openResultsTab(page, "Components");
  await expect(page.getByRole("checkbox", { name: /Cyclic component 1/ })).not.toBeChecked();
  await page.getByRole("tab", { name: "Cycles", exact: true }).click();
  await expect(page.locator(".cycle-summary-row")).toHaveCount(1);
  expect(topologyRequests).toBe(2);
});

for (const viewport of [{ width: 1024, height: 640 }, { width: 390, height: 700 }, { width: 780, height: 400 }]) {
  test(`navigates between focused results and the visible drawing at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    let topologyRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/topology") topologyRequests += 1;
    });
    await page.goto("/");
    await completedLayoutGeneration(page);
    const disclosure = page.locator(".controls-disclosure");
    if (viewport.width <= 780) await disclosure.locator("summary").click();
    await openResultsTab(page, "Components");
    await page.getByRole("button", { name: "Run cyclic components" }).click();
    const component = page.getByRole("checkbox", { name: /Cyclic component 1/ });
    await component.check();
    await expect(page.getByRole("region", { name: "Graph presentation" })).toContainText("Component focus");
    await openResultsTab(page, "Cycles");
    await page.getByRole("button", { name: "Run structural cycles" }).click();
    const drawer = page.locator(".results-drawer");
    await drawer.getByRole("button", { name: /Cycle 1 / }).click();
    const path = drawer.getByRole("article", { name: "Cycle 1 path" });
    await expect(path).toBeVisible();
    await expect(page.getByRole("region", { name: "Graph presentation" })).toContainText("Cycle 1 focus");
    const generation = await completedLayoutGeneration(page);
    const graph = page.locator(".topology-canvas");
    const camera = graph.locator(".react-flow__viewport");
    const transform = await camera.evaluate((element) => element.style.transform);
    const graphFocus = page.getByRole("region", { name: "Topology drawing" });
    const drawerToggle = drawer.getByRole("button", { name: "Topology analysis", exact: true });

    await drawer.getByRole("button", { name: "Return to graph" }).click();
    await expect(drawerToggle).toHaveAttribute("aria-expanded", "false");
    await expect(graphFocus).toBeFocused();
    await expect(graph).toBeInViewport({ ratio: 0.95 });
    if (viewport.width <= 780) await expect(disclosure).not.toHaveAttribute("open");

    await openResultsTab(page, "Cycles");
    const showCycle = path.getByRole("button", { name: "Show cycle on graph" });
    await showCycle.focus();
    await page.keyboard.press("Enter");
    await expect(drawerToggle).toHaveAttribute("aria-expanded", "false");
    await expect(graphFocus).toBeFocused();
    await expect(graph).toBeInViewport({ ratio: 0.95 });
    expect(await completedLayoutGeneration(page)).toBe(generation);
    expect(await camera.evaluate((element) => element.style.transform)).toBe(transform);

    await openResultsTab(page, "Cycles");
    await path.getByRole("button", { name: "Clear cycle filter" }).click();
    await expect(graphFocus).toBeFocused();
    await expect(graph).toBeInViewport({ ratio: 0.95 });
    const mode = page.getByRole("region", { name: "Graph presentation" });
    await expect(mode).toContainText("Component focus");
    await expect(drawer.getByRole("button", { name: /Cycle 1 / })).toBeVisible();
    await expect(path).toHaveCount(0);

    await openResultsTab(page, "Components");
    await expect(component).toBeChecked();
    const clearComponent = drawer.getByRole("button", { name: "Clear component filter" });
    await clearComponent.focus();
    await page.keyboard.press("Enter");
    await expect(graphFocus).toBeFocused();
    await expect(graph).toBeInViewport({ ratio: 0.95 });
    await expect(mode).toContainText("Exploration view");
    await expect(component).not.toBeChecked();
    expect(topologyRequests).toBe(1);
  });
}

for (const motion of ["reduce", "no-preference"] as const) {
  test(`inspects exact real-SDK parallel relationships and matching legend patterns (${motion})`, async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    await page.emulateMedia({ reducedMotion: motion });
    const capture = JSON.parse(await readFile(resolve(import.meta.dirname, "fixtures/loops.definitions.json"), "utf8"));
    capture.bindings.push({ ...capture.bindings[0], routing_key: "parallel" });
    await page.goto("/");
    await page.getByRole("button", { name: "Manage captures" }).click();
    const dialog = page.getByRole("dialog", { name: "Manage captures" });
    await dialog.getByLabel("Analysis ID").fill("e2e-parallel-inspection");
    await dialog.getByLabel("Definitions export").setInputFiles({
      name: "loops.parallel.definitions.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(capture)),
    });
    await dialog.getByRole("button", { name: "Upload capture" }).click();
    await expect(dialog.getByText("Uploaded e2e-parallel-inspection.")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await layoutReady(page);
    await expectLegendMatchesDrawing(page);
    const canvas = page.locator(".topology-canvas");
    const parallel = canvas.getByRole("button", { name: /^Inspect binding relationship .* from exchange binding.a in vhost topology-demo.loops to exchange binding.b in vhost topology-demo.loops/ });
    await expect(parallel).toHaveCount(2);
    const ids = await parallel.evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-edge-id")));
    expect(new Set(ids).size).toBe(2);
    const details = page.getByRole("region", { name: "Relationship details" });
    for (const [index, id] of ids.entries()) {
      const button = canvas.locator(`.edge-inspect-button[data-edge-id="${id}"]`);
      await expect(button).toHaveCSS("opacity", "1");
      if (index === 0) await button.click();
      else {
        await button.focus();
        await page.keyboard.press("Enter");
      }
      await expect(details.getByText(id!, { exact: true })).toBeVisible();
      await expect(details.locator(".relationship-summary")).toHaveText("exchange binding.a in vhost topology-demo.loops → exchange binding.b in vhost topology-demo.loops");
    }
    await openResultsTab(page, "Components");
    await page.getByRole("button", { name: "Run cyclic components" }).click();
    await page.locator(".scc-component-row").filter({ hasText: "binding.a" }).getByRole("checkbox").check();
    await expect(canvas).toHaveAttribute("data-layout-node-count", "3");
    await layoutReady(page);
    await expectLegendMatchesDrawing(page);
    await openResultsTab(page, "Cycles");
    await page.getByRole("button", { name: "Run structural cycles" }).click();
    await page.locator(".cycle-summary-row").filter({ hasText: "binding.a" }).first().click();
    await expect(page.getByRole("region", { name: "Graph presentation" })).toContainText(/Cycle \d+ focus/);
    await expect(canvas.locator(".topology-edge:not(.topology-edge--cycle)")).toHaveCount(0);
    await layoutReady(page);
    await expectLegendMatchesDrawing(page);
    const path = canvas.locator(".topology-edge--cycle").first();
    await expect(path).toHaveCSS("animation-name", motion === "reduce" ? "none" : "cycle-flow");
    const selectedEdge = canvas.locator(".edge-inspect-button").first();
    const selectedId = await selectedEdge.getAttribute("data-edge-id");
    await selectedEdge.focus();
    await page.keyboard.press("Enter");
    await expect(details.getByText(selectedId!, { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`parallel-inspection-${motion}.png`) });
  });
}

test("gives the real SDK three-region shovel cycle separate channels and container clearance", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  await page.goto("/");
  await page.getByRole("button", { name: "Manage captures" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage captures" });
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await dialog.getByLabel("Analysis ID").fill("e2e-shovel-three");
  await dialog.getByLabel("Definitions export").setInputFiles(resolve(import.meta.dirname, "fixtures/shovel3.definitions.json"));
  await dialog.getByRole("button", { name: "Upload capture" }).click();
  await expect(dialog.getByText("Uploaded e2e-shovel-three.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  const canvas = page.locator(".topology-canvas");
  await expect(canvas).toHaveAttribute("data-layout-node-count", "9");
  await expectClearRoutes(page);
  await expectSeparateChannels(page);
  await openResultsTab(page, "Cycles");
  await page.getByRole("button", { name: "Run structural cycles" }).click();
  await page.locator(".cycle-summary-row").filter({ hasText: "shovel3.ab" }).click();
  await expectClearRoutes(page);
  await expectSeparateChannels(page);
  await page.screenshot({ path: testInfo.outputPath("shovel3-cycle.png") });
});
