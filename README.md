# even-the-almighty

Almighty is a small operating system for [Even Realities G2](https://www.evenrealities.com/) glasses that you rebuild by talking to an AI coding agent while you wear them.

It ships no apps. On first start the glasses show nothing. You double-tap, tap the starter card, say what you want ("a dashboard with my next meeting and the weather"), and the agent writes it. The OS validates the change, swaps it in within seconds and keeps a way back: every version is a git commit, a bad version rolls back on its own, and **Undo** is always in the glasses menu.

- The phone app is a thin microkernel (`apps/edge`). Your app runs on a computer you own (`apps/host`), in its own git repository at `~/.almighty/userland`.
- Every Even Hub SDK method and event field reaches your app unchanged. The limits you meet are the SDK's and the hardware's, not the OS's.
- While nothing is shown, the glasses draw nothing, the phone app holds zero JavaScript timers and nothing is written to storage, so it can stay open all day.
- Any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com/) works: Claude Code (`claude-code-acp`), Codex (`codex-acp`), Gemini CLI, OpenCode, DSH or your own command. Speech services are plugins you choose.

## How it works

```text
G2 glasses ──BLE── Even app WebView (apps/edge, the .ehpk)
                        │  one WebSocket: direct, or through apps/relay (end-to-end encrypted)
                        ▼
                  apps/host on your computer ── ACP ── your coding agent
                        │                         └─ /mcp: inspect_display (576x288 PNG), simulate_input, undo
                        ▼
                  ~/.almighty/userland (git): main.ts, USER.md, AGENTS.md, plugins/
```

On the glasses, every screen follows one gesture contract:

| Screen | Tap | Double-tap | Tap + long-press |
|---|---|---|---|
| Blank idle (nothing lit) | nothing | open your root screen | menu: Talk to AI, Undo, Exit App |
| Your root screen | confirm or open | hide back to blank idle | same menu |
| Deeper screens | confirm or open | back one level | same menu |

[docs/architecture.md](docs/architecture.md) explains the layers, the voice chat overlay, the four layers of rollback and the wire protocol.

## Get started

You need Node.js 24 or newer, git, an ACP agent on your `PATH`, and the Even app with a G2 paired. Your phone must reach your computer, on the same network or through a VPN or the relay.

1. Install the workspace.

	```sh
	corepack enable
	pnpm install
	```

2. Create your home. Use the address your phone can reach in `--public-url`.

	```sh
	pnpm almighty init --agent claude --bind 0.0.0.0 --public-url http://192.0.2.10:8765
	```

	This creates `~/.almighty` (set `ALMIGHTY_HOME` to use another folder) with a `0700` directory, `0600` config and token files, and the Userland git repository.

3. Start the host.

	```sh
	pnpm almighty start
	```

