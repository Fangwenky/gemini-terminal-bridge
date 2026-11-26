# Builds "GeminiTerminalBridge.exe" with Windows' built-in .NET csc.exe, installs it
# and proxy.mjs to %LOCALAPPDATA%\gemini-mcp\terminal-bridge, creates a Start Menu
# shortcut, and starts the system tray host.
$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$InstallDir = Join-Path $env:LOCALAPPDATA 'gemini-mcp\terminal-bridge'
$ExePath = Join-Path $InstallDir 'GeminiTerminalBridge.exe'
$ProxyDest = Join-Path $InstallDir 'proxy.mjs'
$ConfPath = Join-Path $InstallDir 'tray.conf'
$HostScript = Join-Path $Root 'src\host.mjs'
$TraySource = Join-Path $Root 'app\win\TrayApp.cs'

$NodePath = if ($env:GTB_NODE) {
    $env:GTB_NODE
} else {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { throw 'node.exe not found in PATH. Install Node.js 20+ first.' }
    $cmd.Source
}

$CscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$CscPath = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $CscPath) {
    throw 'Built-in .NET Framework csc.exe not found. Ensure .NET Framework 4.x is enabled.'
}

Write-Host "-> node: $NodePath"
Write-Host "-> csc:  $CscPath"

$CommanderEntry = Join-Path $Root 'node_modules\@wonderwhy-er\desktop-commander\dist\index.js'
if (-not (Test-Path $CommanderEntry)) {
    Write-Host '-> installing npm dependencies'
    Push-Location $Root
    try {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

Write-Host '-> stopping existing Gemini Terminal Bridge (if running)'
Get-Process -Name 'GeminiTerminalBridge' -ErrorAction SilentlyContinue | ForEach-Object {
    & taskkill.exe /PID $_.Id /T /F | Out-Null
}
Start-Sleep -Milliseconds 500

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Write-Host "-> building $ExePath"
& $CscPath /nologo /target:winexe /optimize+ `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    "/out:$ExePath" "$TraySource"
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

Write-Host "-> writing $ConfPath"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ConfPath, "node=$NodePath`r`nhost=$HostScript`r`n", $Utf8NoBom)

Write-Host "-> installing proxy to $ProxyDest"
Copy-Item -Force (Join-Path $Root 'proxy\proxy.mjs') $ProxyDest

$StartMenuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$ShortcutPath = Join-Path $StartMenuDir 'Gemini Terminal Bridge.lnk'
try {
    $WshShell = New-Object -ComObject WScript.Shell
    $Shortcut = $WshShell.CreateShortcut($ShortcutPath)
    $Shortcut.TargetPath = $ExePath
    $Shortcut.WorkingDirectory = $InstallDir
    $Shortcut.Description = 'Unsandboxed local terminal MCP host for Gemini'
    $Shortcut.Save()
    Write-Host "-> Start Menu shortcut: $ShortcutPath"
} catch {
    Write-Warning "Could not create Start Menu shortcut: $_"
}

Write-Host '-> starting Gemini Terminal Bridge'
Start-Process -FilePath $ExePath -WorkingDirectory $InstallDir

$QuotedNode = if ($NodePath -match '\s') { "`"$NodePath`"" } else { $NodePath }
$QuotedProxy = if ($ProxyDest -match '\s') { "`"$ProxyDest`"" } else { $ProxyDest }

Write-Host ''
Write-Host 'Done! "Gemini Terminal Bridge" is now running in the system tray (>_).'
Write-Host 'Recommended: right-click ">_" in the system tray -> check "登录时启动" (Launch at Login).'
Write-Host ''
Write-Host 'In Gemini desktop app (Task mode), add a Local MCP server:'
Write-Host '  服务器名称: terminal'
Write-Host "  命令:       $QuotedNode $QuotedProxy"
Write-Host '  沙盒设置:   默认 (keep Default sandbox)'
