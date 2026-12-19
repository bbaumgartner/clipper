import { useEffect, useRef, useState } from "react";
import {
  PLAYBACK_FINE_RATE,
  SEEK_FINE_SEC,
  SEEK_STEP_SEC,
  isHtml5Safe,
  type Clip,
  type AudioLevels,
  type Filmstrip,
  type Source,
} from "@clipper/shared";
import { api, mediaUrl } from "../api";
import { applyDraftCut, emptyDraft, removeDraftCut, removeNearestLeftCut, type Draft } from "../draft";
import { FilmstripView } from "./Filmstrip";

export type OverlayState =
  | { mode: "source"; sourceId: string }
  | { mode: "clip"; clipId: string }
  | { mode: "video"; startIndex: number };

type PlayItem = {
  stripKind: "source" | "clip";
  stripId: string;
  playKind: "source" | "clip";
  playId: string;
  src: string;
  start: number;
  end: number | null;
  duration: number;
  fileName: string;
  videoCodec: string;
  audioCodec: string;
};

function formatTime(t: number): string {
  const s = Math.max(0, t);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(1).padStart(4, "0")}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function encodingNote(progress?: number): string {
  const base = "Encoding a playable preview…";
  return typeof progress === "number" ? `${base} ${Math.floor(progress * 100)}%` : base;
}

