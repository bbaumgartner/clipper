# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Clipper is a keyboard-first Electron app for cutting source videos into clips and arranging those clips into a new video. All media work is done by bundled ffmpeg/ffprobe. The project is fully AI-generated and has no unit tests (see README).

## Commands

Requires Node 22 or newer. npm workspaces: `packages/shared`, `packages/server`, `packages/client`, `packages/electron`.

```bash
npm install
npm run dev     # frees ports 5173/47281, then runs server (tsx watch), Vite, and Electron together
npm run build   # type-checks shared + server, vite-builds client, esbuild-bundles electron
npm run dist    # build, then electron-builder zips into packages/electron/release/
```

- **No tests and no linter.** Type-checking is the only automated check. Check one package with `npx tsc -p packages/<shared|server|client|electron>/tsconfig.json --noEmit`.
- **"build" for shared and server is only a type-check.** Their tsconfigs set `noEmit`, and both packages export `./src/index.ts` directly. Consumers import the TypeScript source, and the Electron build bundles the server from source.
- **Running server logic without the UI:** write a `tsx` script that constructs `new ClipperApp(dataDir)` from `packages/server/src/app.ts` and calls its methods. Point `dataDir` at a throwaway directory.
- **ffmpeg binaries for experiments:**
  - `node_modules/ffmpeg-static/ffmpeg`
  - `node_modules/ffprobe-static/bin/<platform>/<arch>/ffprobe`
- **Server environment variables:**
  - `CLIPPER_DATA_DIR`: defaults to `.clipper-dev-data/` at the repo root in dev.
  - `CLIPPER_PORT`: defaults to 47281.
  - `CLIPPER_FFMPEG` / `CLIPPER_FFPROBE`: override the binaries.
  - `node:sqlite` needs `NODE_OPTIONS=--experimental-sqlite` on older Node; the npm scripts already set it.

## Runtime topology

- **Dev:** three processes.
  - The server listens on fixed port 47281 (`packages/server/src/cli.ts`).
  - Vite listens on 5173 and proxies `/api` to the server.
  - Electron loads `http://127.0.0.1:5173`.
- **Packaged:** Electron's main process (`packages/electron/src/main.ts`) runs everything.
  - It imports `@clipper/server` and starts it on `127.0.0.1` with port 0 (a random port).
  - The data directory is `userData`.
  - The renderer is loaded from `file://`.
  - `preload.cjs` gets the port through a synchronous IPC call and exposes `window.clipper.apiBase`.
- **Client API base:** `apiBase()` in `packages/client/src/api.ts` returns `""` (same origin, through the Vite proxy) except under `file:`.
- **Native dialogs:** the file picker and save dialog go through IPC (`window.clipper.selectFiles` / `selectSavePath`). The server only ever receives absolute paths.
- **No auth:** the HTTP API has no auth, and CORS reflects any origin. See the known security problem below.

## Known security problem (unfixed, must be addressed)

Any website open in the user's browser can drive the local server.

- **Cause:**
  - `@fastify/cors` is registered with `origin: true` (`packages/server/src/index.ts`), so it allows any origin.
  - There is no auth token.
  - The `Host` header is not checked, so DNS rebinding works even without CORS.
  - The port is easy to find: 47281 in dev, and a localhost port scan in the packaged app.
- **What a malicious page can do:**
  - Call `POST /api/export` with any `outputPath`. ffmpeg runs with `-y`, so this overwrites any file the user can write.
  - Call `POST /api/clips/clear` to delete every clip from disk.
  - Use `POST /api/sources` to check whether a file exists: the error says "file not found" or "unsupported video type".
  - Read the source videos through `/media`.
- **Verified** on 2026-12-19: a preflight from `Origin: https://evil.example` was allowed, and the cross-origin POST succeeded.
- **Fix direction:**
  - Allow only the app's own origin: the Vite dev origin, and `file://` / `null` when packaged.
  - Reject requests whose `Host` is not `127.0.0.1:<port>`.
  - Require a random per-launch token that the main process passes to the renderer through the preload and the client sends as a header. The client's `EventSource` and `<video>`/`<img>` URLs can't send headers, so they need the token in a query parameter or a cookie.
  - Consider restricting `outputPath` to paths returned by the save dialog.

## Server architecture (`packages/server/src`)

- **`index.ts`:** Fastify routes, zod body validation and the SSE endpoint `/api/events`. Routes are thin wrappers around `ClipperApp` (`app.ts`), which holds nearly all the logic.
- **State:** SQLite (`db.ts`) with tables `sources`, `clips` and `sequence(position, clip_id)`. The sequence may contain the same clip more than once. Rows are snake_case and are converted to camelCase DTOs (`sourceToDto` / `clipToDto`) whose types live in `@clipper/shared`.
- **Media layout under the data dir:**

  | Path | Contents |
  |---|---|
  | `clips/<id>.mp4` | Cut clips |
  | `thumbs/{source,clip}-<id>-<n>.jpg` | The 20 thumbnails per row in the panel lists (`LIST_THUMB_MAX`) |
  | `filmstrips/{source,clip}-<id>/frame_NNNNN.jpg` | Filmstrip frames, plus `strip.json` metadata |
  | `previews/{source,clip}-<id>.mp4` | Proxy encodes for media Chromium can't play |
  | `audio/{source,clip}-<id>.json` | Loudness per 50 ms (`AUDIO_LEVELS_PER_SEC`), drawn over the filmstrip |

- **Crash safety:**
  - Outputs are written to `*.part.*` files and then renamed.
  - On startup, `recoverWorkspace()` deletes temp files and resumes `pending` cuts. It re-cuts `ready` clips whose file disappeared and restarts thumbnail and preview jobs.
  - It also deletes any media file whose UUID is not in the DB, using the regexes at the top of `app.ts`. New media file names must match those regexes, or orphan cleanup won't recognise them.
