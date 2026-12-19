import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import {
  FILMSTRIP_FRAME_HEIGHT,
  FILMSTRIP_FRAME_WIDTH,
  filmstripExtractOrder,
  filmstripFrameFile,
  filmstripFrameTime,
  KEYFRAME_GAP_PROBE_SEC,
  SCRUB_KEYFRAME_INTERVAL_SEC,
} from "@clipper/shared";

const require = createRequire(import.meta.url);

export type Probe = {
  duration: number;
  fps: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  audioRate: number;
  audioChannels: number;
};

function modulePath(mod: unknown): string {
  if (typeof mod === "string" && mod.length > 0) return mod;
  if (mod && typeof mod === "object" && "default" in mod) {
    const d = (mod as { default: unknown }).default;
    if (typeof d === "string" && d.length > 0) return d;
  }
  throw new Error("binary path missing");
}

function ffmpegBin(): string {
  const fromEnv = process.env.CLIPPER_FFMPEG;
  if (fromEnv) return fromEnv;
  return modulePath(require("ffmpeg-static"));
}

function ffprobeBin(): string {
  const fromEnv = process.env.CLIPPER_FFPROBE;
  if (fromEnv) return fromEnv;
  const ffprobeStatic = require("ffprobe-static") as { path: string };
  return modulePath(ffprobeStatic.path);
}

export function runCommand(
  bin: string,
  args: string[],
  onStdout?: (chunk: string) => void,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
      onStdout?.(c);
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
}

export async function runFfmpeg(
  args: string[],
  progress?: { duration: number; onProgress: (fraction: number) => void },
): Promise<void> {
  const head = ["-hide_banner", "-y"];
  let onStdout: ((chunk: string) => void) | undefined;
  if (progress && progress.duration > 0) {
    head.push("-progress", "pipe:1", "-nostats");
    let remainder = "";
    onStdout = (chunk) => {
      const lines = (remainder + chunk).split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        const m = /^out_time_us=(\S+)/.exec(line.trim());
        if (!m) continue;
        const us = Number(m[1]);
        if (!Number.isFinite(us)) continue;
        const fraction = Math.min(1, Math.max(0, us / 1e6 / progress.duration));
        progress.onProgress(fraction);
      }
    };
  }
  const { code, stderr } = await runCommand(
    ffmpegBin(),
    [...head, ...args],
    onStdout,
  );
  if (code !== 0) {
    throw new Error(stderr.trim() || `ffmpeg exited ${code}`);
  }
}

export async function mediaFileReady(filePath: string): Promise<boolean> {
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size <= 32) return false;
    const probe = await probeFile(filePath);
    return probe.duration > 0.04 && probe.width > 0;
  } catch {
    return false;
  }
}

export async function probeFile(filePath: string): Promise<Probe> {
  const { stdout, code, stderr } = await runCommand(ffprobeBin(), [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);
  if (code !== 0) {
    throw new Error(stderr.trim() || "ffprobe failed");
  }
  const json = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      sample_rate?: string;
      channels?: number;
    }>;
  };
  const video = json.streams?.find((s) => s.codec_type === "video");
  const audio = json.streams?.find((s) => s.codec_type === "audio");
  if (!video) throw new Error("no video stream");
  const rate = video.avg_frame_rate && video.avg_frame_rate !== "0/0"
    ? video.avg_frame_rate
    : video.r_frame_rate ?? "30/1";
  const [num, den] = rate.split("/").map(Number);
  const fps = den ? num / den : Number(rate) || 30;
  return {
    duration: Number(json.format?.duration ?? 0),
    fps,
    width: video.width ?? 0,
    height: video.height ?? 0,
    videoCodec: video.codec_name ?? "",
    audioCodec: audio?.codec_name ?? "",
    audioRate: audio?.sample_rate ? Number(audio.sample_rate) : 0,
    audioChannels: audio?.channels ?? 0,
  };
}

export async function keyframesNear(
  filePath: string,
  time: number,
  window = 2,
): Promise<number[]> {
  const from = Math.max(0, time - window);
  const to = time + window;
  const { stdout, code } = await runCommand(ffprobeBin(), [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time,flags",
    "-read_intervals",
    `${from}%${to}`,
    "-of",
    "csv=p=0",
    filePath,
  ]);
  if (code !== 0) return [];
  const times: number[] = [];
  for (const line of stdout.split("\n")) {
    const [pts, flags] = line.trim().split(",");
    if (!pts || !flags) continue;
    if (flags.includes("K")) {
      const t = Number(pts);
      if (Number.isFinite(t)) times.push(t);
    }
  }
  return times;
}

