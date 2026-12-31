# Architecture

Almighty is a small operating system for Even Realities G2 glasses. The OS ships no apps. Everything the wearer sees is built by an AI agent in a separate git repository, Userland, and the OS keeps that loop safe: it validates every change, rolls back bad ones and always leaves a way to talk to the agent, undo and exit.

## Processes

| Part | Where it runs | Package |
|---|---|---|
| Edge | The Even Hub WebView on the phone (`.ehpk`) | `apps/edge` |
| Host | A computer that stays on (macOS or Linux, Node 24) | `apps/host` |
| Relay (optional) | Any server reachable by both | `apps/relay` |
| Userland | `~/.almighty/userland`, its own git repository, run by the Host in a worker thread | not in this repo |

The Edge and the Host talk over one WebSocket: directly (LAN, VPN) or through the relay, which only forwards end-to-end encrypted frames. `@almighty/wire` defines the messages. Text frames carry JSON control messages; binary frames carry mic audio (0x01), TTS audio (0x02), raw images (0x03) and camera or album assets (0x04).

## Layers

- **L0 rescue microkernel.** Edge: the `[∀]` pill and system drawer, the voice chat overlay (C1..C5), the system menu items, Safe Mode rescue, LeakReaper. Host: validation, probation, rollback, Safe Mode, undo.
- **L1 passthrough.** Every SDK method and event field reaches Userland unchanged (`@almighty/sdk-spec`), the BLE queue, binary streams, plugin slots, the zero-idle scheduler.
- **L2 stdlib.** Optional building blocks (`@almighty/stdlib`).
- **L3 Userland.** `main.ts` and anything it imports, `edge.ts`, `plugins/`, `manifest.json`, `USER.md`.

## Connection lifecycle

1. The Edge boots, creates the startup page (the blank page plus the system menu, see below) with `createStartUpPageContainer`, and subscribes to every SDK listener. The glasses mic only works after the startup page exists.
2. It reads its link settings from `bridge.getLocalStorage('almighty.link')` (`{ mode: 'direct', url, token }` or `{ mode: 'relay', pairing, token }`) and connects. With no settings it stays blank and the drawer asks for them.
3. It sends `hello { v, token, edgeVersion, launchSource?, deviceStatus?, bundleHash?, pageHash }`. `pageHash` is `fnv1a` of the canonical JSON (sorted keys) of the page the glasses show now, as tracked by the Edge's display shadow. The Host answers `welcome` or `denied` and closes.
4. On `welcome` the Host compares `pageHash` with the hash of the page its planner last committed. Equal: it keeps its planner state. Different: it adopts the Edge's page as unknown and sends a full `rebuildPageContainer` of the current screen (images included) before anything else.
5. The Host sends protocol-level `ws.ping()` every `keepaliveSec` (default 90, 0 disables). The WebView answers pongs natively, so no JavaScript runs. The Edge never pings.
6. Through the relay, the Edge first sends a cleartext `relay.hello { role: 'edge', pub, nonce }`. The Host answers each Edge hello with its own `relay.hello` that echoes the nonce and derives a fresh session. The Edge derives its session only from the reply that carries its latest nonce and checks the Host key against the one pinned in the pairing code. The Host never sends a hello on its own. When a Host joins a room where an Edge waits, the relay sends that Edge `relay.peer { role: 'host' }`, and the Edge sends a new hello. This covers an Edge that connected first and a Host that restarted.
7. When the socket closes the Edge reconnects with backoff 1 s, 2 s, 4 s ... capped at 600 s. A `FOREGROUND_ENTER` event, `visibilitychange` to visible, `online`, or any touch probes at once and resets the backoff. While connected, and while paused in the case, the Edge holds zero timers.

## Rendering

- Userland calls `os.display.show(screen)`. The Host main thread owns the `RenderPlanner` and the current `Screen`, so the display survives a worker swap and the MCP tools read it directly.
- The Host composes the menu (see System menu), plans the fewest SDK calls and sends them as one `rpc.call { id, calls, expectReply: true }`. The Edge runs the batch in order on its BLE queue (one bridge call at a time) and answers `rpc.result`. If a call fails the Host resets its planner and rebuilds the full screen next time.
- The Edge keeps a display shadow: the page the glasses show after each executed call (create and rebuild replace it; `textContainerUpgrade` patches content, honouring `contentOffset`/`contentLength`; images are recorded by container). It uses the shadow for `pageHash`, to restore Userland's page after an overlay, and for the offline cache.
- While an L0 overlay is on the glasses, the Edge applies Userland's render batches to the shadow only and answers them successfully. When the overlay closes it rebuilds the shadow page and re-sends its images.

