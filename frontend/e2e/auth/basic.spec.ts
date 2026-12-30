import { openResultsTab } from "../results-support.js";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  basicOrigin,
  basicPassword,
  browserContext,
  browserGet,
  browserPost,
  harnessState,
  observeFetchHeaders,
  assertNoExplicitAuthorization,
  readyGraph,
  runScc,
  runCycle,
  signOut,
  oidcOrigin,
  sessionStorageKey,
  uploadProbe,
  upload,
  type Profile,
} from "./support.js";
import { randomUUID } from "node:crypto";
import { completedLayoutGeneration } from "../layout-support.js";

test("uses browser-managed HTTP Basic credentials through the real challenge", async ({
  browser,
  request,
}) => {
  const context = await browserContext(browser, basicOrigin, "analyst");
  try {
    const page = await context.newPage();
    await observeFetchHeaders(page);
    await context.setExtraHTTPHeaders({ "X-Test-Probe": "basic-native-challenge" });
    await page.goto(basicOrigin);
    await readyGraph(page);
    await expect(page.getByRole("button", { name: "Manage captures" })).toBeVisible();
    // Chromium handles the first 401 internally. Observe the real server,
    // rather than expecting that intermediate response in the page event API.
    expect(
      (await harnessState(request, basicOrigin)).probes["basic-native-challenge"]
        .unauthorizedResponses,
    ).toBeGreaterThan(0);
    expect(await page.locator('input[type="password"]').count()).toBe(0);
    await assertNoExplicitAuthorization(page);
  } finally {
    await context.close();
  }
});

for (const profile of ["viewer", "analyst", "no-role"] satisfies Profile[]) {
  test(`enforces the real Basic ${profile} capability view and backend role checks`, async ({
    browser,
    request,
  }) => {
    const context = await browserContext(browser, basicOrigin, profile);
    try {
      const page = await context.newPage();
      await observeFetchHeaders(page);
      await page.goto(basicOrigin);
      if (profile === "no-role") {
        await expect(
          page.getByRole("heading", { name: "Topology access unavailable" }),
        ).toBeVisible();
        expect(
          (
            await browserGet(
              page,
              "/api/topology?source=static&analysis_id=e2e-static-cycle",
              randomUUID(),
            )
          ).status,
        ).toBe(403);
        await expect(page.getByRole("button", { name: "Run cyclic components" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Run structural cycles" })).toHaveCount(0);
        await expect(page.getByRole("tab", { name: "Routing expectation" })).toHaveCount(0);
        await expect(page.getByRole("tab", { name: "Exchange routing coverage" })).toHaveCount(0);
        for (const operation of ["scc-runs", "cycle-runs", "routing-runs", "routing-runs/batch", "routing-runs/coverage", "policy-check-runs"]) {
          const denied = await context.request.post(`${basicOrigin}/api/${operation}`, {
            headers: { "X-Session-Token": randomUUID(), "Idempotency-Key": randomUUID() },
            data: {
              source: "static",
              analysisId: "e2e-static-cycle",
              snapshotRevision: `sha256:${"a".repeat(64)}`,
            },
          });
          expect(denied.status()).toBe(403);
        }
      } else {
        await readyGraph(page);
        await runScc(page);
        await runCycle(page);
      }
      await expect(page.getByRole("button", { name: "Manage captures" })).toHaveCount(
        profile === "analyst" ? 1 : 0,
      );
      await expect(page.getByRole("button", { name: "Users and permissions" })).toHaveCount(
        profile === "no-role" ? 0 : 1,
      );
      const topology = await browserGet(page, "/api/topology?source=static&analysis_id=service-accounts");
      const revision = (topology.body as { snapshotRevision?: string }).snapshotRevision;
      const sharedSnapshot = {
        source: "static", analysisId: "service-accounts", snapshotRevision: revision ?? `sha256:${"a".repeat(64)}`,
      };
      for (const suffix of ["", "/detail"]) {
        const body = suffix ? { ...sharedSnapshot, name: "svc/billing+report" } : sharedSnapshot;
        const response = await browserPost(page, `/api/topology/principals${suffix}`, body);
        expect(response.status).toBe(profile === "no-role" ? 403 : 200);
        if (profile !== "no-role") {
          expect(response.body).toMatchObject(suffix ? { name: "svc/billing+report" } : { items: ["svc/billing+report"] });
        }
      }
      if (profile !== "analyst") {
        const probe = `basic-role-${profile}`;
        const owner =
          (await page.evaluate((key) => sessionStorage.getItem(key), sessionStorageKey)) ??
          randomUUID();
        expect((await uploadProbe(page, probe, { "X-Session-Token": owner })).status).toBe(403);
        expect((await harnessState(request, basicOrigin)).probes[probe]).toMatchObject({
          bodyReads: 0,
          status: 403,
        });
      }
      await assertNoExplicitAuthorization(page);
      expect(
        await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage })),
      ).not.toContain("local-browser-test-password");
    } finally {
      await context.close();
    }
  });
}

async function openRoutingCapture(page: Page, capture: string) {
  await page.getByRole("combobox", { name: "Capture" }).selectOption(`static:${capture}`);
  await openResultsTab(page, "Routing expectation");
  const panel = page.getByRole("tabpanel", { name: "Routing expectation" });
  await expect(panel).toBeVisible();
  return panel;
}

