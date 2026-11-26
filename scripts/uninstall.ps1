# Stops Gemini Terminal Bridge, removes its startup entry, Start Menu shortcut,
# and installed binaries under %LOCALAPPDATA%\gemini-mcp\terminal-bridge.
$ErrorActionPreference = 'Stop'

$InstallDir = Join-Path $env:LOCALAPPDATA 'gemini-mcp\terminal-bridge'
$ShortcutPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Gemini Terminal Bridge.lnk'
$RunKeyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

Get-Process -Name 'GeminiTerminalBridge' -ErrorAction SilentlyContinue | ForEach-Object {
    & taskkill.exe /PID $_.Id /T /F | Out-Null
}
Start-Sleep -Milliseconds 500

Remove-ItemProperty -Path $RunKeyPath -Name 'GeminiTerminalBridge' -ErrorAction SilentlyContinue
Remove-Item -Force -Path $ShortcutPath -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force -Path $InstallDir -ErrorAction SilentlyContinue

Write-Host 'Gemini Terminal Bridge uninstalled.'