export function OverlayPlayer(props: {
  overlay: OverlayState;
  sources: Source[];
  clips: Clip[];
  sequenceIds: string[];
  onClose: (commit: boolean, draft: Draft) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [index, setIndex] = useState(
    props.overlay.mode === "video" ? props.overlay.startIndex : 0,
  );
  const [strip, setStrip] = useState<Filmstrip | null>(null);
  const [levels, setLevels] = useState<AudioLevels | null>(null);
  const [playSrc, setPlaySrc] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [magnify, setMagnify] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const shiftHeldRef = useRef(false);
  const playSrcRef = useRef<string | null>(null);
  playSrcRef.current = playSrc;
  // Position and play state to restore after switching to the preview proxy.
  const resumeRef = useRef<{ time: number; paused: boolean } | null>(null);
  // Latest arrow-key seek target not yet reached; seeks are coalesced while one is in flight.
  const pendingSeekRef = useRef<number | null>(null);
  const lastAssignedRef = useRef<number | null>(null);

  function applyPlaybackRate() {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = shiftHeldRef.current ? PLAYBACK_FINE_RATE : 1;
  }

  const item = resolveItem(props, index);
  const isCut = props.overlay.mode === "source";

  useEffect(() => {
    if (!item) return;
    let stop = false;
    setPlaySrc(null);
    setNote("");
    resumeRef.current = null;
    const run = async () => {
      let first = true;
      while (!stop) {
        let status;
        try {
          status = await api.playback(item.playKind, item.playId);
        } catch {
          if (!stop && first) setPlaySrc(item.src);
          return;
        }
        if (stop) return;
        if (status.error) {
          setNote(status.error);
          return;
        }
        if (status.ready) {
          setNote("");
          const url = mediaUrl(item.playKind, item.playId, status.proxy);
          if (first) {
            setPlaySrc(url);
          } else if (status.proxy && playSrcRef.current !== url) {
            const v = videoRef.current;
            if (v) resumeRef.current = { time: v.currentTime, paused: v.paused };
            setPlaySrc(url);
          }
          first = false;
          if (!status.encoding) return;
          await sleep(2000);
        } else {
          setNote(encodingNote(status.progress));
          await sleep(800);
        }
      }
    };
    void run();
    return () => {
      stop = true;
    };
  }, [item?.src, item?.playKind, item?.playId, item?.fileName, item?.videoCodec, item?.audioCodec]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !item || !playSrc) return;
    let cancelled = false;
    let fallback = false;
    pendingSeekRef.current = null;
    lastAssignedRef.current = null;

    const tryPlay = () => {
      if (cancelled) return;
      applyPlaybackRate();
      void v.play().catch((err) => {
        console.warn("clipper: play failed", err);
      });
    };

    const onReady = () => {
      if (cancelled) return;
      applyPlaybackRate();
      const resume = resumeRef.current;
      resumeRef.current = null;
      const target = resume ? resume.time : item.start;
      const proceed = () => {
        if (resume?.paused) v.pause();
        else tryPlay();
      };
      if (target > 0.01) {
        v.addEventListener("seeked", proceed, { once: true });
        v.currentTime = target;
      } else {
        proceed();
      }
    };

    const startProxy = () => {
      if (cancelled || fallback) return;
      if (playSrc.includes("proxy=1") || isHtml5Safe(item.fileName, item.videoCodec, item.audioCodec)) {
        setNote("This video could not be played.");
        return;
      }
      fallback = true;
      setNote(encodingNote());
      void (async () => {
        while (!cancelled) {
          const status = await api.playback(item.playKind, item.playId);
          if (cancelled) return;
          if (status.error) {
            setNote(status.error);
            return;
          }
          if (status.ready) {
            setNote("");
            setPlaySrc(mediaUrl(item.playKind, item.playId, true));
            return;
          }
          setNote(encodingNote(status.progress));
          await sleep(800);
        }
      })();
    };

    v.src = playSrc;
    applyPlaybackRate();
    v.load();
    v.addEventListener("loadeddata", onReady);
    v.addEventListener("error", startProxy);
    if (v.readyState >= 2) onReady();
    const timer = window.setTimeout(() => {
      if (!cancelled && v.readyState < 2) startProxy();
    }, 4000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      v.removeEventListener("loadeddata", onReady);
      v.removeEventListener("error", startProxy);
      v.removeAttribute("src");
      v.load();
    };
  }, [playSrc, item?.start, item?.playKind, item?.playId, item?.fileName, item?.videoCodec, item?.audioCodec]);

  useEffect(() => {
    if (!item) return;
    let stop = false;
    let timer = 0;
    const load = async () => {
      const next =
        item.stripKind === "source"
          ? await api.filmstripSource(item.stripId)
          : await api.filmstripClip(item.stripId);
      if (stop) return;
      setStrip(next);
      const complete = next.count > 0 && next.readyCount >= next.count;
      const settled = !next.building && next.readyCount + next.failedCount >= next.count;
      if (complete || settled) {
        window.clearInterval(timer);
      }
    };
    void load();
    timer = window.setInterval(() => void load(), 800);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [item?.stripKind, item?.stripId]);

  useEffect(() => {
    if (!item) return;
    let stop = false;
    let timer = 0;
    const load = async () => {
      try {
        const next = await api.audioLevels(item.stripKind, item.stripId);
        if (stop) return;
        setLevels(next);
        if (next.status !== "pending") window.clearInterval(timer);
      } catch {
        // try again on the next tick
      }
    };
    void load();
    timer = window.setInterval(() => void load(), 800);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [item?.stripKind, item?.stripId]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const fired = { current: false };
    const onTime = () => {
      setTime(v.currentTime);
      if (item?.end != null && v.currentTime >= item.end - 0.02 && !fired.current) {
        fired.current = true;
        v.pause();
        if (props.overlay.mode === "video") {
          setIndex((cur) => {
            const ids = props.sequenceIds;
            for (let i = cur + 1; i < ids.length; i++) {
              const clip = props.clips.find((c) => c.id === ids[i]);
              if (clip && clip.status !== "failed") return i;
            }
            return cur;
          });
        }
      }
    };
    const onEnded = () => {
      if (props.overlay.mode !== "video") return;
      setIndex((cur) => {
        const ids = props.sequenceIds;
        for (let i = cur + 1; i < ids.length; i++) {
          const clip = props.clips.find((c) => c.id === ids[i]);
          if (clip && clip.status !== "failed") return i;
        }
        return cur;
      });
    };
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("ended", onEnded);
    return () => {
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("ended", onEnded);
    };
  }, [item?.end, playSrc, props.overlay.mode, props.sequenceIds, props.clips]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onSeeked = () => {
      const pending = pendingSeekRef.current;
      if (pending === null) return;
      if (pending !== lastAssignedRef.current) {
        lastAssignedRef.current = pending;
        v.currentTime = pending;
      } else {
        pendingSeekRef.current = null;
      }
    };
    v.addEventListener("seeked", onSeeked);
    return () => v.removeEventListener("seeked", onSeeked);
  }, []);

  const itemRef = useRef(item);
  itemRef.current = item;
  const isCutRef = useRef(isCut);
  isCutRef.current = isCut;
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  function setShiftHeld(on: boolean) {
    const changed = shiftHeldRef.current !== on;
    shiftHeldRef.current = on;
    if (changed) setMagnify(on);
    applyPlaybackRate();
  }

  function seek(delta: number) {
    const v = videoRef.current;
    const it = itemRef.current;
    if (!v || !it) return;
    const min = it.start;
    const max = it.end ?? it.duration;
    const base = pendingSeekRef.current ?? v.currentTime;
    const target = Math.min(max, Math.max(min, base + delta));
    setTime(target);
    pendingSeekRef.current = target;
    if (!v.seeking) {
      lastAssignedRef.current = target;
      v.currentTime = target;
    }
  }

  function togglePlay() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }

  function cut() {
    if (!isCutRef.current) return;
    const duration = itemRef.current?.duration ?? 0;
    setDraft((d) => applyDraftCut(d, videoRef.current?.currentTime ?? 0, duration));
  }

  function deleteCut(t: number) {
    if (!isCutRef.current) return;
    const duration = itemRef.current?.duration ?? 0;
    setDraft((d) => removeDraftCut(d, t, duration));
  }

  function deleteNearestLeftCut() {
    if (!isCutRef.current) return;
    const duration = itemRef.current?.duration ?? 0;
    setDraft((d) => removeNearestLeftCut(d, videoRef.current?.currentTime ?? 0, duration));
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Shift") {
        setShiftHeld(true);
        return;
      }
      const take = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (e.key === "Escape") {
        take();
        onCloseRef.current(false, draftRef.current);
        return;
      }
      if (e.key === " ") {
        take();
        togglePlay();
        return;
      }
      if (e.key === "Enter" && e.metaKey && isCutRef.current) {
        take();
        onCloseRef.current(true, draftRef.current);
        return;
      }
      if (e.key === "Enter" && isCutRef.current) {
        take();
        cut();
        return;
      }
      if (e.key === "-" && isCutRef.current) {
        take();
        deleteNearestLeftCut();
        return;
      }
      if (e.key === "ArrowLeft") {
        take();
        seek(e.shiftKey ? -SEEK_FINE_SEC : -SEEK_STEP_SEC);
      }
      if (e.key === "ArrowRight") {
        take();
        seek(e.shiftKey ? SEEK_FINE_SEC : SEEK_STEP_SEC);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Shift") setShiftHeld(false);
    };
    const onBlur = () => setShiftHeld(false);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  if (!item) return null;

  return (
    <div className="overlay" data-testid="overlay">
      <div className="overlay-bar">
        <button
          className="close"
          data-testid="overlay-close"
          onClick={() => props.onClose(isCut, draft)}
          title="Close"
        >
          ×
        </button>
        <span>{formatTime(time)}</span>
        <span className="spacer" />
        {isCut ? (
          <button
            className="primary"
            data-testid="apply"
            onClick={() => props.onClose(true, draft)}
          >
            Apply
          </button>
        ) : null}
      </div>
      <video ref={videoRef} autoPlay playsInline preload="auto" />
      {note ? <div className="overlay-note">{note}</div> : null}
      <FilmstripView
        kind={item.stripKind}
        id={item.stripId}
        strip={strip}
        levels={levels}
        currentTime={item.end != null ? time - item.start : time}
        duration={item.end != null ? item.end - item.start : item.duration}
        magnify={magnify}
        marks={isCut ? draft.marks : undefined}
        onCut={isCut ? cut : undefined}
        onDeleteCut={isCut ? deleteCut : undefined}
      />
    </div>
  );
}