test("a Basic viewer inspects policy shadowing and catch-all coverage on a shared static capture", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    await page.getByRole("combobox", { name: "Capture", exact: true }).selectOption("static:policy-findings");
    await openResultsTab(page, "Policy inventory");
    const panel = page.getByRole("tabpanel", { name: "Policy inventory" });
    await panel.getByRole("button", { name: "Findings", exact: true }).press("Enter");
    const findings = panel.getByRole("region", { name: "Policy findings" });
    const type = findings.getByRole("combobox", { name: "Finding type" });
    await type.selectOption({ label: "Policy shadowing" });
    const partial = findings.locator("details").filter({ hasText: "Partially shadowed" });
    await expect(partial.locator("summary")).toBeVisible();
    await expect(partial.locator("ul")).toHaveCount(0);
    await partial.locator("summary").press("Enter");
    await expect(partial.getByText("Declaration evidence", { exact: true })).toBeVisible();
    await expect(partial.getByText("Quorum queues", { exact: true })).toBeVisible();
    await expect(partial.getByText("Classic queues, Streams", { exact: true })).toBeVisible();
    await expect(partial.getByRole("list", { name: "Higher-priority policies" })).toContainText("quorum-first");
    const full = findings.locator("details").filter({ hasText: "Fully shadowed" });
    await full.locator("summary").press("Enter");
    await expect(full.getByText("None", { exact: true })).toBeVisible();

    await type.selectOption({ label: "Catch-all coverage" });
    const zero = findings.locator("details").filter({ hasText: "Operator policy queue-cap" });
    await expect(zero.locator("summary")).toBeVisible();
    await expect(zero.locator("ul")).toHaveCount(0);
    await zero.locator("summary").press("Enter");
    await expect(zero.getByRole("heading", { name: "0 observed selections" })).toBeVisible();
    await expect(zero.getByRole("heading", { name: "Selection evidence unavailable for 1 resource" })).toBeVisible();
    await expect(zero.getByRole("button", { name: "Queue coverage-unavailable · vhost /audit", exact: true })).toBeVisible();

    const coverage = findings.locator("details").filter({ hasText: "Regular policy all-resources" });
    await coverage.locator("summary").press("Enter");
    await expect(coverage.getByRole("heading", { name: "2 observed selections" })).toBeVisible();
    const selections = coverage.getByRole("list", { name: "Broker-observed selections" });
    await expect(selections.getByRole("button", { name: "Queue coverage-queue · vhost /audit", exact: true })).toBeVisible();
    await selections.getByRole("button", { name: "Exchange errors-b · vhost /audit", exact: true }).press("Enter");
    await expect(page.getByRole("region", { name: "Resource details" }).getByText("errors-b", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Policy inventory", exact: true }).click();
    await expect(type).toHaveValue("catch_all");
    await expect(coverage.getByRole("heading", { name: "2 observed selections" })).toBeVisible();
    await coverage.locator("summary").press("Enter");
    await expect(coverage.locator("ul")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("a Basic viewer reads quorum consumer timeouts on a shared static capture", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    await page.getByRole("combobox", { name: "Capture", exact: true }).selectOption("static:quorum-resilience");
    await openResultsTab(page, "Queue limits and stream retention");
    const panel = page.getByRole("tabpanel", { name: "Queue limits and stream retention" });
    const disclosure = panel.getByLabel("Quorum delivery for orders · vhost /payments", { exact: true });
    await disclosure.press("Enter");
    await expect(disclosure).toBeFocused();
    const delivery = disclosure.locator("..");
    await expect(delivery.getByRole("list", { name: "Consumer acknowledgement timeout evidence" }))
      .toHaveText("Queue argument · 120000 ms");
    await expect(delivery.getByRole("list", { name: "Disconnected consumer timeout evidence" }))
      .toHaveText("Queue argument · 60000 ms");
  } finally {
    await context.close();
  }
});

test("a Basic viewer checks publication reachability and reveals an exact hidden destination", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await page.getByRole("combobox", { name: "Capture", exact: true }).selectOption("static:publication-reachability");
    const queueA = page.getByRole("button", { name: "Inspect queue A, vhost /events", exact: true });
    await expect(queueA).toBeVisible();
    const queues = page.getByRole("group", { name: "Resource visibility" }).getByRole("checkbox", { name: "Queues" });
    await queues.uncheck();
    await expect(queueA).toHaveCount(0);
    await expect(page.locator(".topology-canvas")).toHaveAttribute("data-layout-state", "ready");
    const viewport = page.locator(".react-flow__viewport");
    const originalTransform = await viewport.evaluate((element) => element.style.transform);

    const open = page.getByRole("button", { name: "Users and permissions", exact: true });
    await open.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Users and permissions" });
    await dialog.getByRole("button", { name: "svc/publication +", exact: true }).press("Enter");
    await dialog.getByText("Explain AMQP permissions", { exact: true }).press("Enter");
    await dialog.getByLabel("Virtual host for permission example").fill("/events");
    const exchange = dialog.getByRole("textbox", { name: /Exchange name for permission example/ });
    await exchange.fill("events");
    const action = dialog.getByRole("button", { name: "Check publication reachability" });
    const result = dialog.getByRole("region", { name: "Publication reachability" });
    await action.press("Enter");
    await expect(result.getByText("Undetermined · Conditional route")).toBeVisible();
    await result.getByRole("combobox", { name: "Publication evidence" }).selectOption("issues");
    await expect(result.getByText(/routing key was unspecified/)).toBeVisible();
    await dialog.getByLabel("Effective key context").selectOption("concrete");
    const key = dialog.getByRole("textbox", { name: "Effective key", exact: true });
    await expect(key).toHaveValue("");
    await action.press("Enter");
    await expect(result.getByText("Unreachable · No structural destination reported", { exact: true })).toHaveCount(2);
    await exchange.clear();
    await key.fill("A");
    await action.press("Enter");
    await expect(result.getByText(/Publication exchange.*unnamed default exchange/)).toBeVisible();
    await expect(result.getByText("Unreachable · Established route", { exact: true })).toBeVisible();
    await exchange.fill("events");
    await key.fill("orders");
    const request = page.waitForRequest((entry) => new URL(entry.url()).pathname === "/api/topology/principals/publication-reachability");
    await action.press("Enter");
    const sent = await request;
    expect(new URL(sent.url()).search).toBe("");
    expect(sent.postDataJSON().example).toEqual({ principal: "svc/publication +", vhost: "/events",
      operation: "basic.publish", exchange: "events", routingKey: "orders" });
    await expect(result.getByText("Reachable · Established route", { exact: true })).toBeVisible();
    await expect(result.getByText("Unreachable · No structural destination reported", { exact: true })).toBeVisible();
    await expect(result.getByText(/cannot prove delivery or consumer access/)).toBeVisible();
    await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(originalTransform);
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain("svc/publication +");

    await result.getByRole("button", { name: "Reveal A · vhost /events", exact: true }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(queueA).toBeVisible();
    await expect(page.getByRole("region", { name: "Resource details" }).getByText("A", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a Basic viewer explains captured AMQP permissions without changing the graph", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    const capture = page.getByRole("combobox", { name: "Capture", exact: true });
    await capture.selectOption("static:permission-example");
    await expect(page.getByRole("button", { name: "Inspect queue inbox, vhost /events" })).toBeVisible();
    await expect(page.locator(".topology-canvas")).toHaveAttribute("data-layout-state", "ready");
    const viewport = page.locator(".react-flow__viewport");
    const originalTransform = await viewport.evaluate((element) => element.style.transform);
    const open = page.getByRole("button", { name: "Users and permissions", exact: true });
    await open.press("Enter");
    const report = page.getByRole("dialog", { name: "Users and permissions" });
    const principal = "svc/permission-check +";
    await report.getByRole("button", { name: principal, exact: true }).press("Enter");
    await report.getByText("Explain AMQP permissions", { exact: true }).press("Enter");
    await expect(report.getByText(/assumes an authenticated RabbitMQ principal/)).toBeVisible();
    await expect(report.getByText(/uses one effective routing key/)).toBeVisible();
    await report.getByLabel("Virtual host for permission example").fill("/events");
    await report.getByRole("textbox", { name: /Exchange name for permission example/ }).fill("events");
    await report.getByLabel("Effective key context").selectOption("concrete");
    await report.getByRole("textbox", { name: "Effective key", exact: true }).fill("orders.cancelled");

    const run = report.getByRole("button", { name: "Explain permissions", exact: true });
    const request = page.waitForRequest((entry) => new URL(entry.url()).pathname === "/api/topology/principals/explain");
    await run.press("Enter");
    const sent = await request;
    expect(new URL(sent.url()).search).toBe("");
    expect(sent.postDataJSON().example).toEqual({ principal, operation: "basic.publish", vhost: "/events",
      exchange: "events", routingKey: "orders.cancelled" });
    const result = report.getByRole("region", { name: "Permission explanation" });
    await expect(result.getByText("Fail", { exact: true })).toBeVisible();
    await expect(result.getByText("Applicable", { exact: true })).toBeVisible();
    const checks = result.getByRole("list", { name: "Permission checks" }).locator(":scope > li");
    await expect(checks.nth(0)).toContainText("Ordinary write · Match");
    await expect(checks.nth(1)).toContainText("Topic write · No match");
    await expect(run).toBeFocused();

    const command = report.getByRole("combobox", { name: "AMQP command" });
    await command.selectOption("basic.consume");
    await expect(report.getByRole("textbox", { name: /Exchange name for permission example/ })).toHaveCount(0);
    await expect(report.getByLabel("Effective key context")).toHaveCount(0);
    await report.getByLabel("Queue name for permission example").fill("inbox");
    await run.press("Enter");
    await expect(result.getByText("Pass", { exact: true })).toBeVisible();
    await expect(checks).toHaveCount(1);
    await expect(checks.nth(0)).toContainText("Ordinary read · Match");
    await command.selectOption("queue.bind");
    await report.getByRole("textbox", { name: "Binding key", exact: true }).fill("orders.bound");
    await run.press("Enter");
    await expect(checks).toHaveCount(3);
    await expect(checks.nth(2)).toContainText("Topic read · Match");
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(principal);
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
    await expect.poll(() => viewport.evaluate((element) => element.style.transform)).toBe(originalTransform);
  } finally {
    await context.close();
  }
});

test("a Basic viewer checks queue policy and reads the scope of each verdict", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    await page.getByRole("combobox", { name: "Capture" }).selectOption("static:routing-dead-letter");
    await page.getByRole("button", { name: "Inspect queue missing-source, vhost /", exact: true }).click();
    await page.getByRole("region", { name: "Resource details" }).getByRole("button", { name: "Check policy" }).press("Enter");
    await expect(page.getByRole("tab", { name: "Policy check" })).toBeFocused();
    const panel = page.getByRole("tabpanel", { name: "Policy check" });
    const run = panel.getByRole("button", { name: "Run policy check" });
    const rows = panel.getByRole("list", { name: "Condition results" }).locator(":scope > li");
    await expect(run).toBeDisabled();
    await panel.getByRole("checkbox", { name: "Check configured dead-letter exchange" }).check();
    const exchange = panel.getByRole("textbox", { name: "Dead-letter exchange name" });
    await exchange.fill("missing-dead");
    let holdPolls = true;
    let starts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/policy-check-runs") starts++;
    });
    await page.route("**/api/policy-check-runs/*?*", async (route) => {
      if (holdPolls) await route.abort();
      else await route.continue();
    });
    await run.click();
    await expect.poll(() => page.evaluate(() => {
      const recovery = sessionStorage.getItem("rabbitmq-topology-active-policy-check");
      return recovery ? JSON.parse(recovery).runId : null;
    })).toMatch(/^[0-9a-f-]{36}$/);
    holdPolls = false;
    await page.reload();
    await expect(exchange).toHaveValue("missing-dead");
    await expect(panel.getByRole("heading", { name: "Overall verdict · satisfied" })).toBeVisible();
    expect(starts).toBe(1);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("The configured exchange has no node in this capture’s topology.");
    await expect(rows.first()).toContainText("The verdict covers the configured exchange name.");

    await panel.getByRole("checkbox", { name: "Require operator policy" }).check();
    await panel.getByRole("textbox", { name: "Operator policy name" }).fill("expected-operator");
    await run.click();
    await expect(panel.getByRole("heading", { name: "Overall verdict · undetermined" })).toBeVisible();
    await expect(rows.first()).toContainText("Policy selection evidence unavailable in this capture.");
    await expect(rows.last()).toContainText(/Configured dead-letter exchange is missing-dead · satisfied/);

    await exchange.fill("dead");
    await run.click();
    await expect(panel.getByRole("heading", { name: "Overall verdict · violated" })).toBeVisible();
    await expect(rows.last()).toContainText(/Configured dead-letter exchange is dead · violated/);
    await expect(rows.last()).toContainText("Configured exchange · missing-dead");
  } finally {
    await context.close();
  }
});

