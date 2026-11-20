# Gemini Computer Use (v2)

Gives the Gemini desktop app's **task mode** real computer use on macOS through MCP:
it sees the screen (screenshots with numbered element boxes) and clicks / types / scrolls.

## Why this shape

Gemini task mode runs MCP servers in a sandbox that blocks Accessibility and Screen
Recording, but allows `127.0.0.1`. So the work is split:

```
Gemini task mode ──stdio──▶ proxy/proxy.mjs (sandboxed, zero deps, forwards JSON-RPC)
                                   │ HTTP 127.0.0.1 + bearer token
                                   ▼
            src/host.mjs (MCP server, outside the sandbox)
                                   │ one long-lived child process
                                   ▼
            agent-desktop mcp --headed  (AX tree, screenshots, mouse, keyboard)

"Gemini Computer Use.app" (menu bar "CU") owns the macOS permissions and keeps host.mjs running.
```

The proxy defines no tools, so adding tools to the host never requires re-adding the
MCP server in Gemini.

## Background operation

Nothing moves the user's cursor or switches the frontmost app:

- **Seeing**: `gcu-helper capture` grabs just the target window with ScreenCaptureKit (works when
  it is covered, or on another Space behind a full-screen app) and runs Apple Vision OCR.
  Gemini task mode drops images from MCP results, so observations are written as text:
  numbered marks (accessibility elements + OCR lines) with 0–1000 positions.
- **Clicking**: accessibility `AXPress` on the element (agent-desktop refs for windows on the
  current Space; remote accessibility tokens for windows on other Spaces). Fallback is a
  mouse event posted to the target process only (`CGEventPostToPid`), and finally
  `foreground: true` uses the real mouse.
- **Typing / keys**: keyboard events posted to the target process; no clipboard.
- Gemini asks for approval on every call to a non-read-only tool, so there is exactly one action
  tool, `act`, which takes a list of steps. `observe` and `list_windows` are read-only and run
  without a prompt. Gemini caches the tool list when the MCP is added: re-add it after tool changes.

`./scripts/install.sh --helper-only` rebuilds the helper without touching the app, so
macOS permissions are kept. Only `app/HostApp.swift` changes require a full install.

## Local terminal (Desktop Commander, unsandboxed)

Gemini's sandbox blocks `~/.ssh`, writes to `/opt/homebrew`, and the old Desktop Commander entry
also overrode `HOME`. The host now runs Desktop Commander itself (`src/bridge.mjs`) with the
user's login-shell environment, and the proxy reaches it with an argument:

- Gemini command: `/opt/homebrew/bin/node /Users/wenky/.local/share/gemini-mcp/computer-use/proxy.mjs terminal`
- Processes started with `start_process` live in the host, so they survive Gemini reconnecting.
- Check: `node scripts/smoke-terminal.mjs` (PATH, Homebrew write, ~/.ssh, `ssh -T git@github.com`, `gh auth status`).

## Tools

| Tool | What it does |
|---|---|
| `observe(app?, window_id?, marks?, whole_screen?)` | Screenshot of the window, with numbered boxes on clickable accessibility elements and a text list of them |
| `click(mark \| x,y, button, count, modifiers, method)` | Accessibility press for marks, physical mouse otherwise. x,y are 0–1000 over the last image |
| `type_text(text, mark?/x,y?, clear_first, submit)` | Paste-based typing (any language). Clipboard is restored |
| `press_key(combo)` | `return`, `escape`, `cmd+a`, `shift+tab`… |
| `scroll(direction, amount, mark?/x,y?)` | Mouse wheel |
| `drag(from…, to…)` | Mouse drag |
| `open_app(app)`, `list_windows()`, `wait(seconds)` | |

Every action returns a fresh screenshot by default (`observe_after: true`), so the model
can check the result without an extra call.

## Install

```sh
npm install
./scripts/install.sh
```

Then:

1. Grant **Gemini Computer Use** both *Accessibility* and *Screen Recording* in System
   Settings → Privacy & Security (menu bar `CU` → 请求/检查权限). Re-grant after every
   rebuild, because the app is ad-hoc signed.
2. In Gemini → task mode → add a **local MCP server**:
   - Command: `/opt/homebrew/bin/node /Users/wenky/.local/share/gemini-mcp/computer-use/proxy.mjs`
   - Keep the default sandbox.

## Safety

The first time Gemini targets an app, a native dialog asks you to allow it. Answers are stored in
`~/Library/Application Support/Gemini Computer Use/config.json` (`approved_apps`,
`blocked_apps`, `confirm_new_apps`). Password managers and Keychain are blocked by default.
The host only listens on 127.0.0.1, rejects requests with an `Origin` header, and requires
the token in `~/.local/share/gemini-mcp/computer-use/endpoint.json` (mode 600).

## Development

```sh
node src/host.mjs                 # run host from a terminal that has the permissions
node scripts/smoke.mjs calculator # end-to-end via the proxy: 7+8 in Calculator using marks
node scripts/smoke-mouse.mjs      # coordinates, keyboard, paste
node scripts/try-observe.mjs Safari   # writes /tmp/gcu-observe.jpg
```

Logs: `~/Library/Logs/GeminiComputerUse.log`. Env knobs: `GCU_MAX_SIDE` (image long side,
default 1366), `GCU_MAX_MARKS` (default 120).
