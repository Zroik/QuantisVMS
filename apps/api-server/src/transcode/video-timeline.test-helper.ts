import fs from "node:fs/promises";
import path from "node:path";
import type { ProcessExecutor } from "../vmaf/runner.js";

/** Simulates the timestamp-preserving part of the media CLI for pipeline state tests. */
export function withVideoTimeline(execute: ProcessExecutor, sourceFrames?: number[]): ProcessExecutor {
  const ptsByFile = new Map<string, number[]>();
  const ok = { exitCode: 0, timedOut: false, stdout: "", stderr: "" };

  return async (cmd, args, timeout) => {
    const output = args.at(-1)!;
    if (cmd === "ffprobe" && (args.includes("-show_packets") || args.includes("-show_frames"))) {
      let pts = ptsByFile.get(output);
      if (!pts) {
        const result = await execute(cmd, args, timeout);
        if (result.exitCode !== 0) return result;
        const metadata = JSON.parse(result.stdout);
        const count = Number(metadata.streams[0].nb_frames);
        const duration = Number(metadata.format.duration);
        const step = count === 10 && duration === 60 ? 6000 : 40;
        pts = sourceFrames ?? Array.from({ length: count }, (_, i) => i * step);
        ptsByFile.set(output, pts);
      }
      return { ...ok, stdout: JSON.stringify({
        streams: [{ time_base: "1/1000" }],
        format: { start_time: 0 },
        packets: pts.map((pts, i) => ({ pts, flags: i % 25 === 0 ? "K_" : "__" })),
        frames: pts.map((best_effort_timestamp, i) => ({ best_effort_timestamp, key_frame: i % 25 === 0 ? 1 : 0 })),
      }) };
    }

    const result = await execute(cmd, args, timeout);
    if (cmd !== "ffmpeg" || result.exitCode !== 0) return result;
    const input = path.normalize(args[args.indexOf("-i") + 1]!);
    const filter = args[args.indexOf("-vf") + 1] ?? "";
    const bounds = filter.match(/trim=start_pts=(-?\d+):end_pts=(-?\d+)/);
    if (bounds) {
      const first = Number(bounds[1]);
      const last = Number(bounds[2]);
      const selected = ptsByFile.get(input)!.filter(pts => pts >= first && pts < last);
      const zero = filter.includes("PTS-STARTPTS") ? selected[0]! : first;
      ptsByFile.set(output, selected.map(pts => pts - zero));
      if (output.endsWith(".nut")) await fs.writeFile(output, "");
    } else if (args.includes("concat")) {
      const files = (await fs.readFile(input, "utf8")).trim().split("\n");
      let offset = 0;
      const pts: number[] = [];
      for (const line of files) {
        const chunk = ptsByFile.get(path.normalize(line.slice(6, -1)))!;
        pts.push(...chunk.map(value => value + offset));
        offset += (chunk.at(-1) ?? 0) + 40;
      }
      ptsByFile.set(output, pts);
    } else if (output.includes("dist_cq")) {
      ptsByFile.set(output, ptsByFile.get(input)!);
    } else if (args.includes("-filter_complex")) {
      const graph = args[args.indexOf("-filter_complex") + 1]!;
      const logPath = graph.match(/log_path='([^']+)'/)?.[1]?.replace(/\\:/g, ":");
      if (logPath && ptsByFile.has(input)) {
        const json = JSON.parse(await fs.readFile(logPath, "utf8"));
        const step = Number(graph.match(/n_subsample=(\d+)/)?.[1] ?? 1);
        const frames = ptsByFile.get(input)!.length;
        json.frames = Array.from({ length: Math.ceil(frames / step) }, (_, i) => ({
          ...json.frames[i % json.frames.length], frameNum: i * step,
        }));
        await fs.writeFile(logPath, JSON.stringify(json));
      }
    } else if (
      args.includes("-f") &&
      args.includes("null") &&
      args.includes("-progress") &&
      !result.stdout.trim() &&
      !result.stderr.trim() &&
      ptsByFile.has(input)
    ) {
      return {
        ...result,
        stdout: `frame=${ptsByFile.get(input)!.length}\nprogress=end\n`,
      };
    }
    return result;
  };
}