test("a Basic viewer recovers an effective quorum policy check", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    await page.getByRole("combobox", { name: "Capture" }).selectOption("static:quorum-policy");
    await page.getByRole("button", { name: "Inspect queue orders, vhost /payments", exact: true }).click();
    await page.getByRole("region", { name: "Resource details" }).getByRole("button", { name: "Check policy" }).press("Enter");
    const panel = page.getByRole("tabpanel", { name: "Policy check" });
    await panel.getByRole("checkbox", { name: "Check effective delivery limit" }).check();
    await panel.getByLabel("Maximum deliveries").fill("5");
    await panel.getByRole("checkbox", { name: "Check effective delayed retry type" }).check();
    await panel.getByLabel("Expected delayed retry type").selectOption("disabled");
    await panel.getByRole("checkbox", { name: "Check consumer acknowledgement timeout" }).check();
    const timeout = panel.getByLabel("Maximum acknowledgement timeout (ms)");
    await timeout.fill("120000");
    await panel.getByRole("checkbox", { name: "Check effective dead-letter strategy" }).check();
    await panel.getByLabel("Expected dead-letter strategy").selectOption("at-most-once");
    await expect(panel.getByText("4 of 4 conditions selected")).toBeVisible();
    await expect(panel.getByRole("checkbox", { name: "Require regular policy" })).toBeDisabled();

    let holdPolls = true;
    let starts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/policy-check-runs") starts++;
    });
    await page.route("**/api/policy-check-runs/*?*", (route) => holdPolls ? route.abort() : route.continue());
    await panel.getByRole("button", { name: "Run policy check" }).press("Enter");
    await expect.poll(() => page.evaluate(() => {
      const recovery = sessionStorage.getItem("rabbitmq-topology-active-policy-check");
      return recovery ? JSON.parse(recovery).runId : null;
    })).toMatch(/^[0-9a-f-]{36}$/);
    holdPolls = false;
    await page.reload();
    await expect(timeout).toHaveValue("120000");
    await expect(panel.getByRole("heading", { name: "Overall verdict · satisfied" })).toBeVisible();
    expect(starts).toBe(1);
    const rows = panel.getByRole("list", { name: "Condition results" }).locator(":scope > li");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText("Effective delayed retry type · disabled");
    await expect(rows.nth(2)).toContainText("Consumer acknowledgement timeout · 120000 ms");
    await expect(rows.nth(3)).toContainText("Effective dead-letter strategy · at-most-once");
  } finally {
    await context.close();
  }
});

async function chooseRoutingVhost(panel: Locator, vhost: string) {
  await panel.getByRole("combobox", { name: "Origin virtual host" }).fill(vhost);
  await panel.getByRole("option", { name: vhost, exact: true }).click();
}

async function chooseRoutingOrigin(panel: Locator, vhost: string, query: string, name: string) {
  await chooseRoutingVhost(panel, vhost);
  await panel.getByRole("combobox", { name: "Origin exchange" }).fill(query);
  await panel.getByRole("option", { name, exact: true }).click();
}