## Input

The Edge receives every raw `EvenHubEvent`, normalizes it (`normalizeEvenHubEvent`, then `classifyEvent`) and routes it:

1. **Lifecycle.** `foreground_exit` (5) and `foreground_enter` (4) come from the OS menu and exit dialog. They never stop the mic, TTS or the screen; `foreground_enter` also probes the link. `system_exit` (7), `abnormal_exit` (6), an explicit exit, or `isInCase === true` run LeakReaper (mic off, IMU off, location updates off, TTS stopped and its AudioContext suspended) and pause drawing; drawing resumes on the next `foreground_enter`, touch, or `connected` status with `isInCase === false`. All lifecycle events are still forwarded to the Host.
2. **System menu clicks** (reserved item IDs below) run their L0 action on the Edge and are not forwarded as Userland input.
3. **Overlay active.** The overlay consumes the gesture (rules below) and it is not forwarded.
4. **TTS speaking and double-tap.** The Edge stops playback and sends `edge.custom { topic: 'tts.stopped' }` so the Host aborts synthesis. If the shadow page is the blank page the double-tap is consumed; otherwise it is also forwarded, so Userland goes back as usual.
5. **Offline** (no welcome yet or socket closed). The Edge plays S_OFFLINE_CACHE itself: from blank, double-tap shows the cached offline screen (the last `offline.sync` screen, or a short "Host unreachable" card); double-tap again hides it.
6. **Otherwise** the raw normalized event is forwarded as `sdk.event` (audio PCM goes in a 0x01 frame) and the Host turns it into `InputEvent`s for `os.input`; Userland's `createStackRouter` handles S0, S1 and S2..Sn.

Input guard: after a `createStartUpPageContainer` or `rebuildPageContainer` the Edge drops `tap` and swipes for 400 ms (configurable, 0 after `textContainerUpgrade`). Double-tap, lifecycle events, menu clicks and long presses are never dropped.

## System menu

`userland/manifest.json` `systemMenu` is `"auto"` by default. The Host appends the system items to the free tail slots of every page's `menuObject` (the SDK allows 10 items): **Talk to AI**, **Undo**, **Exit App**, in that order, as far as slots are free. The blank page gets them too, so Tap + Long-Press always works. `"manual"` leaves all 10 slots to Userland. Safe Mode always adds them. Reserved item IDs: `0x7A000001` Talk to AI, `0x7A000002` Undo, `0x7A000003` Exit App. The Edge uses the same composition for pages it renders itself (overlays, offline, boot) and reads `systemMenu` and `safeMode` from `welcome` and `system.status`.

Menu actions on the Edge:

- **Talk to AI**: open C1 (needs the Host; offline shows C5 "Host unreachable").
- **Undo**: send `history.restore { ref: 'previous' }`.
- **Exit App**: LeakReaper, tell the Host (`system.exit { mode: 1 }`), then `bridge.shutDownPageContainer(1)`, which shows the Even OS exit dialog. Userland can also call `os.system.exit(mode)` and the drawer has an "Exit glasses display" button.

## Voice chat overlay (C1..C5)

`returnBase` is whatever the glasses showed when the chat opened.

| State | Glasses | Tap | Double-tap | Swipe |
|---|---|---|---|---|
| C1 Listening | "Listening..." | wait 400 ms more (so the last syllable is kept), mic off, `chat.stop`, go to C2 | mic off at once, `chat.cancel`, back to `returnBase` | - |
| C2 Transcribing | "Transcribing..." | - | `chat.cancel`, back | - |
| C3 Confirm | transcript plus a 2-row list: `▶ Send` (selected), `↻ Re-record` | row 0: `chat.confirm send`, C4. Row 1: `chat.confirm rerecord`, C1 | `chat.cancel`, back, mic stays off | - |
| C4 Thinking | "Thinking..." with streamed text | `chat.background`, back; the Host toasts the result later | `chat.cancel`, back | - |
| C5 Done / Error | the reply, paginated | close, back | close, back | page up / down |

