import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARDWARE_LIMITS, renderSdkReference } from '@almighty/sdk-spec';

const here = dirname(fileURLToPath(import.meta.url));

const GESTURES = `## The G2 gesture contract

Every screen follows the same rules. Keep them when you build or change anything.

| State | Tap | Double-tap | Swipe up / down |
|---|---|---|---|
| S0 blank idle (\`' '\`, nothing lit) | nothing (opt in with \`onBlankTap\`) | wake S1 (your root screen) | nothing (opt in with \`onBlankSwipe\`) |
| S1 root screen | confirm / open the selected item | hide back to S0 (the app keeps running) | move the highlight or scroll |
| S2..Sn sub screens | confirm / open | back one level | move the highlight or scroll |

- \`createStackRouter\` from \`@almighty/stdlib\` implements this table, including the debounce that stops one double-tap from bouncing S0 -> S1 -> S0. Use it instead of handling double-tap yourself.
- If speech is playing while the screen is blank, the first double-tap only stops the speech.
- Tap + long-press opens the Even OS menu. With \`"systemMenu": "auto"\` in manifest.json the OS adds **Talk to AI**, **Undo** and **Exit App** to the free menu slots on every screen, S0 included. Set \`"systemMenu": "manual"\` to use all 10 slots yourself; Safe Mode always puts the rescue items back.
- Exit is explicit: the menu's Exit App, \`os.system.exit(1)\`, or the phone drawer. Never exit on double-tap.
- The OS owns the voice chat overlay (Listening, Transcribing, Confirm, Thinking, Done). Your screen comes back unchanged when it closes.
- Missing \`eventType\` means tap and a missing list index means 0; the OS fixes both before \`os.input\` sees the event. Right after a full page rebuild, taps and swipes are ignored for 400 ms; double-tap is never ignored.
`;

const POWER = `## Zero-idle power rules

The glasses and the phone stay on all day. When nothing is shown and nothing is recording:

- Show S0 as the single blank page (\`BLANK_PAGE\` from \`@almighty/stdlib\`, content \`' '\`). Black pixels are off.
- Send nothing over BLE. \`os.display.show\` diffs against the screen already shown and sends nothing when it is equal, so re-render freely but only from events.
- Create no timers in idle code. Use \`os.schedule.at/after/every\` (one host timer for all jobs, none when there are no jobs). Never use \`setInterval\` for polling a display that is hidden.
- Stop the microphone, IMU and location updates as soon as you no longer need them.
- Prefer \`textContainerUpgrade\` (no flicker) over rebuilding the page; keep the same containers and change only text when you can.
`;

const MCP = `## See what you build: the /mcp tools

The OS gives you an MCP server. Use it after every change, before you say you are done:

1. \`inspect_display\` returns the containers on the glasses, their UTF-8 byte use against the ${HARDWARE_LIMITS['startupTextBytes']} / ${HARDWARE_LIMITS['upgradeTextBytes']} byte limits, the real line wraps, overflow and overlap warnings, and a ${HARDWARE_LIMITS['displayWidth']}x${HARDWARE_LIMITS['displayHeight']} PNG of the screen as the glasses show it. Look at the image.
2. \`simulate_input\` sends a tap, double-tap, swipe, ring long-press, menu click or device status change to the running app and returns the new screen and PNG. Walk every path you changed.
3. \`inspect_runtime\` shows the device status, the last 50 raw events, active timers and streams, and recent errors.
4. \`preview_screen\` renders a page without touching the app; \`show_toast\` shows a message; \`history_list\` and \`undo\` go back to any earlier version.
`;