test("a Basic viewer explores exchange routing coverage and reveals an exact exchange", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    await page.getByRole("combobox", { name: "Capture" }).selectOption("static:routing-fanout");
    const graphVhost = page.getByRole("checkbox", { name: "other", exact: true });
    await graphVhost.uncheck();
    await openResultsTab(page, "Exchange routing coverage");
    const panel = page.getByRole("tabpanel", { name: "Exchange routing coverage" });
    const keyContext = panel.getByRole("combobox", { name: "Routing key context" });
    const intro = panel.getByText(/^Initial queue destinations for the selected routing context/);
    const [introBox, keyLabelBox] = await Promise.all([intro.boundingBox(), keyContext.locator("..").boundingBox()]);
    expect(keyLabelBox!.y - introBox!.y - introBox!.height).toBeGreaterThanOrEqual(10);
    const search = panel.getByRole("searchbox", { name: "Search exchanges" });
    const run = panel.getByRole("button", { name: "Run exchange coverage" });
    const rows = panel.getByRole("list", { name: "Exchange routing evidence" }).locator(":scope > li");
    expect((await keyContext.boundingBox())!.width).toBeLessThan((await panel.boundingBox())!.width / 2);

    await run.click();
    await expect(panel.getByText("Unspecified", { exact: true })).toBeVisible();
    await expect(rows.first()).toBeVisible();
    const beforeSearch = await rows.count();
    await search.focus();
    const scrollBeforeSearch = await search.evaluate((input) => {
      window.scrollTo(0, window.scrollY + input.getBoundingClientRect().top - 80);
      return window.scrollY;
    });
    const exchangePages = "**/api/routing-runs/*/exchanges?*";
    let releasePage: (() => void) | undefined;
    const heldPage = new Promise<void>((resolve) => { releasePage = resolve; });
    await page.route(exchangePages, async (route) => {
      if (new URL(route.request().url()).searchParams.get("search") === "A") await heldPage;
      await route.continue();
    });
    try {
      const filtering = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith("/exchanges") && url.searchParams.get("search") === "A";
      });
      await search.press("A");
      await filtering;
      await expect(search).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBeCloseTo(scrollBeforeSearch, 0);
      await expect(rows).toHaveCount(beforeSearch);
      await expect(panel.getByText("Updating exchange results… Showing the previous results.")).toBeVisible();
    } finally {
      releasePage?.();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(panel.getByText(/^Exchanges \d+–\d+ of \d+$/)).toBeVisible();
    const scrollAfterFirstLetter = await page.evaluate(() => window.scrollY);
    await search.press("L");
    expect(await page.evaluate(() => window.scrollY)).toBeCloseTo(scrollAfterFirstLetter, 0);
    await expect(search).toHaveValue("AL");
    await search.fill("ALTERNATE-ENTRY");
    const alternate = rows.filter({ hasText: "alternate-entry" });
    await expect(alternate).toContainText("Undetermined");
    await alternate.getByText("Evidence for alternate-entry · vhost /", { exact: true }).press("Enter");
    await expect(alternate.getByText("None established")).toBeVisible();
    await expect(alternate.getByText(/The routing key was unspecified/)).toBeVisible();

    await keyContext.selectOption("concrete");
    const keyInput = panel.getByRole("textbox", { name: "Routing key", exact: true });
    expect((await keyInput.boundingBox())!.width).toBeGreaterThan((await keyContext.boundingBox())!.width);
    await run.click();
    await expect(panel.getByText("Empty key", { exact: true })).toBeVisible();
    await expect(alternate).toContainText("Destination possible");
    await alternate.getByText("Evidence for alternate-entry · vhost /", { exact: true }).click();
    await expect(alternate.getByRole("button", { name: "A · vhost /", exact: true })).toBeVisible();
    await expect(alternate.getByRole("button", { name: "B · vhost /", exact: true })).toHaveCount(0);

    await search.fill("PUBL");
    await expect(rows).toHaveCount(2);
    const vhost = panel.getByRole("combobox", { name: "Result vhost" });
    await expect(vhost).toHaveValue("All vhosts");
    await vhost.click();
    await expect(panel.getByRole("listbox", { name: "Matching virtual hosts" }).getByRole("option"))
      .toHaveText(["All vhosts"]);
    await vhost.fill("OTH");
    await expect(panel.getByRole("option", { name: "other", exact: true })).toBeVisible();
    await expect(panel.getByRole("option", { name: "All vhosts", exact: true })).toBeVisible();
    await expect(rows).toHaveCount(2);
    await vhost.press("ArrowDown");
    await vhost.press("Enter");
    await expect(vhost).toHaveValue("other");
    await expect(panel.getByText("Exchanges 1–1 of 1")).toBeVisible();
    const status = panel.getByRole("combobox", { name: "Result status" });
    const [searchBox, vhostBox, statusBox] = await Promise.all([
      search.boundingBox(), vhost.boundingBox(), status.boundingBox(),
    ]);
    expect(statusBox!.width).toBeLessThan(searchBox!.width);
    expect(vhostBox!.y).toBeCloseTo(searchBox!.y, 0);
    expect(statusBox!.y).toBeCloseTo(searchBox!.y, 0);
    expect(vhostBox!.x - (searchBox!.x + searchBox!.width)).toBeLessThanOrEqual(16);
    expect(statusBox!.x - (vhostBox!.x + vhostBox!.width)).toBeLessThanOrEqual(16);
    await status.selectOption("no_destination");
    await expect(panel.getByText("No exchanges match these filters.")).toBeVisible();
    await status.selectOption("destination_possible");
    await expect(rows).toHaveCount(1);
    await expect(graphVhost).not.toBeChecked();
    await panel.getByRole("button", { name: "Reveal publish · vhost other", exact: true }).click();
    await expect(graphVhost).toBeChecked();
    const inspector = page.getByRole("region", { name: "Resource details" });
    await expect(inspector.getByText("publish", { exact: true })).toBeVisible();
    await expect(inspector.getByText("other", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Exchange routing coverage" }).click();
    await expect(search).toHaveValue("PUBL");
    await expect(rows).toHaveCount(1);
    await vhost.fill("no such host");
    await panel.getByRole("option", { name: "All vhosts", exact: true }).click();
    await expect(vhost).toHaveValue("All vhosts");
    await expect(panel.getByText("Exchanges 1–2 of 2")).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    // Compare both fields at the same scroll position after resizing.
    const [contextBox, keyBox] = await keyContext.or(keyInput).evaluateAll((controls) =>
      controls.map((control) => {
        const { top, bottom, right } = control.getBoundingClientRect();
        return { top, bottom, right };
      }));
    expect(keyBox.top).toBeGreaterThanOrEqual(contextBox.bottom);
    expect(keyBox.right).toBeLessThanOrEqual(390);
    await keyContext.focus();
    await page.keyboard.press("Tab");
    await expect(keyInput).toBeFocused();
  } finally {
    await context.close();
  }
});