- **Job queue:** every ffmpeg/ffprobe call goes through `JobQueue` (`queue.ts`, 2 concurrent slots).
  - In-memory maps and sets dedupe work per entity: `cutJobs`, `filmstripJobs`, `listThumbJobs`, `previewJobs`.
  - Callers usually discard (`void`) the promise from `enqueue`. A background job must therefore catch and report its own errors.
- **Events:** state changes are pushed as `SseEvent`s (`source`, `clip`, `sequence`, `job`, `filmstrip`, `export`) through `EventBus`.
- **Cutting** (`applySegments` → `runCut`):
  - Segments become `pending` clip rows.
  - If both cut points are within one frame of a keyframe, the clip is stream-copied (`cutCopy`). Otherwise it is re-encoded to libx264/aac (`cutEncode`) with a keyframe every `SCRUB_KEYFRAME_INTERVAL_SEC`, so seeking in it is smooth.
  - The result is then probed, thumbnails are extracted, and the clip becomes `ready`.
  - So clips from the same source can end up with different codecs.
- **Export** (`exportSequence`):
  - Waits only for in-flight cuts of the clips in the sequence.
  - Then writes an ffmpeg concat-demuxer list. It stream-copies if every clip matches on codec, size, fps and audio, and otherwise re-encodes (`concatEncode`).
- **Playback:**
  - `isHtml5Safe` (shared) decides whether the original file can be played directly. If not, a preview proxy is encoded (h264_videotoolbox on macOS, falling back to libx264).
  - Media with sparse keyframes also gets a proxy, because Chromium decodes from the previous keyframe on every seek. `ensurePreview` measures the largest keyframe gap over the first `KEYFRAME_GAP_PROBE_SEC` (`keyframeGap`, stored in the `keyframe_gap` column, NULL = not measured, reset when a clip is re-cut). A proxy is made when the gap exceeds `SCRUB_MAX_KEYFRAME_GAP_SEC`.
  - Proxies use a keyframe every `SCRUB_KEYFRAME_INTERVAL_SEC`. The `job` events for preview encoding are only emitted when an encode actually runs.
  - `/playback` returns `ready` (playable now), `proxy` (use `?proxy=1`) and `encoding` (a better version is still coming). The overlay plays the original at once, keeps polling while `encoding`, and switches to the proxy when ready, keeping position and play state. Unsafe media waits for the proxy.
  - Arrow-key seeks in the overlay are coalesced: only the latest target is applied once the in-flight seek finishes.
  - `media.ts` serves files with HTTP Range support.
- **Filmstrips:**
  - Each frame is a separate ffmpeg call.
  - There are 5 × round(duration / 10 s) frames, one every 2 s. The coarse 10 s frames are extracted first (`filmstripExtractOrder`).
  - A clip that is still pending gets its strip from its range of the source.
  - Frames that fail are remembered in memory (`filmstripFailures`) and are not retried until the input or the frame count changes, or the server restarts.
- **Audio levels:**
  - `/api/{sources,clips}/:id/audio-levels` queues one ffmpeg job that decodes the first audio stream to 8 kHz mono PCM and stores the RMS loudness of each window, mapped from `AUDIO_LEVEL_FLOOR_DB` to 0 dBFS as 0..1.
  - It reads the same input as the filmstrip, so a pending clip gets the levels of its source range. Media without an audio codec reports `none`. Failures are remembered per input in `audioFailures` until restart.
  - `Filmstrip.tsx` draws them as an SVG area along the bottom of the frames, using the inverse of the playhead's time→x mapping so it stays aligned in magnify mode.

## Client architecture (`packages/client/src`)

- **`App.tsx`:** owns all state: sources, clips, sequence, selection per panel, the overlay, and the job and status map. It also handles the panel keyboard shortcuts on `window`. It keeps lists up to date from SSE events (upsert) and reloads everything whenever the SSE connection opens.
- **`OverlayPlayer.tsx`:** the full-screen player in three modes: `source` (cutting), `clip` and `video` (plays the sequence and advances through it).
  - It registers its own capture-phase key handler. The App handler ignores keys while the overlay is open.
  - A clip that is still pending plays as a time range of its source.
- **Cut drafts (`draft.ts`):** sorted marks turn into segments that cover the whole source, from 0 to the duration. Cmd+Enter or Apply sends them to `/api/sources/:id/apply`; Esc discards them.
- **`Filmstrip.tsx`:** lays out the coarse frames. Holding Shift also shows the fine frames within `FILMSTRIP_MAG_RADIUS_SEC` of the playhead.
- **Shared values:** tunables and pure helpers used by both server and client live in `packages/shared/src/index.ts`. Examples: `CUT_EPSILON_SEC`, seek steps, filmstrip counts and timing, list thumbnail sizing. Change them there.

## Release and conventions

- **Trunk-based development:** don't create branches or pull requests in this repo. Commit directly on `main` and push to `origin/main` when asked to commit or push.
- **Release:** every push to `main` runs `.github/workflows/build.yml`. It builds unsigned zips for macOS arm64, Linux and Windows as version `0.1.<run_number>`, then replaces the assets of the `latest` GitHub release. On macOS the app is ad-hoc signed in `packages/electron/after-pack.cjs`.
- **Commit messages:** one sentence in the imperative, ending with a period, e.g. "Order clips by their position in the source video."
- **Shortcuts:** the keyboard shortcut table in README.md is the reference for user-facing key behaviour. Keep it in sync when you change shortcuts.