const WORKFLOW = `## How changes ship

- This folder is a git repository the OS owns. Edit files; do not commit, push or rewrite history. After your turn the OS loads \`main.ts\` in a throwaway worker, checks that it starts and renders valid containers, then swaps it in and commits it. If the check fails you get the error and up to two turns to fix it; after that your edits are discarded.
- A new version runs on probation for 15 s. If it crashes or hangs it is rolled back to the last good version, or to Safe Mode when none exists.
- \`USER.md\` holds the owner's preferences. Read it before every change and keep it up to date when they tell you something lasting. The OS never overwrites it.
- Optional files: \`edge.ts\` runs on the phone (custom phone UI and 0 ms handlers, rolled back if it does not come up within 10 s), \`plugins/tts.ts\` and \`plugins/stt.ts\` pick the speech services. Copy the \`.example\` files to start.
- \`manifest.json\` declares the Even Hub permissions (\`g2-microphone\`, \`phone-microphone\`, \`album\`, \`location\`, \`camera\`), extra network \`whitelist\` origins (exact \`https://host\` values, no wildcards) and \`systemMenu\`.
`;

const STDLIB = `## @almighty/stdlib

Import what you need; nothing is forced.

- \`createStackRouter\`, \`BLANK_PAGE\`: the gesture contract above.
- \`createRenderPlanner\`, \`partialUpgrade\`: how the OS turns a page into the fewest SDK calls (\`os.display\` already uses it).
- \`wrapText\`, \`paginate\`, \`fitUtf8\`, \`sanitizeGlyphs\`, \`utf8Bytes\`: text measured with \`@evenrealities/pretext\`, the firmware font, with Japanese line-break rules.
- \`Canvas\`, \`splitTiles\`, \`imageToGray4\`, \`toGray4\`, \`decodePng\`, \`encodePng\`, \`qrToGray4\`: 4-bit drawing, charts, image conversion with dithering and QR codes. Image containers are at most 288x144, so a full screen is four tiles.
- \`rasterizeScreen\`, \`renderScreenPng\`, \`analyzeLayout\`: the same preview \`inspect_display\` uses.
- \`classifyEvent\`, \`createInputGuard\`, \`bySource\`, \`createHeadGestureDetector\`: input helpers.
- \`createScheduler\`, \`createWearGate\`, \`createHashDeduper\`, \`createWatchdog\`: zero-idle helpers.
- \`encodeWav\`, \`createAdpcmEncoder\`, \`createVad\`, \`resamplePcm16\`: audio.
`;

function readSibling(name: string): string {
  return readFileSync(join(here, name), 'utf8');
}

export function renderAgentsMd(): string {
  return [
    '# AGENTS.md',
    '',
    'Generated by the Almighty OS on every start and by `almighty sdk-sync`. Do not edit; put lasting notes in USER.md.',
    '',
    'You are editing the owner\'s Even Realities G2 glasses. `main.ts` exports `default function main(os: Os)`. Everything on the glasses and the phone is built here, from the blank idle screen up.',
    '',
    WORKFLOW,
    GESTURES,
    POWER,
    MCP,
    '## The os API (`@almighty/host/userland`)',
    '',
    '```ts',
    readSibling('userland-api.ts').trim(),
    '```',
    '',
    STDLIB,
    '## Speech plugins (`@almighty/host/plugins`)',
    '',
    '```ts',
    extractPluginTypes(readSibling('plugins.ts')),
    '```',
    '',
    renderSdkReference(),
  ].join('\n');
}

function extractPluginTypes(source: string): string {
  const blocks = source.match(/export (interface|type) [\s\S]*?\n}\n|export type [^\n]*;\n|export type AudioChunk[\s\S]*?;\n/g) ?? [];
  return blocks.map((b) => b.trim()).join('\n\n');
}

export const CLAUDE_MD = `# CLAUDE.md

@AGENTS.md
@USER.md

Read AGENTS.md for the OS API, the G2 gesture contract and the /mcp tools, and USER.md for the owner's preferences, before every change.
`;

export function syncAgentDocs(userlandDir: string): string[] {
  const changed: string[] = [];
  const write = (name: string, content: string) => {
    const path = join(userlandDir, name);
    if (existsSync(path) && readFileSync(path, 'utf8') === content) return;
    writeFileSync(path, content);
    changed.push(name);
  };
  write('AGENTS.md', renderAgentsMd());
  write('CLAUDE.md', CLAUDE_MD);
  return changed;
}