test("a Basic viewer checks routing expectations against the complete captured configuration", async ({ browser }, testInfo) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    const fanout = await openRoutingCapture(page, "routing-fanout");
    await page.getByRole("checkbox", { name: "other", exact: true }).uncheck();
    await page.getByRole("group", { name: "Resource visibility" }).getByRole("checkbox", { name: "Queues" }).uncheck();
    await expect(page.getByRole("button", { name: "Inspect queue A, vhost /", exact: true })).toHaveCount(0);
    await expect(fanout.getByRole("checkbox", { name: "A · vhost other", exact: true })).toBeVisible();
    const queueA = fanout.getByRole("checkbox", { name: "A · vhost /", exact: true });
    await queueA.check();
    const run = fanout.getByRole("button", { name: "Run routing check" });
    const destinations = fanout.getByRole("region", { name: "Established destinations" });
    const originHost = fanout.getByLabel("Origin virtual host");
    const origin = fanout.getByRole("combobox", { name: "Origin exchange" });

    await test.step("Find the origin virtual host and exchange by partial name", async () => {
      await expect(origin).toBeDisabled();
      await expect(fanout.getByRole("listbox")).toHaveCount(0);
      await originHost.fill("unknown");
      await expect(fanout.getByText("No matching virtual hosts.")).toBeVisible();
      await originHost.fill("THE");
      await expect(fanout.getByRole("listbox", { name: "Matching virtual hosts" }).getByRole("option")).toHaveText(["other"]);
      await originHost.press("Enter");
      await expect(origin).toBeDisabled();
      await originHost.press("ArrowDown");
      await expect(fanout.getByRole("option", { name: "other", selected: true })).toBeVisible();
      await originHost.press("Enter");
      await expect(originHost).toHaveValue("other");
      await expect(origin).toBeEnabled();
      await expect(fanout.getByRole("listbox")).toHaveCount(0);
      await origin.fill("KEYS");
      await expect(fanout.getByText("No matching exchanges.")).toBeVisible();
      await origin.fill("BLIS");
      await expect(fanout.getByRole("listbox").getByRole("option")).toHaveText(["publish"]);
      await origin.press("Escape");
      await expect(origin).toHaveAttribute("aria-expanded", "false");
      await origin.press("ArrowDown");
      await expect(fanout.getByRole("option", { name: "publish", selected: true })).toBeVisible();
      await origin.press("Enter");
      await expect(origin).toHaveValue("publish");
      await expect(run).toBeEnabled();

      await originHost.fill("/");
      await expect(origin).toBeDisabled();
      await expect(run).toBeDisabled();
      await fanout.getByRole("option", { name: "/", exact: true }).click();
      await expect(origin).toHaveValue("");
      await expect(run).toBeDisabled();
      await expect(queueA).toBeChecked();
      await origin.fill("PUBL");
      await fanout.getByRole("option", { name: "publish", exact: true }).click();
    });

    await test.step("Reaching A is satisfied with A and B established", async () => {
      await run.click();
      const verdict = fanout.getByRole("region", { name: "Verdict: satisfied" });
      await expect(verdict).toContainText("Reaches every selected queue");
      await expect(destinations.getByRole("button")).toHaveText(["Reveal A · vhost /", "Reveal B · vhost /"]);
      await verdict.screenshot({ path: testInfo.outputPath("satisfied.png") });
    });

    await test.step("Reaching exactly A is violated with A and B established", async () => {
      await fanout.getByRole("combobox", { name: "Expectation", exact: true }).selectOption("exactly");
      await run.click();
      const verdict = fanout.getByRole("region", { name: "Verdict: violated" });
      await expect(verdict).toContainText("Reaches exactly this set");
      await expect(destinations.getByRole("button")).toHaveText(["Reveal A · vhost /", "Reveal B · vhost /"]);
      await verdict.screenshot({ path: testInfo.outputPath("violated.png") });
      await destinations.getByRole("button", { name: "Reveal B · vhost /" }).click();
      await expect(page.getByRole("region", { name: "Resource details" }).getByText("B", { exact: true })).toBeVisible();
      await expect(page.getByRole("checkbox", { name: "other", exact: true })).not.toBeChecked();
    });

    await test.step("Missing alternate-route policy makes the zero-destination expectation undetermined", async () => {
      await page.setViewportSize({ width: 1024, height: 768 });
      const policy = await openRoutingCapture(page, "routing-policy");
      await chooseRoutingOrigin(policy, "/", "publ", "publish");
      await policy.getByLabel("Routing key context").selectOption("concrete");
      const routingKey = policy.getByRole("textbox", { name: "Routing key", exact: true });
      const expectation = policy.getByRole("combobox", { name: "Expectation", exact: true });
      await test.step("The longest Expectation choice fits with a concrete key at laptop width", async () => {
        await expect(routingKey).toBeVisible();
        await expect(expectation).toBeVisible();
        const { width, naturalWidth } = await expectation.evaluate((control) => {
          // Measure the browser's native select width, including its dropdown indicator.
          const reference = control.cloneNode(true) as HTMLSelectElement;
          reference.style.cssText = "position: absolute; visibility: hidden; inline-size: max-content; max-inline-size: none";
          control.after(reference);
          const width = control.getBoundingClientRect().width;
          const naturalWidth = reference.getBoundingClientRect().width;
          reference.remove();
          return { width, naturalWidth };
        });
        expect(width).toBeGreaterThanOrEqual(naturalWidth);
      });
      await routingKey.fill("unbound");
      await expectation.selectOption("exactly");
      await policy.getByRole("button", { name: "Run routing check" }).click();
      const verdict = policy.getByRole("region", { name: "Verdict: undetermined" });
      await expect(verdict).toContainText("The capture lacks policy evidence for an alternate route.");
      await expect(verdict).toContainText("More destinations may be possible");
      await expect(page.getByRole("status", { name: "Routing operation status" })).toHaveText(
        "Routing check complete. Verdict undetermined. More destinations may be possible because a routing branch is unresolved.",
      );
      await expect(policy.getByText(/Predictions from captured configuration/)).toBeVisible();
      await verdict.screenshot({ path: testInfo.outputPath("undetermined.png") });
    });
  } finally {
    await context.close();
  }
});

test("a Basic viewer distinguishes omitted bindings from a captured empty section", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    for (const [section, verdict, status] of [
      ["omitted", "undetermined", "Undetermined"],
      ["empty", "violated", "No destination"],
    ]) {
      const routing = await openRoutingCapture(page, `routing-bindings-${section}`);
      await chooseRoutingOrigin(routing, "/", "publ", "publish");
      await routing.getByRole("checkbox", { name: "A · vhost /", exact: true }).check();
      await routing.getByRole("button", { name: "Run routing check" }).press("Enter");
      const result = routing.getByRole("region", { name: `Verdict: ${verdict}` });
      await expect(result).toBeVisible();
      const gap = "The bindings section was not captured.";
      await expect(result.getByText(gap)).toHaveCount(section === "omitted" ? 1 : 0);

      await openResultsTab(page, "Exchange routing coverage");
      const coverage = page.getByRole("tabpanel", { name: "Exchange routing coverage" });
      await coverage.getByLabel("Routing key context").selectOption("concrete");
      await coverage.getByRole("textbox", { name: "Routing key", exact: true }).fill("A");
      await coverage.getByRole("button", { name: "Run exchange coverage" }).press("Enter");
      const rows = coverage.getByRole("list", { name: "Exchange routing evidence" }).locator(":scope > li");
      const publish = rows.filter({ has: page.getByText("Evidence for publish · vhost /", { exact: true }) });
      await expect(publish.getByText(status, { exact: true })).toBeVisible();
      await publish.locator("summary").press("Enter");
      await expect(publish.getByText(gap)).toHaveCount(section === "omitted" ? 1 : 0);
      const defaultExchange = rows.filter({
        has: page.getByText("Evidence for (unnamed default exchange) · vhost /", { exact: true }),
      });
      await expect(defaultExchange.getByText("Destination possible", { exact: true })).toBeVisible();
      await defaultExchange.locator("summary").press("Enter");
      await expect(defaultExchange.getByRole("button", { name: "A · vhost /", exact: true })).toBeVisible();
    }
  } finally {
    await context.close();
  }
});