Opening C1 turns the glasses mic on with `audioControl(true, 'glasses')` (or the phone mic) and sends `chat.start { source }`; audio flows as 0x01 frames. The Host drives the overlay with `chat.state` (`transcribing`, `confirm` with `transcript`, `thinking` with partial `text`, `done`/`error` with `text`). A host disconnect during C1..C4 moves to C5 with an error. `os.system.startVoiceChat()` (Userland, for example the starter card's tap) makes the Host send `chat.state { phase: 'listening' }`; an Edge with no overlay open then opens C1 and turns the mic on without sending `chat.start` again. A `toast { text, ms }` shows a one-container overlay for `ms` and then restores the shadow page.

## Phone screen

`#userland-root` fills the WebView and belongs to Userland (`edge.ts`). The OS draws only a small draggable `[∀]` pill with a connection dot. Tapping it opens the system drawer: (1) chat with the agent (text, glasses or phone mic, streamed reply), (2) git history with one-tap restore, (3) Host URL, token and relay pairing, (4) diagnostics toggle (off by default) with JSON copy, and "Exit glasses display".

`edge.ts` arrives as `edge.bundle { hash, code }`: plain JavaScript (types stripped by the Host) loaded from a Blob URL. Its default export gets `{ root, send(topic, data), on(topic, cb), sdk, ready() }`. If it does not call `ready()` within 10 s, or throws, the Edge unmounts it, adds the hash to a bad-hash list in bridge storage, reports `edge.health { ok: false }` and keeps running with the built-in shell. A listed bad hash is never mounted again.

## Audio

- **Mic (Edge to Host)**: one owner at a time (the chat overlay or `os.mic`). PCM16 by default, IMA ADPCM 4-bit optional. An optional Edge VAD sends only speech with 1 s of preroll.
- **TTS (Host to Edge)**: the Host's `plugins/tts.ts` yields chunks. `pcm_s16le`, `mp3`, `wav`, `opus`, `aac` go to the Edge as 0x02 frames between `tts.control start` and `end`; `web-speech` chunks are sent as `edge.custom { topic: 'tts.speak' }` and spoken with `speechSynthesis`. The Edge `AudioSink` plays chunks back to back, stops at once on `tts.control stop` (Host side `AbortSignal` too), and calls `AudioContext.suspend()` 1.5 s after the last sound ends. Once suspended it holds no timer.
- **STT**: the Host's `plugins/stt.ts` gets `{ pcm16kMono, wav() }`.

## Offline

The Host sends `offline.sync { hash, screen?, alarms }` only when the hash changes. The Edge writes it with `bridge.setLocalStorage` only when the hash differs from the stored one (no periodic writes). Alarms use a single `setTimeout` for the earliest future alarm and fire only while offline (the Host handles them online); with no alarms there is no timer.

## Host runtime

- `~/.almighty` (or `$ALMIGHTY_HOME`) is `0700`; `config.json`, `secrets.json`, `token`, `hooks-token`, `pairing` are `0600`.
- Userland runs in a `worker_threads` worker with a memory limit. The worker reaches every service through one message port. The Host arms a watchdog only while an input handler, render or scheduled job runs inside the worker; idle means zero Host timers apart from the WebSocket keepalive and scheduled jobs (one timer for the earliest job).
- `/edge` is the WebSocket, `/mcp` the MCP server (JSON-RPC 2.0, Streamable HTTP, bearer token minted at boot), `/hooks/:topic` webhooks for Userland (bearer `hooks-token`).

## Four layers of rollback

1. **Throwaway validation.** Before a change goes live a fresh worker with no network loads `main.ts`, runs `main(os)` against a recording display, sends a double-tap, and checks every rendered page against the hardware limits. Failure goes back to the agent for up to two repair turns, then `git reset --hard && git clean -fd`.
2. **Probation.** A swapped-in version must run 15 s without a crash, unhandled error or hang before its commit becomes `last-good`. Otherwise the Host restores `last-good` (as a new commit) or, without one, enters Safe Mode: a blank idle with a rescue card on double-tap and the rescue menu. An open chat is never dropped. A live version gets 30 s to load `main.ts` (validation allows 10 s), because loading can be slow right after the computer boots. If `last-good` itself fails, the Host starts it once more, on probation, before it enters Safe Mode. Safe Mode is not stored: opening the app again from the glasses or the phone, or restarting the Host, loads Userland again. Each reopen is one attempt, and Safe Mode stays on until that attempt runs.
3. **Edge module probation.** `edge.ts` must come up within 10 s or its hash is blacklisted.
4. **Undo.** Every change is a commit in Userland. `previous` or any SHA can be restored as a new forward commit from the glasses menu, the drawer, the CLI or MCP.

## Self-rewrite loop

The ACP client (`apps/host/src/acp-client.ts`) starts the configured agent (`claude-code-acp`, `codex-acp`, `gemini --experimental-acp`, `opencode acp`, `dsh --profile acp`, or a custom command) with `cwd` set to Userland, passes the `/mcp` server to `session/new`, and resumes the stored session with `session/load`. `os.ai.ask()` uses a separate session with no MCP tools that refuses every permission request and discards any file change. After each chat turn the chat loop validates, commits and hot-swaps (see rollback).