/** Largest gap between keyframes in the first KEYFRAME_GAP_PROBE_SEC of the file. */
export async function keyframeGap(filePath: string): Promise<number> {
  const { stdout, code } = await runCommand(ffprobeBin(), [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time,flags",
    "-read_intervals",
    `%+${KEYFRAME_GAP_PROBE_SEC}`,
    "-of",
    "csv=p=0",
    filePath,
  ]);
  if (code !== 0) throw new Error("ffprobe failed to read keyframes");
  const keys: number[] = [];
  let last = -Infinity;
  for (const line of stdout.split("\n")) {
    const [pts, flags] = line.trim().split(",");
    if (!pts) continue;
    const t = Number(pts);
    if (!Number.isFinite(t)) continue;
    if (t > last) last = t;
    if (flags?.includes("K")) keys.push(t);
  }
  keys.sort((a, b) => a - b);
  let gap = 0;
  for (let i = 1; i < keys.length; i++) gap = Math.max(gap, (keys[i] ?? 0) - (keys[i - 1] ?? 0));
  const tail = keys[keys.length - 1];
  if (tail !== undefined && last > tail) gap = Math.max(gap, last - tail);
  return gap;
}

function scrubGop(fps: number): string {
  return String(Math.max(1, Math.round((fps || 30) * SCRUB_KEYFRAME_INTERVAL_SEC)));
}

export function onKeyframe(t: number, keyframes: number[], fps: number): boolean {
  const tol = Math.max(1 / Math.max(fps, 1), 0.04);
  return keyframes.some((k) => Math.abs(k - t) <= tol);
}

const SCALE =
  "scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,setsar=1";
const STRIP_SCALE =
  `scale=${FILMSTRIP_FRAME_WIDTH}:${FILMSTRIP_FRAME_HEIGHT}:force_original_aspect_ratio=decrease,pad=${FILMSTRIP_FRAME_WIDTH}:${FILMSTRIP_FRAME_HEIGHT}:(ow-iw)/2:(oh-ih)/2,setsar=1`;

export async function extractStill(
  input: string,
  time: number,
  output: string,
  strip = false,
): Promise<void> {
  await runFfmpeg([
    "-ss",
    Math.max(0, time).toFixed(3),
    "-i",
    input,
    "-frames:v",
    "1",
    "-vf",
    strip ? STRIP_SCALE : SCALE,
    "-q:v",
    "4",
    output,
  ]);
  if (!fs.existsSync(output)) {
    throw new Error(`ffmpeg wrote no frame at ${time.toFixed(3)}s`);
  }
}

export async function extractThumbs(
  input: string,
  duration: number,
  outputs: string[],
  onFrame?: (index: number, total: number) => void,
): Promise<void> {
  const n = outputs.length;
  const last = duration > 0 ? Math.max(0, duration - 0.04) : 0;
  for (let i = 0; i < n; i++) {
    const t = Math.min(duration * ((i + 0.5) / n), last);
    const out = outputs[i];
    if (!out) continue;
    await extractStill(input, t, out);
    onFrame?.(i, n);
  }
}

const AUDIO_LEVEL_SAMPLE_RATE = 8000;

/**
 * Loudness of the first audio stream per 1/rate s window, as 0..1 on a dB scale
 * from floorDb to full scale. Decodes to 8 kHz mono PCM and takes the RMS of each window.
 */
export function extractAudioLevels(
  input: string,
  rate: number,
  floorDb: number,
  range?: { start: number; end: number },
): Promise<number[]> {
  const args = ["-hide_banner", "-nostdin", "-v", "error"];
  if (range) {
    args.push("-ss", range.start.toFixed(3), "-t", Math.max(range.end - range.start, 0.04).toFixed(3));
  }
  args.push(
    "-i",
    input,
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-ac",
    "1",
    "-ar",
    String(AUDIO_LEVEL_SAMPLE_RATE),
    "-f",
    "s16le",
    "-",
  );
  const window = Math.max(1, Math.round(AUDIO_LEVEL_SAMPLE_RATE / rate));
  const levels: number[] = [];
  let sumSq = 0;
  let samples = 0;
  let carry: Buffer | null = null;
  const push = () => {
    const rms = Math.sqrt(sumSq / samples) / 32768;
    const db = rms > 0 ? 20 * Math.log10(rms) : floorDb;
    const level = Math.min(1, Math.max(0, (db - floorDb) / -floorDb));
    levels.push(Math.round(level * 100) / 100);
    sumSq = 0;
    samples = 0;
  };
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      const buf: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let i = 0; i < usable; i += 2) {
        const v = buf.readInt16LE(i);
        sumSq += v * v;
        samples += 1;
        if (samples === window) push();
      }
      carry = usable < buf.length ? buf.subarray(usable) : null;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `ffmpeg exited ${code}`));
        return;
      }
      if (samples > 0) push();
      resolve(levels);
    });
  });
}