test("routing destinations navigate by exact queue identity and reveal hidden queues on request", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    const panel = await openRoutingCapture(page, "routing-fanout");
    const routingTab = page.getByRole("tab", { name: "Routing expectation" });
    const run = panel.getByRole("button", { name: "Run routing check" });
    const viewport = page.locator(".react-flow__viewport");
    const queues = page.getByRole("group", { name: "Resource visibility" }).getByRole("checkbox", { name: "Queues" });
    const otherVhost = page.getByRole("checkbox", { name: "other", exact: true });

    async function expectCenteredQueue(vhost: string) {
      const card = page.getByRole("button", { name: `Inspect queue A, vhost ${vhost}`, exact: true });
      await expect.poll(() => card.evaluate((element) => {
        const node = element.getBoundingClientRect();
        const canvas = element.closest(".topology-canvas")!.getBoundingClientRect();
        return Math.hypot(
          node.left + node.width / 2 - canvas.left - canvas.width / 2,
          node.top + node.height / 2 - canvas.top - canvas.height / 2,
        );
      })).toBeLessThan(3);
      const id = await card.evaluate((element) => element.closest(".react-flow__node")!.getAttribute("data-id"));
      const details = page.getByRole("region", { name: "Resource details" });
      await expect(details.getByText(id!, { exact: true })).toBeVisible();
    }

    await chooseRoutingOrigin(panel, "/", "keys", "direct-keys");
    const rootQueue = panel.getByRole("checkbox", { name: "A · vhost /", exact: true });
    await rootQueue.check();
    const layout = await completedLayoutGeneration(page);
    const beforeResult = await viewport.getAttribute("style");
    await run.click();
    const conditional = panel.getByRole("region", { name: "Conditional destinations" });
    const rootDestination = conditional.getByRole("button", { name: "A · vhost /", exact: true });
    await expect(rootDestination).toBeVisible();
    await expect(viewport).toHaveAttribute("style", beforeResult!);
    await run.focus();
    await page.keyboard.press("Tab");
    await expect(rootDestination).toBeFocused();
    await page.keyboard.press("Space");
    await expectCenteredQueue("/");
    expect(await completedLayoutGeneration(page)).toBe(layout);

    await routingTab.click();
    await expect(panel.getByRole("region", { name: "Verdict: undetermined" })).toBeVisible();
    await page.getByRole("button", { name: "Apply trace" }).click();
    await expect(page.getByRole("region", { name: "Trace results" })).toContainText("1 resource");
    await otherVhost.uncheck();
    await queues.uncheck();
    await completedLayoutGeneration(page);

    await chooseRoutingOrigin(panel, "other", "publ", "publish");
    await rootQueue.uncheck();
    await panel.getByRole("checkbox", { name: "A · vhost other", exact: true }).check();
    await run.click();
    const established = panel.getByRole("region", { name: "Established destinations" });
    const reveal = established.getByRole("button", { name: "Reveal A · vhost other", exact: true });
    await expect(reveal).toHaveAccessibleDescription(
      "Hidden by the active trace, the vhost filter, and resource visibility. Revealing it returns to Exploration view.",
    );
    await expect(page.getByRole("button", { name: "Clear trace" })).toBeVisible();
    await expect(otherVhost).not.toBeChecked();
    await expect(queues).not.toBeChecked();
    await expect(page.getByRole("button", { name: "Inspect queue A, vhost other", exact: true })).toHaveCount(0);
    await reveal.press("Enter");
    await expectCenteredQueue("other");
    await expect(page.getByRole("region", { name: "Graph presentation" })).toContainText("Exploration view");
    await expect(otherVhost).toBeChecked();
    await expect(queues).toBeChecked();

    await page.getByRole("button", { name: "Fit view" }).click();
    const afterFit = await viewport.getAttribute("style");
    await routingTab.click();
    await expect(panel.getByRole("region", { name: "Verdict: satisfied" })).toBeVisible();
    await expect(established.getByRole("button", { name: "A · vhost other", exact: true })).toBeVisible();
    await expect(viewport).toHaveAttribute("style", afterFit!);

    const revealedLayout = await completedLayoutGeneration(page);
    await page.getByRole("button", { name: "Reset layout" }).click();
    await expect(page.locator(".topology-canvas")).not.toHaveAttribute("data-layout-generation", revealedLayout);
    await completedLayoutGeneration(page);
    await viewport.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(viewport).toHaveAttribute("style", afterFit!);
  } finally {
    await context.close();
  }
});

test("routing distinguishes the unnamed exchange and selects only highlighted keyboard matches", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    const panel = await openRoutingCapture(page, "routing-fanout");
    await chooseRoutingVhost(panel, "/");
    await panel.getByRole("checkbox", { name: "A · vhost /", exact: true }).check();
    await panel.getByLabel("Routing key context").selectOption("concrete");
    await panel.getByRole("textbox", { name: "Routing key", exact: true }).fill("A");

    const origin = panel.getByRole("combobox", { name: "Origin exchange" });
    const suggestions = panel.getByRole("listbox");
    const run = panel.getByRole("button", { name: "Run routing check" });
    await origin.fill("default exchange");
    await expect(suggestions.getByRole("option", { selected: true })).toHaveCount(0);
    await origin.press("Enter");
    await expect(origin).toHaveValue("default exchange");
    await expect(suggestions.getByRole("option")).toHaveText(["(unnamed default exchange)", "(default exchange)"]);
    await expect(run).toBeDisabled();

    await origin.press("ArrowDown");
    await expect(suggestions.getByRole("option", { name: "(unnamed default exchange)", selected: true })).toBeVisible();
    await origin.press("Enter");
    await run.click();
    const unnamedVerdict = panel.getByRole("region", { name: "Verdict: satisfied" });
    await expect(unnamedVerdict).toContainText("(unnamed default exchange) · vhost /");
    await expect(unnamedVerdict.getByRole("region", { name: "Established destinations" }).getByRole("listitem"))
      .toHaveText(["A · vhost /"]);

    await origin.fill("default exchange");
    await suggestions.getByRole("option", { name: "(default exchange)", exact: true }).click();
    await run.click();
    const namedVerdict = panel.getByRole("region", { name: "Verdict: violated" });
    await expect(namedVerdict).toContainText("(default exchange) · vhost /");
    await expect(namedVerdict.getByRole("region", { name: "Established destinations" }).getByRole("listitem"))
      .toHaveText(["B · vhost /"]);
  } finally {
    await context.close();
  }
});

test("a routing check restores its exact capture on reload and preserves empty key semantics", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    const panel = await openRoutingCapture(page, "routing-fanout");
    await chooseRoutingOrigin(panel, "/", "keys", "direct-keys");
    const run = panel.getByRole("button", { name: "Run routing check" });
    await expect(run).toBeDisabled();
    await panel.getByRole("checkbox", { name: "A · vhost /", exact: true }).check();
    await run.click();
    const uncertain = panel.getByRole("region", { name: "Verdict: undetermined" });
    await expect(uncertain).toContainText("Unspecified");
    await expect(uncertain.getByRole("region", { name: "Conditional destinations" }).getByRole("listitem"))
      .toHaveText(["A · vhost /", "B · vhost /"]);
    await expect(page.getByRole("status", { name: "Routing operation status" })).toHaveText(
      "Routing check complete. Verdict undetermined. The routing key was unspecified or a binding key was unavailable.",
    );

    await panel.getByLabel("Routing key context").selectOption("concrete");
    await expect(panel.getByRole("textbox", { name: "Routing key" })).toHaveValue("");
    let starts = 0;
    await page.route("**/api/routing-runs", async (route) => {
      starts += 1;
      await route.continue();
    });
    // Hold the first scheduled poll until reload, so the real completed run
    // stays recoverable and the next document must poll the same run ID.
    let releasePoll: () => void = () => {};
    const heldPoll = new Promise<void>((resolve) => { releasePoll = resolve; });
    await page.route("**/api/routing-runs/*?*", async (route) => {
      await heldPoll;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await run.click();
    const poll = await page.waitForRequest((request) =>
      request.method() === "GET" && new URL(request.url()).pathname.startsWith("/api/routing-runs/"),
    );
    const sameRun = page.waitForResponse((response) => response.url() === poll.url() && response.ok());
    await page.reload();
    releasePoll();
    await sameRun;
    await expect(page.getByRole("combobox", { name: "Capture" })).toHaveValue("static:routing-fanout");
    await expect(panel.getByLabel("Origin virtual host")).toHaveValue("/");
    await expect(panel.getByRole("combobox", { name: "Origin exchange" })).toHaveValue("direct-keys");
    const verdict = panel.getByRole("region", { name: "Verdict: satisfied" });
    await expect(verdict).toContainText("Empty key");
    await expect(verdict.getByRole("region", { name: "Established destinations" }).getByRole("listitem"))
      .toHaveText(["A · vhost /"]);
    expect(starts).toBe(1);
  } finally {
    await context.close();
  }
});

