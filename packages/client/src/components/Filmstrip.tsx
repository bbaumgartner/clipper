import { useEffect, useMemo, useRef } from "react";
import {
  FILMSTRIP_FRAME_WIDTH,
  filmstripVisibleIndices,
  type AudioLevels,
  type Filmstrip,
} from "@clipper/shared";
import { stripFrameUrl } from "../api";

const FRAME_W = FILMSTRIP_FRAME_WIDTH;

type LaidOut = { index: number; time: number; x: number; width: number; ready: boolean };

function layoutFrames(
  strip: Filmstrip | null,
  duration: number,
  currentTime: number,
  magnify: boolean,
): LaidOut[] {
  const count = strip?.count ?? 0;
  if (count <= 0) return [];
  const indices = filmstripVisibleIndices(count, duration, currentTime, magnify);
  return indices.map((index, i) => {
    const frame = strip?.frames[index];
    return {
      index,
      time: frame?.time ?? 0,
      x: i * FRAME_W,
      width: FRAME_W,
      ready: frame?.ready ?? false,
    };
  });
}

function secondsToPrevCut(currentTime: number, marks: number[]): number {
  const prev = Math.max(0, ...[0, ...marks].filter((m) => m < currentTime));
  return Math.max(0, currentTime - prev);
}

function formatSeconds(sec: number): string {
  return `${sec.toFixed(1)}s`;
}

function xAtTime(t: number, items: LaidOut[]): number {
  if (items.length === 0) return 0;
  const centers = items.map((it) => ({ t: it.time, x: it.x + it.width / 2 }));
  const first = centers[0];
  const last = centers[centers.length - 1];
  if (!first || !last) return 0;
  if (t <= first.t) return first.x;
  if (t >= last.t) return last.x;
  for (let i = 1; i < centers.length; i++) {
    const b = centers[i];
    const a = centers[i - 1];
    if (!a || !b || t > b.t) continue;
    const span = b.t - a.t;
    const u = span > 0 ? (t - a.t) / span : 0;
    return a.x + u * (b.x - a.x);
  }
  return last.x;
}

/** Pixels per column of the volume graph. */
const VOLUME_STEP_PX = 2;
/** Share of the frame height a full-scale level reaches. */
const VOLUME_MAX_HEIGHT = 0.55;

/**
 * Inverse of xAtTime over the frame centers, extended past the first and last
 * center with the slope of the nearest segment so the graph covers the whole strip.
 */
function timesAtColumns(items: LaidOut[], totalW: number, step: number): number[] {
  const centers = items.map((it) => ({ t: it.time, x: it.x + it.width / 2 }));
  const out: number[] = [];
  if (centers.length < 2) return out;
  let seg = 0;
  for (let x = 0; x <= totalW; x += step) {
    while (seg < centers.length - 2 && x > centers[seg + 1]!.x) seg += 1;
    const a = centers[seg]!;
    const b = centers[seg + 1]!;
    const span = b.x - a.x;
    out.push(span > 0 ? a.t + ((x - a.x) / span) * (b.t - a.t) : a.t);
  }
  return out;
}

/** Closed SVG path of the loudest level in each column, rising from y = 100. */
function volumePath(levels: AudioLevels, items: LaidOut[], totalW: number): string {
  const times = timesAtColumns(items, totalW, VOLUME_STEP_PX);
  if (times.length < 2 || levels.levels.length === 0) return "";
  const last = levels.levels.length - 1;
  const parts = ["M0 100"];
  for (let i = 0; i < times.length - 1; i++) {
    const t0 = times[i]!;
    const t1 = times[i + 1]!;
    let peak = 0;
    if (t1 > 0) {
      const from = Math.max(0, Math.floor(t0 * levels.rate));
      const to = Math.min(last, Math.max(from, Math.ceil(t1 * levels.rate) - 1));
      for (let j = from; j <= to; j++) peak = Math.max(peak, levels.levels[j] ?? 0);
    }
    const y = (100 * (1 - peak * VOLUME_MAX_HEIGHT)).toFixed(1);
    const x = i * VOLUME_STEP_PX;
    parts.push(`L${x} ${y}L${x + VOLUME_STEP_PX} ${y}`);
  }
  parts.push(`L${(times.length - 1) * VOLUME_STEP_PX} 100Z`);
  return parts.join("");
}

export function FilmstripView(props: {
  kind: "source" | "clip";
  id: string;
  strip: Filmstrip | null;
  levels?: AudioLevels | null;
  currentTime: number;
  duration: number;
  magnify?: boolean;
  marks?: number[];
  onCut?: () => void;
  onDeleteCut?: (t: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const duration = props.duration || props.strip?.duration || 1;
  const magnify = props.magnify === true;
  const items = layoutFrames(props.strip, duration, props.currentTime, magnify);
  const totalW = Math.max(items.length * FRAME_W, 1);
  const playhead = xAtTime(props.currentTime, items);
  const canCut = props.onCut != null;
  const gapSec = secondsToPrevCut(props.currentTime, props.marks ?? []);
  const levels =
    props.levels?.status === "ready" &&
    props.levels.kind === props.kind &&
    props.levels.id === props.id
      ? props.levels
      : null;
  const layoutKey = items.map((it) => `${it.index}@${it.time}`).join(",");
  // items is rebuilt every render; layoutKey captures everything the path depends on.
  const volume = useMemo(() => (levels ? volumePath(levels, items, totalW) : ""), [levels, layoutKey, totalW]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const left = playhead - el.clientWidth / 2;
    el.scrollLeft = Math.max(0, left);
  }, [playhead]);

  return (
    <div
      className={`filmstrip-wrap${magnify ? " magnify" : ""}${canCut ? " has-cut" : ""}`}
      ref={scroller}
    >
      <div className="filmstrip" style={{ width: totalW }}>
        {items.map((item) =>
          item.ready ? (
            <img
              key={item.index}
              src={stripFrameUrl(props.kind, props.id, item.index)}
              alt=""
            />
          ) : (
            <div key={item.index} className="slot" />
          ),
        )}
        {volume ? (
          <svg
            className="volume"
            data-testid="volume"
            viewBox={`0 0 ${totalW} 100`}
            preserveAspectRatio="none"
            style={{ width: totalW }}
            aria-hidden="true"
          >
            <path d={volume} />
          </svg>
        ) : null}
        {(props.marks ?? []).map((t) => (
          <div key={t} className="cut-mark" style={{ left: xAtTime(t, items) }}>
            <div className="cut-mark-line" />
            {props.onDeleteCut ? (
              <button
                type="button"
                className="cut-mark-delete"
                data-testid="cut-delete"
                title="Delete cut"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onDeleteCut?.(t);
                }}
              >
                -
              </button>
            ) : null}
          </div>
        ))}
        <div className="playhead" style={{ left: playhead }}>
          <div className="playhead-line" />
          {canCut ? (
            <div className="playhead-foot">
              <span className="playhead-gap" data-testid="cut-gap">
                {formatSeconds(gapSec)}
              </span>
              <button
                type="button"
                className="playhead-cut"
                data-testid="cut"
                title="Cut at playhead"
                aria-label="Cut"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onCut?.();
                }}
              >
                <span className="playhead-cut-icon" aria-hidden="true">
                  ✂️
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
