#!/bin/zsh
# Builds "Gemini Computer Use.app", installs it to ~/Applications, and installs the
# sandbox-side proxy to ~/.local/share/gemini-mcp/computer-use/proxy.mjs.
set -euo pipefail

ROOT="${0:A:h:h}"
APP_NAME="Gemini Computer Use"
BUILD="$ROOT/build/$APP_NAME.app"
DEST="$HOME/Applications/$APP_NAME.app"
PROXY_DIR="$HOME/.local/share/gemini-mcp/computer-use"
NODE="${GCU_NODE:-$(command -v node)}"

echo "→ node: $NODE"
[[ -x /opt/homebrew/bin/agent-desktop ]] || { echo "agent-desktop missing at /opt/homebrew/bin/agent-desktop"; exit 1; }
[[ -d "$ROOT/node_modules/sharp" ]] || (cd "$ROOT" && npm install)

echo "→ building gcu-helper (background capture/OCR/input)"
mkdir -p "$ROOT/build"
swiftc -O -o "$ROOT/build/gcu-helper" "$ROOT/app/Helper.swift"

if [[ "${1:-}" == "--helper-only" ]]; then
  pkill -f "$ROOT/src/host.mjs" >/dev/null 2>&1 || true   # the app restarts the host
  echo "Helper rebuilt; host restarted. App permissions are untouched."
  exit 0
fi

echo "→ building app (macOS permissions must be granted again after this)"
rm -rf "$BUILD"
mkdir -p "$BUILD/Contents/MacOS" "$BUILD/Contents/Resources"
swiftc -O -o "$BUILD/Contents/MacOS/GeminiComputerUse" "$ROOT/app/HostApp.swift"
cat > "$BUILD/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.wenky.gemini-computer-use</string>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleExecutable</key><string>GeminiComputerUse</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>2.0.0</string>
  <key>CFBundleVersion</key><string>2</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSScreenCaptureUsageDescription</key><string>Gemini 需要截图来查看并操作你允许的应用。</string>
  <key>GCUHostScript</key><string>$ROOT/src/host.mjs</string>
  <key>GCUNodePath</key><string>$NODE</string>
</dict>
</plist>
PLIST
codesign --force --sign - --identifier dev.wenky.gemini-computer-use "$BUILD"

echo "→ installing to $DEST"
osascript -e "quit app \"$APP_NAME\"" >/dev/null 2>&1 || true
pkill -f "$ROOT/src/host.mjs" >/dev/null 2>&1 || true
sleep 1
mkdir -p "$HOME/Applications"
rm -rf "$DEST"
cp -R "$BUILD" "$DEST"

echo "→ installing proxy to $PROXY_DIR"
mkdir -p "$PROXY_DIR"
chmod 700 "$PROXY_DIR"
cp "$ROOT/proxy/proxy.mjs" "$PROXY_DIR/proxy.mjs"
chmod 644 "$PROXY_DIR/proxy.mjs"

open "$DEST"
cat <<EOF

Done. In Gemini (task mode) add a local MCP server:
  名称: computer-use
  命令: $NODE $PROXY_DIR/proxy.mjs
Grant "$APP_NAME" Accessibility + Screen Recording when macOS asks (menu bar "CU").
EOF
