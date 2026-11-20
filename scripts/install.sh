#!/bin/zsh
# Builds "Gemini Terminal Bridge.app", installs it to ~/Applications, and installs the
# sandbox-side stdio MCP proxy to ~/.local/share/gemini-mcp/terminal-bridge/proxy.mjs.
set -euo pipefail

ROOT="${0:A:h:h}"
APP_NAME="Gemini Terminal Bridge"
BUNDLE_ID="io.github.gemini-terminal-bridge"
BUILD="$ROOT/build/$APP_NAME.app"
DEST="$HOME/Applications/$APP_NAME.app"
PROXY_DIR="$HOME/.local/share/gemini-mcp/terminal-bridge"
NODE="${GTB_NODE:-$(command -v node)}"

[[ -x "$NODE" ]] || { echo "node not found in PATH"; exit 1; }
command -v swiftc >/dev/null || { echo "swiftc not found (install Xcode Command Line Tools: xcode-select --install)"; exit 1; }

echo "→ node: $NODE"
[[ -f "$ROOT/node_modules/@wonderwhy-er/desktop-commander/dist/index.js" ]] || (cd "$ROOT" && npm install)

echo "→ building $APP_NAME.app"
rm -rf "$BUILD"
mkdir -p "$BUILD/Contents/MacOS" "$BUILD/Contents/Resources"
swiftc -O -o "$BUILD/Contents/MacOS/GeminiTerminalBridge" "$ROOT/app/HostApp.swift"
cat > "$BUILD/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleExecutable</key><string>GeminiTerminalBridge</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>GTBHostScript</key><string>$ROOT/src/host.mjs</string>
  <key>GTBNodePath</key><string>$NODE</string>
</dict>
</plist>
PLIST
codesign --force --sign - --identifier "$BUNDLE_ID" "$BUILD"

echo "→ installing app to $DEST"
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

Done! "$APP_NAME" is now running in your menu bar (>_).
Recommended: click ">_" in the menu bar -> check "登录时启动" (Launch at Login).

In Gemini Mac app (Task mode), add a Local MCP server:
  服务器名称: terminal
  命令:       $NODE $PROXY_DIR/proxy.mjs
  沙盒设置:   默认 (keep Default sandbox)
EOF