4. Put the phone app on your phone. For quick development while the phone stays unlocked, run `pnpm almighty qr` and scan the code in the developer section of the Even Hub tab. QR sideloading stops when the phone locks. For daily use, deploy a Beta build to your own Even Hub account as shown in [Deploy a Beta build and pair the phone](#deploy-a-beta-build-and-pair-the-phone).

5. Pair the phone with your host in the **`[∀]`** drawer, confirm `Status: online`, and close the drawer.

6. On the glasses, double-tap to show the starter card, tap it, and say what to build.

Run `pnpm almighty doctor` when something does not connect. It checks Node, git, file permissions, the config, the agent command, Userland, and the plugins.

### Deploy a Beta build and pair the phone

The Even app WebView blocks any outgoing HTTP or WebSocket request whose exact origin was not in `app.json` when the `.ehpk` was packed. Configure your host origins before you run `almighty pack`.

1. Edit `~/.almighty/config.json` and set `ehpk.packageId`, `ehpk.appName`, `ehpk.version`, `publicUrl`, and `ehpk.allowedOrigins`. `almighty pack` writes each `http` origin with its paired `ws` origin, and each `https` origin with its paired `wss` origin, into `network.whitelist`.

2. If your phone connects over Tailscale, put your computer's Tailnet IPv4 address in `publicUrl` or `ehpk.allowedOrigins` as `http://<tailnet-ipv4>:<port>`. On iOS, the Even app WebView does not deliver `wss` connections to Tailscale MagicDNS hostnames under `*.ts.net`. If `tailscaled` runs in userspace mode and the host binds `127.0.0.1`, forward the raw TCP port on your tailnet first.

	```sh
	tailscale serve --bg --tcp 8765 tcp://127.0.0.1:8765
	```

3. Build and pack the `.ehpk`.

	```sh
	pnpm almighty pack --out ~/.almighty/almighty.ehpk
	```

	`pack` writes `almighty.ehpk`, `almighty.app.json`, and a 24x24 1-bit `almighty.icon.png`. Check `almighty.app.json` to confirm `network.whitelist` contains both `http://<host>:<port>` and `ws://<host>:<port>`.

4. Sign in to `https://hub.evenrealities.com` in your browser and open your project under **My projects**. Click **Upload a build**, select `almighty.ehpk`, enter a change log, and click **Add build**.

5. Open **Build details** for the uploaded version, change the **Private** tag to **Beta**, and confirm **Promote to Beta**. Reload the project page and confirm **Beta build** shows the new version as **Published**. Do not submit the build for public store review.

6. Open the Even app on your phone and install or update the Beta build.

7. Copy `~/.almighty/token` so you can paste it on your phone. On macOS with Universal Clipboard enabled between your Mac and iPhone, copy it to the clipboard.

	```sh
	tr -d '\n' < ~/.almighty/token | pbcopy
	```

8. Open the app inside Even on your phone. If the settings drawer is not already open, tap **`[∀]`** at the bottom-right corner of the screen.

9. Under **Host**, keep **Direct** selected, enter `<host>:<port>` such as `192.0.2.10:8765` or `<tailnet-ipv4>:8765` in `host:port`, paste the token into **Token**, and tap **Save and connect**. Wait until the status line reads `Status: online` and the dot on **`[∀]`** turns green. Tap **`[∀]`** to close the drawer, then double-tap the glasses.

### Reach the host from anywhere

Run the relay on a server with TLS in front of it, then pair:

```sh
node apps/relay/src/main.ts --port 8787 --host 0.0.0.0
pnpm almighty init --relay wss://relay.example.com
pnpm almighty pair
```

Enter the pairing code in the `[∀]` drawer. The relay forwards frames it cannot read: X25519 key agreement, HKDF-SHA256 and AES-256-GCM, with the host key pinned in the pairing code.

### Keep it running

`pnpm almighty service --install` writes a launchd agent on macOS or a systemd user unit on Linux.

## Commands

| Command | What it does |
|---|---|
| `almighty init` | Create the home and the Userland repository; set the agent, bind address, public URL or relay |
| `almighty start` | Run the host in the foreground |
| `almighty doctor` | Check the setup |
| `almighty qr` | Show a QR code for sideloading the phone app from the host |
| `almighty pack` | Build the phone app and pack an `.ehpk` |
| `almighty pair` | Create or rotate the relay pairing |
| `almighty sdk-sync` | Regenerate the SDK contract and the Userland `AGENTS.md` and `CLAUDE.md` |
| `almighty undo [ref]` | Restore the previous version, or any commit, as a new commit |
| `almighty logs` | Print the host log |
| `almighty service` | Print or install a launchd or systemd service |

Inside this repository, run them as `pnpm almighty <command>`.

## Speech plugins

The OS has no built-in speech service. Copy `userland/plugins/tts.ts.example` or `stt.ts.example`, or ask your agent to write a plugin for the service you use. A TTS plugin yields audio chunks (`pcm_s16le`, `mp3`, `wav`, `opus`, `aac` or `web-speech`). An STT plugin receives 16 kHz mono PCM and returns text. Keep keys in `~/.almighty/secrets.json`. Plugins read them from `ctx.secrets`.

## Repository layout

| Path | Package | Role |
|---|---|---|
| `packages/sdk-spec` | `@almighty/sdk-spec` | The SDK contract generated from `@evenrealities/even_hub_sdk` typings, and the lossless passthrough |
| `packages/wire` | `@almighty/wire` | Edge-host messages, binary audio and image frames, relay encryption |
| `packages/stdlib` | `@almighty/stdlib` | Optional building blocks for your app: router, text layout, canvas, images, QR, preview PNG, scheduler, audio |
| `apps/edge` | `@almighty/edge` | The phone microkernel inside the `.ehpk` |
| `apps/host` | `@almighty/host` | The host daemon and the `almighty` CLI |
| `apps/relay` | `@almighty/relay` | The optional relay |
| `tools/sdk-sync` | | Regenerates `packages/sdk-spec/src/generated.ts` from the SDK typings |
| `tools/pack-ehpk` | | Builds `app.json`, the icon and the `.ehpk` |
| `tools/verify` | | `pnpm verify` |

## Verify

`pnpm verify` runs the checks CI runs:

- typecheck of every package,
- a build and `.ehpk` pack check,
- the SDK passthrough contract,
- a one-hour virtual idle test on the phone app,
- an exhaustive check of the glasses input state machine,
- a chaos test of the four rollback layers,
- an end-to-end test from blank idle through a voice self-rewrite, the visual MCP tools, speech, undo and exit,
- the full test suite,
- a scan for personal data in tracked files, commit history and the packed app.

## Known limits

- Even Hub's public review asks that a double-tap on the root page exits the app. Almighty uses that double-tap to hide the screen instead and exits from the menu, so it targets private and beta builds.
- On iOS, the Even app WebView drops `wss` connections to Tailscale MagicDNS hostnames under `*.ts.net`. Direct Tailscale connections must target the host's Tailnet IPv4 address over `ws` or use `apps/relay` behind a public domain with TLS.
- Whether `textContainerUpgrade` counts `contentOffset` in characters or bytes is not documented. `@almighty/stdlib` counts code points and sends full-text upgrades by default.

## License

[MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party software.