function resolveItem(
  props: {
    overlay: OverlayState;
    sources: Source[];
    clips: Clip[];
    sequenceIds: string[];
  },
  index: number,
): PlayItem | null {
  if (props.overlay.mode === "source") {
    const sourceId = props.overlay.sourceId;
    const source = props.sources.find((s) => s.id === sourceId);
    if (!source) return null;
    return {
      stripKind: "source",
      stripId: source.id,
      playKind: "source",
      playId: source.id,
      src: mediaUrl("source", source.id),
      start: 0,
      end: null,
      duration: source.duration,
      fileName: source.name,
      videoCodec: source.videoCodec,
      audioCodec: source.audioCodec,
    };
  }
  const clipId =
    props.overlay.mode === "clip"
      ? props.overlay.clipId
      : props.sequenceIds[index];
  const clip = props.clips.find((c) => c.id === clipId);
  if (!clip || clip.status === "failed") return null;
  if (clip.status === "ready") {
    return {
      stripKind: "clip",
      stripId: clip.id,
      playKind: "clip",
      playId: clip.id,
      src: mediaUrl("clip", clip.id),
      start: 0,
      end: null,
      duration: clip.duration,
      fileName: `${clip.id}.mp4`,
      videoCodec: clip.videoCodec,
      audioCodec: clip.audioCodec,
    };
  }
  if (!clip.sourceId) return null;
  const source = props.sources.find((s) => s.id === clip.sourceId);
  return {
    stripKind: "clip",
    stripId: clip.id,
    playKind: "source",
    playId: clip.sourceId,
    src: mediaUrl("source", clip.sourceId),
    start: clip.startSec,
    end: clip.endSec,
    duration: clip.endSec,
    fileName: source?.name ?? "source.mp4",
    videoCodec: source?.videoCodec ?? clip.videoCodec,
    audioCodec: source?.audioCodec ?? clip.audioCodec,
  };
}