test("a Basic viewer edits and recovers an ordered routing batch", async ({ browser }) => {
  const context = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto(basicOrigin);
    await readyGraph(page);
    const panel = await openRoutingCapture(page, "routing-fanout");
    const workflow = panel.getByLabel("Routing workflow");
    const note = panel.getByText("Predictions from captured configuration. Each check uses the full capture.", { exact: true });
    await expect(workflow).toHaveValue("single");
    const [noteBox, labelBox] = await Promise.all([note.boundingBox(), workflow.locator("..").boundingBox()]);
    expect(labelBox!.y - noteBox!.y - noteBox!.height).toBeGreaterThanOrEqual(10);
    expect((await workflow.boundingBox())!.width).toBeLessThan((await panel.boundingBox())!.width / 2);
    await workflow.selectOption("batch");
    const name = panel.getByRole("textbox", { name: "Check name" });
    const add = panel.getByRole("button", { name: "Add check" });
    const remove = panel.getByRole("button", { name: "Remove check" });
    const run = panel.getByRole("button", { name: "Run routing batch" });
    await expect(run).toBeDisabled();

    async function enterCheck(label: string, queue: string, concrete: boolean) {
      await name.fill(label);
      const host = panel.getByRole("combobox", { name: "Origin virtual host" });
      await host.fill("/");
      await host.press("ArrowDown");
      await host.press("Enter");
      const exchange = panel.getByRole("combobox", { name: "Origin exchange" });
      await exchange.fill("keys");
      await exchange.press("ArrowDown");
      await exchange.press("Enter");
      await panel.getByRole("checkbox", { name: `${queue} · vhost /`, exact: true }).press("Space");
      if (concrete) {
        await panel.getByLabel("Routing key context").selectOption("concrete");
        await expect(panel.getByRole("textbox", { name: "Routing key", exact: true })).toHaveValue("");
      }
    }

    await enterCheck("Unknown key", "A", false);
    await add.press("Enter");
    await expect(name).toBeFocused();
    await enterCheck("Empty reaches A", "A", true);
    await add.press("Enter");
    await enterCheck("Empty reaches B", "B", true);
    await add.press("Enter");
    await expect(run).toBeDisabled();
    await remove.press("Enter");
    await expect(name).toHaveValue("Empty reaches B");
    await panel.getByRole("button", { name: "Unknown key", exact: true }).press("Enter");
    await expect(name).toBeFocused();
    await name.fill("Unspecified key");
    await expect(run).toBeEnabled();

    let starts = 0;
    await page.route("**/api/routing-runs/batch", async (route) => {
      starts += 1;
      expect(route.request().postDataJSON().checks.map(({ routingKey }: { routingKey: string | null }) => routingKey))
        .toEqual([null, "", ""]);
      await route.continue();
    });
    let releasePoll = () => {};
    const heldPoll = new Promise<void>((resolve) => { releasePoll = resolve; });
    await page.route("**/api/routing-runs/*?*", async (route) => {
      await heldPoll;
      await route.continue().catch(() => {});
    }, { times: 1 });
    await run.press("Enter");
    const poll = await page.waitForRequest((request) =>
      request.method() === "GET" && new URL(request.url()).pathname.startsWith("/api/routing-runs/"),
    );
    const sameRun = page.waitForResponse((response) => response.url() === poll.url() && response.ok());
    await page.reload();
    releasePoll();
    await sameRun;
    await expect(page.getByRole("combobox", { name: "Capture" })).toHaveValue("static:routing-fanout");
    await expect(workflow).toHaveValue("batch");
    await expect(name).toHaveValue("Unspecified key");
    await expect(panel.getByLabel("Origin exchange")).toHaveValue("direct-keys");
    const results = panel.getByRole("list", { name: "Routing batch results" });
    const verdicts = results.locator("summary");
    await expect(verdicts).toHaveText([
      "Unspecified key · Verdict: undetermined",
      "Empty reaches A · Verdict: satisfied",
      "Empty reaches B · Verdict: violated",
    ]);
    for (const [index, keyLabel, category, queues] of [
      [0, "Unspecified", "Conditional destinations", ["A · vhost /", "B · vhost /"]],
      [1, "Empty key", "Established destinations", ["A · vhost /"]],
      [2, "Empty key", "Established destinations", ["A · vhost /"]],
    ] as const) {
      await verdicts.nth(index).press("Enter");
      const evidence = results.locator("details").nth(index);
      await expect(evidence.getByText(keyLabel, { exact: true })).toBeVisible();
      await expect(evidence.getByRole("region", { name: category }).getByRole("listitem"))
        .toHaveText([...queues]);
    }
    await expect(page.getByRole("status", { name: "Routing operation status" }))
      .toContainText("Routing batch complete. 3 checks.");
    expect(starts).toBe(1);
  } finally {
    await context.close();
  }
});

test("keeps bootstrap and health anonymous-safe, rejects credentials before upload parsing, and retries a cancelled native challenge", async ({
  browser,
  request,
}) => {
  const context = await browserContext(browser, basicOrigin);
  try {
    const page = await context.newPage();
    await observeFetchHeaders(page);
    await page.goto(basicOrigin);
    await expect(page.getByRole("button", { name: "Authenticate" })).toBeVisible();
    await expect(page.getByText(/native HTTP Basic credential prompt/i)).toBeVisible();
    await expect(page.locator(".topology-canvas")).toHaveCount(0);
    const bootstrap = await context.request.get(`${basicOrigin}/api/auth/session`);
    expect(bootstrap.status()).toBe(200);
    expect(await bootstrap.json()).toEqual({
      authMode: "basic",
      authenticated: false,
      loginPath: null,
      logoutPath: null,
      csrfToken: null,
    });
    const challenge = await context.request.get(`${basicOrigin}/api/access`);
    expect(challenge.status()).toBe(401);
    expect(challenge.headers()["www-authenticate"]).toBe(
      'Basic realm="Local browser tests", charset="UTF-8"',
    );
    for (const path of ["/api/health/live", "/api/health/ready"])
      expect((await context.request.get(`${basicOrigin}${path}`)).status()).toBe(200);
    const wrongCredentials = "Basic " + Buffer.from("analyst:wrong-password").toString("base64");
    const invalid = await context.request.post(`${basicOrigin}/api/definitions/upload`, {
      headers: { Authorization: wrongCredentials, "X-Test-Probe": "basic-invalid-credential" },
      multipart: {
        analysis_id: "forbidden-upload",
        definitions_file: {
          name: "definitions.json",
          mimeType: "application/json",
          buffer: Buffer.alloc(1024 * 1024, "x"),
        },
      },
    });
    expect(invalid.status()).toBe(401);
    expect(await invalid.json()).toMatchObject({ error: { code: "unauthorized", issues: [] } });
    expect(
      (await harnessState(request, basicOrigin)).probes["basic-invalid-credential"],
    ).toMatchObject({ bodyReads: 0, status: 401 });
    // No successful credentials have been cached. This changes only the
    // automation's native challenge answer; it never supplies credentials to JS.
    await context.setHTTPCredentials({ username: "analyst", password: basicPassword });
    await page.getByRole("button", { name: "Authenticate" }).click();
    await readyGraph(page);
    await assertNoExplicitAuthorization(page);
    await signOut(page);
  } finally {
    await context.close();
  }
});

