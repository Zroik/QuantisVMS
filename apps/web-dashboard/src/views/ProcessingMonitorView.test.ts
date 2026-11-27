import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import ProcessingMonitorView from "./ProcessingMonitorView.vue";
import { apiClient } from "../services/apiClient.js";

describe("ProcessingMonitorView", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders exactly 1 row per video file with determinate and indeterminate progress", async () => {
    vi.spyOn(apiClient, "request").mockResolvedValue({
      summary: {
        activeCount: 2,
        queuedCount: 0,
        waitingRawCount: 1,
        workerOnline: true,
        compressionDelayHours: 1,
      },
      items: [
        {
          recordingId: 2389,
          cameraId: 177,
          cameraName: "IP Webcam (Hotspot)",
          fileName: "20261123_040117_1_2.mp4",
          status: "ENCODING",
          stageDetail: "Encoding chunk 11/12 · CQ 48",
          progressPct: 74,
          chunkCurrent: 11,
          chunkTotal: 12,
          durationSec: 1948,
          rawSizeBytes: 4901745279,
          compressedSizeBytes: null,
          optimalCq: null,
          vmafMean: null,
          vmafP25: null,
          attempts: 0,
          updatedAt: "2026-11-23T06:24:57.000Z",
        },
        {
          recordingId: 2394,
          cameraId: 177,
          cameraName: "IP Webcam (Hotspot)",
          fileName: "20261123_061000_1_17.mp4",
          status: "RECORDING",
          stageDetail: "Recording live stream",
          progressPct: null,
          chunkCurrent: null,
          chunkTotal: null,
          durationSec: null,
          rawSizeBytes: null,
          compressedSizeBytes: null,
          optimalCq: null,
          vmafMean: null,
          vmafP25: null,
          attempts: 0,
          updatedAt: "2026-11-23T06:25:00.000Z",
        },
        {
          recordingId: 2387,
          cameraId: 177,
          cameraName: "IP Webcam (Hotspot)",
          fileName: "20261123_031553_1_1.mp4",
          status: "COMPLETED",
          stageDetail: "Verified & published",
          progressPct: 100,
          chunkCurrent: null,
          chunkTotal: null,
          durationSec: 2648,
          rawSizeBytes: 6594320682,
          compressedSizeBytes: 970137514,
          optimalCq: 18,
          vmafMean: 75.57,
          vmafP25: 0,
          attempts: 0,
          updatedAt: "2026-11-23T06:23:08.000Z",
        },
      ],
    });

    const wrapper = mount(ProcessingMonitorView);
    await flushPromises();

    const rows = wrapper.findAll("tbody tr");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.text()).toContain("20261123_040117_1_2.mp4");
    expect(rows[0]!.text()).toContain("Encoding chunk 11/12");

    const progresses = wrapper.findAll("progress.stage-progress");
    expect(progresses).toHaveLength(3);
    expect(progresses[0]!.attributes("value")).toBe("74");
    expect(progresses[1]!.attributes("value")).toBeUndefined();
    expect(progresses[2]!.attributes("value")).toBe("100");

    // Filter to Active only -> 2 rows
    const buttons = wrapper.findAll(".seg button");
    await buttons[1]!.trigger("click");
    expect(wrapper.findAll("tbody tr")).toHaveLength(2);
  });

  it("renders accessible alert banner when API request fails", async () => {
    vi.spyOn(apiClient, "request").mockRejectedValue(new Error("Network offline"));

    const wrapper = mount(ProcessingMonitorView);
    await flushPromises();

    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain("Network offline");
  });

  it("renders Phase 2/3 stage tokens and timing metadata gracefully", async () => {
    vi.spyOn(apiClient, "request").mockResolvedValue({
      summary: {
        activeCount: 4,
        queuedCount: 0,
        waitingRawCount: 0,
        workerOnline: true,
        compressionDelayHours: 1,
      },
      items: [
        {
          recordingId: 3001,
          cameraId: 1,
          cameraName: "Cam 1",
          fileName: "a.mp4",
          status: "PROBING",
          stageDetail: "stage_source_ext4",
          progressPct: 12,
          chunkCurrent: null,
          chunkTotal: null,
          durationSec: 60,
          rawSizeBytes: 100_000_000,
          compressedSizeBytes: null,
          optimalCq: null,
          vmafMean: null,
          vmafP25: null,
          attempts: 0,
          updatedAt: "2026-11-23T06:24:57.000Z",
          queued_at: "2026-11-23T06:20:00.000Z",
          processing_started_at: "2026-11-23T06:24:00.000Z",
          stage_started_at: "2026-11-23T06:24:30.000Z",
        },
        {
          recordingId: 3002,
          cameraId: 1,
          cameraName: "Cam 1",
          fileName: "b.mp4",
          status: "PROBING",
          stageDetail: "probe_metadata",
          progressPct: 15,
          chunkCurrent: null,
          chunkTotal: null,
          durationSec: 60,
          rawSizeBytes: 100_000_000,
          compressedSizeBytes: null,
          optimalCq: null,
          vmafMean: null,
          vmafP25: null,
          attempts: 0,
          updatedAt: "2026-11-23T06:24:57.000Z",
          processing_started_at: "2026-11-23T06:24:10.000Z",
        },
        {
          recordingId: 3003,
          cameraId: 1,
          cameraName: "Cam 1",
          fileName: "c.mp4",
          status: "PROBING",
          stageDetail: "timeline_source",
          progressPct: 18,
          chunkCurrent: null,
          chunkTotal: null,
          durationSec: 60,
          rawSizeBytes: 100_000_000,
          compressedSizeBytes: null,
          optimalCq: null,
          vmafMean: null,
          vmafP25: null,
          attempts: 0,
          updatedAt: "2026-11-23T06:24:57.000Z",
          queued_at: "2026-11-23T06:21:00.000Z",
        },
        {
          recordingId: 3004,
          cameraId: 1,
          cameraName: "Cam 1",
          fileName: "d.mp4",
          status: "VERIFYING",
          stageDetail: "verify_retry",
          progressPct: 90,
          chunkCurrent: 2,
          chunkTotal: 4,
          durationSec: 60,
          rawSizeBytes: 100_000_000,
          compressedSizeBytes: null,
          optimalCq: 28,
          vmafMean: null,
          vmafP25: null,
          attempts: 1,
          updatedAt: "2026-11-23T06:24:57.000Z",
        },
      ],
    });

    const wrapper = mount(ProcessingMonitorView);
    await flushPromises();

    const rows = wrapper.findAll("tbody tr");
    expect(rows).toHaveLength(4);
    expect(rows[0]!.text()).toContain("Staging source to scratch");
    expect(rows[0]!.text()).toContain("Stage ");
    expect(rows[1]!.text()).toContain("Probing media metadata");
    expect(rows[1]!.text()).toContain("Started ");
    expect(rows[2]!.text()).toContain("Scanning source timeline");
    expect(rows[2]!.text()).toContain("Queued ");
    expect(rows[3]!.text()).toContain("Re-encoding chunk 2/4 for VMAF retry");
  });
});