export async function extractFilmstrip(
  input: string,
  duration: number,
  count: number,
  dir: string,
  onFrame?: (index: number, readyCount: number) => void,
  timeOffset = 0,
): Promise<number[]> {
  let ready = 0;
  const failed: number[] = [];
  for (const i of filmstripExtractOrder(count)) {
    const out = `${dir}/${filmstripFrameFile(i)}`;
    if (!fs.existsSync(out)) {
      const t = timeOffset + filmstripFrameTime(i, count, duration);
      try {
        await extractStill(input, t, out, true);
      } catch {
        // e.g. no video frame at this time; leave an empty slot and keep going
        fs.rmSync(out, { force: true });
        failed.push(i);
        continue;
      }
    }
    ready += 1;
    onFrame?.(i, ready);
  }
  return failed;
}

export async function cutCopy(
  input: string,
  start: number,
  end: number,
  output: string,
): Promise<void> {
  await runFfmpeg([
    "-ss",
    start.toFixed(3),
    "-to",
    end.toFixed(3),
    "-i",
    input,
    "-c",
    "copy",
    "-avoid_negative_ts",
    "make_zero",
    output,
  ]);
}

export async function cutEncode(
  input: string,
  start: number,
  end: number,
  output: string,
  fps: number,
): Promise<void> {
  const dur = Math.max(end - start, 0.04);
  await runFfmpeg([
    "-ss",
    start.toFixed(3),
    "-i",
    input,
    "-t",
    dur.toFixed(3),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-g",
    scrubGop(fps),
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    output,
  ]);
}

export function writeConcatList(listFile: string, files: string[]): void {
  const body = files
    .map((file) => {
      const abs = path.resolve(file);
      return `file '${abs.replaceAll("'", "'\\''")}'`;
    })
    .join("\n");
  fs.writeFileSync(listFile, `${body}\n`);
}

export async function concatCopy(listFile: string, output: string): Promise<void> {
  await runFfmpeg([
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listFile,
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    output,
  ]);
}

export async function encodePreview(
  input: string,
  output: string,
  hasAudio: boolean,
  fps: number,
  duration: number,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const tmp = `${output}.part.mp4`;
  const progress = onProgress ? { duration, onProgress } : undefined;
  if (await mediaFileReady(output)) {
    fs.rmSync(tmp, { force: true });
    return;
  }
  if (await mediaFileReady(tmp)) {
    fs.rmSync(output, { force: true });
    fs.renameSync(tmp, output);
    return;
  }
  fs.rmSync(tmp, { force: true });
  fs.rmSync(output, { force: true });
  const audio = hasAudio
    ? ["-c:a", "aac", "-b:a", "160k", "-ac", "2"]
    : ["-an"];
  const finish = () => {
    fs.renameSync(tmp, output);
  };
  if (process.platform === "darwin") {
    try {
      await runFfmpeg([
        "-i",
        input,
        "-c:v",
        "h264_videotoolbox",
        "-g",
        scrubGop(fps),
        "-b:v",
        "8M",
        "-pix_fmt",
        "yuv420p",
        "-tag:v",
        "avc1",
        ...audio,
        "-movflags",
        "+faststart",
        tmp,
      ], progress);
      finish();
      return;
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }
  await runFfmpeg([
    "-i",
    input,
    "-c:v",
    "libx264",
    "-g",
    scrubGop(fps),
    "-preset",
    "ultrafast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-tag:v",
    "avc1",
    ...audio,
    "-movflags",
    "+faststart",
    tmp,
  ], progress);
  finish();
}

export async function concatEncode(
  listFile: string,
  output: string,
  width: number,
  height: number,
  fps: number,
): Promise<void> {
  const evenW = width % 2 === 0 ? width : width + 1;
  const evenH = height % 2 === 0 ? height : height + 1;
  await runFfmpeg([
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listFile,
    "-vf",
    `scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,fps=${Math.max(fps, 1).toFixed(3)},setsar=1`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    output,
  ]);
}