test("isolates native Basic sessions and cleans uploads, SDK results, and idempotency for exactly one owner", async ({
  browser,
  request,
}) => {
  const owner = await browserContext(browser, basicOrigin, "analyst");
  const other = await browserContext(browser, basicOrigin, "analyst");
  try {
    const page = await owner.newPage();
    const otherPage = await other.newPage();
    await page.goto(basicOrigin);
    await otherPage.goto(basicOrigin);
    await readyGraph(page);
    await readyGraph(otherPage);
    const analysis = await upload(page, "basic-owner-a");
    const startRequest = page.waitForRequest(
      (value) => value.method() === "POST" && new URL(value.url()).pathname === "/api/scc-runs",
    );
    const scc = await runScc(page);
    const originalStart = await startRequest;
    const cycles = await runCycle(page);
    await upload(otherPage, "basic-owner-b");
    const otherRun = await runScc(otherPage);
    const ownerToken = await page.evaluate((key) => sessionStorage.getItem(key), sessionStorageKey);
    const otherToken = await otherPage.evaluate(
      (key) => sessionStorage.getItem(key),
      sessionStorageKey,
    );
    expect(ownerToken).toMatch(/^[a-f0-9-]{36}$/);
    expect(otherToken).not.toBe(ownerToken);
    const query = `?snapshot_revision=${encodeURIComponent(analysis.snapshotRevision)}`;
    const missing = await browserGet(
      otherPage,
      "/api/topology?source=session&analysis_id=unknown-private",
      otherToken!,
    );
    expect(missing.status).toBe(404);
    for (const path of [
      "/api/topology?source=session&analysis_id=basic-owner-a",
      `/api/scc-runs/${scc.runId}${query}`,
      `/api/cycle-runs/${cycles.runId}${query}`,
      `/api/cycle-runs/${cycles.runId}/cycles${query}`,
      `/api/cycle-runs/${cycles.runId}/cycles/0${query}`,
    ])
      expect(await browserGet(otherPage, path, otherToken!)).toEqual(missing);
    for (const path of [
      "/api/analyses/basic-owner-a",
      `/api/scc-runs/${scc.runId}${query}`,
      `/api/cycle-runs/${cycles.runId}${query}`,
    ]) {
      const rejected = await other.request.delete(`${basicOrigin}${path}`, {
        headers: { "X-Session-Token": otherToken! },
      });
      expect(rejected.status()).toBe(404);
      expect(await rejected.json()).toEqual(missing.body);
    }
    const before = await harnessState(request, basicOrigin);
    const logout = await signOut(page);
    expect((await logout.allHeaders())["clear-site-data"]).toBe('"cache", "cookies", "storage"');
    const after = await harnessState(request, basicOrigin);
    expect(after.uploads).toBe(before.uploads - 1);
    expect(after.runs).toBe(before.runs - 2);
    expect(after.resultFiles).toBe(before.resultFiles - 2);
    expect(await page.evaluate(() => ({ ...sessionStorage }))).toEqual({});
    await expect(page.getByText(/may retain and resend HTTP Basic credentials/i)).toBeVisible();
    expect(
      (
        await browserGet(
          otherPage,
          "/api/topology?source=session&analysis_id=basic-owner-b",
          otherToken!,
        )
      ).status,
    ).toBe(200);
    expect(
      (await browserGet(otherPage, `/api/scc-runs/${otherRun.runId}${query}`, otherToken!)).status,
    ).toBe(200);
    const oldRun = await owner.request.get(`${basicOrigin}/api/scc-runs/${scc.runId}${query}`, {
      headers: { "X-Session-Token": ownerToken! },
    });
    expect(oldRun.status()).toBe(404);
    // Reuse the prior logical owner and key through the browser credential
    // context: a fresh run proves the deleted key does not replay retained data.
    const replay = await owner.request.post(`${basicOrigin}/api/scc-runs`, {
      headers: {
        "X-Session-Token": ownerToken!,
        "Idempotency-Key": originalStart.headers()["idempotency-key"],
      },
      data: {
        source: "static",
        analysisId: "e2e-static-cycle",
        snapshotRevision: scc.snapshotRevision,
      },
    });
    expect(replay.status()).toBe(202);
    expect((await replay.json()).runId).not.toBe(scc.runId);
    expect(
      (
        await owner.request.post(`${basicOrigin}/api/auth/logout`, {
          headers: { "X-Session-Token": ownerToken! },
        })
      ).status(),
    ).toBe(204);
    await signOut(otherPage);
  } finally {
    await owner.close();
    await other.close();
  }
});

test("binds Basic ownership to the verified user as well as the logical browser UUID", async ({
  browser,
}) => {
  const owner = await browserContext(browser, basicOrigin, "analyst");
  const viewer = await browserContext(browser, basicOrigin, "viewer");
  try {
    const page = await owner.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    await upload(page, "basic-principal-owned");
    const run = await runScc(page);
    const token = await page.evaluate((key) => sessionStorage.getItem(key), sessionStorageKey);
    const viewerPage = await viewer.newPage();
    await viewerPage.goto(basicOrigin);
    await readyGraph(viewerPage);
    expect(
      (
        await browserGet(
          viewerPage,
          "/api/topology?source=session&analysis_id=basic-principal-owned",
          token!,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await browserGet(
          viewerPage,
          `/api/scc-runs/${run.runId}?snapshot_revision=${encodeURIComponent(run.snapshotRevision)}`,
          token!,
        )
      ).status,
    ).toBe(404);
    await signOut(page);
  } finally {
    await owner.close();
    await viewer.close();
  }
});

test("does not offer Basic as an OIDC bypass and keeps mode bootstrap contracts distinct", async ({
  browser,
  request,
}) => {
  const context = await browserContext(browser, basicOrigin, "analyst");
  try {
    const page = await context.newPage();
    await page.goto(basicOrigin);
    await readyGraph(page);
    const basicCookie = await context.cookies(basicOrigin);
    expect(basicCookie).toEqual([]);
    const basicCredential = "Basic " + Buffer.from(`analyst:${basicPassword}`).toString("base64");
    const oidc = await request.get(`${oidcOrigin}/api/access`, {
      ignoreHTTPSErrors: true,
      headers: { Authorization: basicCredential },
    });
    expect(oidc.status()).toBe(401);
    expect(oidc.headers()["www-authenticate"]).toBeUndefined();
    const bootstrap = await request.get(`${oidcOrigin}/api/auth/session`, {
      ignoreHTTPSErrors: true,
    });
    expect(await bootstrap.json()).toMatchObject({
      authMode: "oidc",
      authenticated: false,
      loginPath: "/api/auth/oidc/login",
    });
    expect(
      (
        await context.request.get(`${basicOrigin}/api/auth/oidc/login`, { maxRedirects: 0 })
      ).status(),
    ).toBe(404);
    const none = await request.get("http://127.0.0.1:4174/api/auth/session");
    expect(await none.json()).toEqual({
      authMode: "none",
      authenticated: true,
      loginPath: null,
      logoutPath: null,
      csrfToken: null,
    });
  } finally {
    await context.close();
  }
});
