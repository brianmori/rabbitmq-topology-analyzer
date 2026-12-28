import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/topology";
import { catalogueFixture } from "../test/api-fixtures";
import type { UploadResponse } from "../types/topology";
import { CaptureManager } from "./CaptureManager";

const uploadResponse = {
  analysis: {
    ...catalogueFixture.static[0],
    source: "session",
    analysisId: "uploaded",
    label: "Uploaded",
    expiresAt: "2026-08-11T20:00:00Z",
  },
  replaced: false,
} as const satisfies UploadResponse;

async function prepareUpload(user: ReturnType<typeof userEvent.setup>) {
  const dialog = screen.getByRole("dialog", { name: "Manage captures" });
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Close" })).toHaveFocus());
  const analysisId = within(dialog).getByLabelText("Analysis ID");
  await user.type(analysisId, "uploaded");
  expect(analysisId).toHaveValue("uploaded");
  await user.upload(
    within(dialog).getByLabelText("Definitions export"),
    new File(["definitions"], "definitions.json", { type: "application/json" }),
  );
  return dialog;
}

describe("CaptureManager", () => {
  it.each([
    ["new-capture", false],
    ["uploaded", true],
    [catalogueFixture.static[0].analysisId, false],
  ])(
    "defaults to create mode and checks whether %s is already used in the session",
    async (id, duplicate) => {
      const user = userEvent.setup();
      const upload = vi.fn().mockResolvedValue(uploadResponse);
      render(
        <CaptureManager
          open
          selectedAnalysis={uploadResponse.analysis}
          sessionAnalyses={[uploadResponse.analysis]}
          operationActive={false}
          onClose={vi.fn()}
          onUpload={upload}
          onDelete={vi.fn()}
        />,
      );
      await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus());
      const input = screen.getByLabelText("Analysis ID");
      expect(input).toHaveValue("");
      expect(screen.getByRole("radio", { name: "Upload a new capture" })).toBeChecked();
      await user.type(input, id);
      const file = new File(["definitions"], "definitions.json", { type: "application/json" });
      await user.upload(screen.getByLabelText("Definitions export"), file);
      await user.click(screen.getByRole("button", { name: "Upload capture" }));
      if (duplicate) {
        expect(input).toHaveFocus();
        expect(screen.getByRole("alert")).toHaveTextContent("A session capture already uses this ID.");
        expect(upload).not.toHaveBeenCalled();
      } else {
        expect(upload).toHaveBeenCalledWith(expect.objectContaining({ analysisId: id, uploadIntent: "create", definitionsFile: file }));
      }
    },
  );

  it("uses the explicitly chosen owned capture for replacement", async () => {
    const user = userEvent.setup();
    const other = { ...uploadResponse.analysis, analysisId: "other-capture", label: "Other capture" };
    const upload = vi.fn().mockResolvedValue({ analysis: other, replaced: true });
    render(<CaptureManager open selectedAnalysis={uploadResponse.analysis}
      sessionAnalyses={[uploadResponse.analysis, other]} operationActive={false}
      onClose={vi.fn()} onUpload={upload} onDelete={vi.fn()} />);

    await user.click(screen.getByRole("radio", { name: "Replace a capture" }));
    const target = screen.getByLabelText("Capture to replace");
    expect(target).toHaveValue("uploaded");
    await user.selectOptions(target, "other-capture");
    expect(screen.getByLabelText("Display label (optional)")).toHaveValue("Other capture");
    const file = new File(["definitions"], "definitions.json", { type: "application/json" });
    await user.upload(screen.getByLabelText("Definitions export"), file);
    await user.selectOptions(screen.getByLabelText("Broker default for quorum placement"), "Captured as unset");
    await user.click(screen.getByRole("button", { name: "Replace capture" }));
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({
      analysisId: "other-capture", uploadIntent: "replace", definitionsFile: file,
      quorumPlacementDefault: { tagKey: null },
    }));
    expect(await screen.findByText("Replaced Other capture.")).toBeVisible();
  });

  it("omits uncaptured evidence and preserves a key exactly after keyboard validation", async () => {
    const user = userEvent.setup();
    const upload = vi.fn().mockResolvedValue(uploadResponse);
    render(<CaptureManager open selectedAnalysis={null}
      sessionAnalyses={[]} operationActive={false}
      onClose={vi.fn()} onUpload={upload} onDelete={vi.fn()} />);
    const dialog = await prepareUpload(user);
    const mode = within(dialog).getByRole("combobox", { name: "Broker default for quorum placement" });
    const submit = within(dialog).getByRole("button", { name: "Upload capture" });
    expect(mode).toHaveDisplayValue("Not captured");
    expect(within(dialog).queryByLabelText("Broker default tag key")).toBeNull();
    await user.click(submit);
    await within(dialog).findByText("Uploaded Uploaded.");
    expect(upload.mock.calls[0][0]).not.toHaveProperty("quorumPlacementDefault");
    upload.mockClear();

    await user.selectOptions(mode, "Captured key");
    mode.focus();
    await user.tab();
    const key = within(dialog).getByLabelText("Broker default tag key");
    expect(key).toHaveFocus();
    await user.type(key, "  {Enter}");
    expect(key).toHaveFocus();
    expect(key).toHaveAccessibleDescription(/nonblank tag key/);
    expect(upload).not.toHaveBeenCalled();
    await user.clear(key);
    await user.type(key, " ÅZ ");
    await user.tab();
    expect(submit).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({
      quorumPlacementDefault: { tagKey: " ÅZ " },
    }));
  });

  it("associates an invalid trailing character with the ID, focuses it and retains files for correction", async () => {
    const user = userEvent.setup();
    const upload = vi.fn().mockResolvedValue(uploadResponse);
    render(
      <CaptureManager
        open
        selectedAnalysis={null}
        sessionAnalyses={[]}
        operationActive={false}
        onClose={vi.fn()}
        onUpload={upload}
        onDelete={vi.fn()}
      />,
    );
    const dialog = await prepareUpload(user);
    const input = within(dialog).getByLabelText("Analysis ID");
    const definitions = within(dialog).getByLabelText<HTMLInputElement>("Definitions export");
    const file = definitions.files![0];
    await user.clear(input);
    await user.type(input, "ux-example-");
    await user.click(within(dialog).getByRole("button", { name: "Upload capture" }));
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(
      /first and last characters must be letters or digits/,
    );
    expect(definitions.files![0]).toBe(file);
    expect(upload).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, "ux-example");
    await user.click(within(dialog).getByRole("button", { name: "Upload capture" }));
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ analysisId: "ux-example", definitionsFile: file }),
    );
  });

  it("associates a missing definitions error with the file input and focuses it", async () => {
    const user = userEvent.setup();
    const upload = vi.fn();
    render(
      <CaptureManager
        open
        selectedAnalysis={null}
        sessionAnalyses={[]}
        operationActive={false}
        onClose={vi.fn()}
        onUpload={upload}
        onDelete={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus());
    await user.type(screen.getByLabelText("Analysis ID"), "ux-example");
    await user.click(screen.getByRole("button", { name: "Upload capture" }));
    const input = screen.getByLabelText("Definitions export");
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Choose a definitions export.");
    expect(upload).not.toHaveBeenCalled();
  });
  it("keeps the analysis ID focused if the user reaches it before initial focus runs", async () => {
    const user = userEvent.setup();
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockReturnValueOnce(0);
    render(
      <CaptureManager
        open
        selectedAnalysis={null}
        sessionAnalyses={[]}
        operationActive={false}
        onClose={vi.fn()}
        onUpload={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Analysis ID");
    await user.click(input);
    const [[initialFocus]] = requestFrame.mock.calls;
    initialFocus(0);
    await user.keyboard("session-capture");

    expect(input).toHaveFocus();
    expect(input).toHaveValue("session-capture");
  });

  it("traps keyboard focus, closes with Escape, and restores the opener", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const manager = (open: boolean) => (
      <>
        <button type="button">Open capture manager</button>
        <CaptureManager
          open={open}
          sessionAnalyses={[]}
          selectedAnalysis={null}
          operationActive={false}
          onClose={onClose}
          onUpload={vi.fn()}
          onDelete={vi.fn()}
        />
      </>
    );
    const view = render(manager(false));
    const opener = screen.getByRole("button", { name: "Open capture manager" });
    opener.focus();

    view.rerender(manager(true));
    const close = await screen.findByRole("button", { name: "Close" });
    await waitFor(() => expect(close).toHaveFocus());

    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Upload capture" })).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    view.rerender(manager(false));
    expect(opener).toHaveFocus();
  });

  it("shows an indeterminate receipt/processing state until upload completes", async () => {
    const user = userEvent.setup();
    let resolveUpload: ((response: UploadResponse) => void) | undefined;
    const upload = vi.fn(
      () =>
        new Promise<UploadResponse>((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const onClose = vi.fn();
    const { rerender } = render(
      <CaptureManager
        open
        sessionAnalyses={[]}
        selectedAnalysis={null}
        operationActive={false}
        onClose={onClose}
        onUpload={upload}
        onDelete={vi.fn()}
      />,
    );
    const dialog = await prepareUpload(user);

    await user.click(within(dialog).getByRole("button", { name: "Upload capture" }));

    expect(
      within(dialog).getByRole("button", { name: "Uploading and processing…" }),
    ).toBeDisabled();
    expect(
      within(dialog).getByText("Receiving and validating the captured snapshot…"),
    ).toBeVisible();
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    rerender(
      <CaptureManager
        open
        sessionAnalyses={[]}
        selectedAnalysis={uploadResponse.analysis}
        operationActive={false}
        onClose={vi.fn()}
        onUpload={upload}
        onDelete={vi.fn()}
      />,
    );
    expect(
      within(dialog).getByRole("button", { name: "Uploading and processing…" }),
    ).toBeDisabled();
    resolveUpload?.(uploadResponse);
    expect(await within(dialog).findByText("Uploaded Uploaded.")).toBeVisible();
  });

  it.each([
    ["Queue observations", "Exchange observations"],
    ["Exchange observations", "Queue observations"],
  ])("focuses missing %s after choosing only %s", async (missing, supplied) => {
    const user = userEvent.setup();
    const upload = vi.fn().mockResolvedValue(uploadResponse);
    render(
      <CaptureManager
        open
        sessionAnalyses={[]}
        selectedAnalysis={null}
        operationActive={false}
        onClose={vi.fn()}
        onUpload={upload}
        onDelete={vi.fn()}
      />,
    );
    const dialog = await prepareUpload(user);
    await user.upload(
      within(dialog).getByLabelText(supplied),
      new File(["queues"], "queues.json", { type: "application/json" }),
    );

    await user.click(within(dialog).getByRole("button", { name: "Upload capture" }));

    expect(upload).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Queue and exchange observation files must be supplied together.",
    );
    expect(within(dialog).getByLabelText(missing)).toHaveFocus();
    expect(within(dialog).getByLabelText(missing)).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByLabelText(missing)).toHaveAccessibleDescription(
      "Queue and exchange observation files must be supplied together.",
    );
  });

  it.each([
    [new ApiError(413, "capture_upload_too_large", "", null), "exceed the configured aggregate"],
    [new ApiError(400, "invalid_capture", "", null), "SDK could not validate"],
    [
      new ApiError(409, "session_analysis_limit_reached", "", null),
      "reached its retained-capture limit",
    ],
    [
      new ApiError(503, "session_store_capacity_reached", "", "1"),
      "service is at its retained-capture capacity",
    ],
    [new ApiError(409, "analysis_has_active_work", "", null), "has active upload or graph work"],
    [new ApiError(503, "analysis_capacity_unavailable", "", "2"), "Retry after 2 second(s)"],
    [new ApiError(422, "quorum_placement_default_invalid", "private-marker", null), "displayable broker default tag key"],
  ])("renders an actionable safe upload error for %#", async (error, expected) => {
    const user = userEvent.setup();
    const upload = vi.fn().mockRejectedValue(error);
    render(
      <CaptureManager
        open
        sessionAnalyses={[]}
        selectedAnalysis={null}
        operationActive={false}
        onClose={vi.fn()}
        onUpload={upload}
        onDelete={vi.fn()}
      />,
    );
    const dialog = await prepareUpload(user);

    await user.click(within(dialog).getByRole("button", { name: "Upload capture" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(expected);
    expect(upload).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ analysisId: "uploaded" }));
  });
});
