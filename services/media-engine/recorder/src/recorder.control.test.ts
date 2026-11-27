import { describe, it, expect, vi } from "vitest";
import { RecorderService } from "./recorder.js";
import { handleRecordingControlEvent, handleSystemConfigChangedEvent } from "./main.js";

const fakePool = { query: vi.fn().mockResolvedValue([[]]) } as any;

describe("RecorderService recording control", () => {
  it("stores camera streams without spawning FFmpeg while recording is disabled", async () => {
    const recorder = new RecorderService({ pool: fakePool, recordingEnabled: false });
    const supervisor = await recorder.registerCamera(7, "rtsp://example/cam7");
    expect(supervisor).toBeUndefined();
    expect(recorder.getSupervisor(7)).toBeUndefined();
    expect((recorder as any).cameraStreams.get(7)).toBe("rtsp://example/cam7");
  });

  it("stops all supervisors on disable and resumes known cameras on enable", async () => {
    const recorder = new RecorderService({ pool: fakePool });
    (recorder as any).cameraStreams.set(7, "rtsp://example/cam7");
    const stop = vi.fn().mockResolvedValue(undefined);
    (recorder as any).supervisors.set(7, { stop });

    await recorder.setRecordingEnabled(false);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(recorder.getSupervisor(7)).toBeUndefined();
    expect((recorder as any).cameraStreams.get(7)).toBe("rtsp://example/cam7");

    const registerSpy = vi.spyOn(recorder, "registerCamera").mockResolvedValue(undefined);
    await recorder.setRecordingEnabled(true);
    expect(registerSpy).toHaveBeenCalledWith(7, "rtsp://example/cam7");
  });

  it("ignores malformed recording:control payloads", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recorder = { setRecordingEnabled: vi.fn().mockResolvedValue(undefined) } as any;

    await handleRecordingControlEvent("not-json", recorder);
    await handleRecordingControlEvent(JSON.stringify({ enabled: "yes" }), recorder);
    expect(recorder.setRecordingEnabled).not.toHaveBeenCalled();

    await handleRecordingControlEvent(JSON.stringify({ enabled: false }), recorder);
    expect(recorder.setRecordingEnabled).toHaveBeenCalledWith(false);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("serializes rapid disable/enable toggles without wiping resumed supervisors", async () => {
    const recorder = new RecorderService({ pool: fakePool });
    (recorder as any).cameraStreams.set(7, "rtsp://example/cam7");
    (recorder as any).cameraStreams.set(8, "rtsp://example/cam8");

    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const events: string[] = [];
    (recorder as any).supervisors.set(7, {
      stop: vi.fn(async () => {
        events.push("stop-start-7");
        await stopGate;
        events.push("stop-end-7");
      }),
    });
    (recorder as any).supervisors.set(8, {
      stop: vi.fn(async () => {
        events.push("stop-start-8");
        await stopGate;
        events.push("stop-end-8");
      }),
    });

    const registerSpy = vi.spyOn(recorder, "registerCamera").mockImplementation(async (camId) => {
      events.push(`resume-${camId}`);
      return undefined;
    });

    const pDisable = recorder.setRecordingEnabled(false);
    const pEnable = recorder.setRecordingEnabled(true);
    await Promise.resolve();
    expect(registerSpy).not.toHaveBeenCalled();

    releaseStop();
    await Promise.all([pDisable, pEnable]);

    expect(events.slice(0, 2).sort()).toEqual(["stop-start-7", "stop-start-8"]);
    expect(events.slice(2, 4).sort()).toEqual(["stop-end-7", "stop-end-8"]);
    expect(events.slice(4)).toEqual(["resume-7", "resume-8"]);
  });

  it("restarts active supervisors when FFmpeg-CLI config changes and skips when unchanged", async () => {
    const recorder = new RecorderService({ pool: fakePool, segmentSec: 3600, clockAligned: true });
    (recorder as any).supervisors.set(7, { config: { rtspUrl: "rtsp://example/cam7" }, stop: vi.fn() });
    const restartSpy = vi.spyOn(recorder, "restartActiveSupervisors").mockResolvedValue(undefined);

    await handleSystemConfigChangedEvent(
      JSON.stringify({ config: { recording: { segmentDurationMin: 60, clockAligned: true } } }),
      recorder
    );
    expect(restartSpy).not.toHaveBeenCalled();

    await handleSystemConfigChangedEvent(
      JSON.stringify({ config: { recording: { segmentDurationMin: 15, clockAligned: false } } }),
      recorder
    );
    expect(restartSpy).toHaveBeenCalledTimes(1);
  });
});
