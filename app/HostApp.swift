// Gemini Computer Use — menu bar host.
// Holds the Accessibility + Screen Recording permissions and keeps the Node MCP host
// (src/host.mjs) running outside Gemini's task sandbox. Restarts it if it crashes.
import AppKit
import ApplicationServices
import CoreGraphics
import ServiceManagement

final class HostApp: NSObject, NSApplicationDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private var worker: Process?
    private var stopping = false
    private var restarts: [Date] = []

    private let home = FileManager.default.homeDirectoryForCurrentUser
    private var logURL: URL { home.appendingPathComponent("Library/Logs/GeminiComputerUse.log") }
    private var configURL: URL { home.appendingPathComponent("Library/Application Support/Gemini Computer Use/config.json") }
    private var hostScript: String { Bundle.main.object(forInfoDictionaryKey: "GCUHostScript") as? String ?? "" }
    private var nodePath: String { Bundle.main.object(forInfoDictionaryKey: "GCUNodePath") as? String ?? "/opt/homebrew/bin/node" }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem.button?.title = "CU"
        statusItem.button?.toolTip = "Gemini Computer Use"
        rebuildMenu()
        if !AXIsProcessTrusted() || !CGPreflightScreenCaptureAccess() { requestPermissions() }
        startWorker()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopping = true
        worker?.terminate()
    }

    private let serviceLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let permissionLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private var loginItem: NSMenuItem?

    private func refreshStatus() {
        serviceLine.title = worker?.isRunning == true ? "● 服务运行中" : "○ 服务未运行"
        let ax = AXIsProcessTrusted() ? "✓" : "✗"
        let screen = CGPreflightScreenCaptureAccess() ? "✓" : "✗"
        permissionLine.title = "辅助功能 \(ax)   屏幕录制 \(screen)"
        loginItem?.state = SMAppService.mainApp.status == .enabled ? .on : .off
    }

    private func rebuildMenu() {
        let menu = NSMenu()
        menu.addItem(serviceLine)
        menu.addItem(permissionLine)
        menu.addItem(.separator())
        add("请求/检查权限…", #selector(requestPermissions), to: menu)
        add("重启服务", #selector(restartWorker), to: menu)
        add("编辑应用授权 (config.json)", #selector(openConfig), to: menu)
        add("查看日志", #selector(openLog), to: menu)
        loginItem = add("登录时启动", #selector(toggleLogin), to: menu)
        menu.addItem(.separator())
        add("退出", #selector(quit), to: menu)
        menu.delegate = self
        statusItem.menu = menu
        refreshStatus()
    }

    @discardableResult
    private func add(_ title: String, _ action: Selector, to menu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        menu.addItem(item)
        return item
    }

    @objc private func requestPermissions() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    }

    @objc private func restartWorker() {
        restarts.removeAll()
        startWorker()
    }

    @objc private func openConfig() {
        if !FileManager.default.fileExists(atPath: configURL.path) {
            try? FileManager.default.createDirectory(at: configURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? Data("{\n  \"confirm_new_apps\": true,\n  \"approved_apps\": [],\n  \"blocked_apps\": [\"Keychain Access\", \"钥匙串访问\", \"Passwords\", \"密码\", \"1Password\"]\n}\n".utf8).write(to: configURL)
        }
        NSWorkspace.shared.open(configURL)
    }

    @objc private func openLog() { NSWorkspace.shared.open(logURL) }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
        } catch {
            NSAlert(error: error).runModal()
        }
        refreshStatus()
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func startWorker() {
        if let current = worker, current.isRunning {
            current.terminationHandler = nil
            current.terminate()
            current.waitUntilExit()
        }
        guard FileManager.default.fileExists(atPath: hostScript) else {
            log("host script missing: \(hostScript)")
            refreshStatus()
            return
        }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: nodePath)
        child.arguments = [hostScript]
        child.currentDirectoryURL = URL(fileURLWithPath: hostScript).deletingLastPathComponent().deletingLastPathComponent()
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        if let handle = try? FileHandle(forWritingTo: logURL) {
            _ = try? handle.seekToEnd()
            child.standardOutput = handle
            child.standardError = handle
        }
        child.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { self?.workerExited(process) }
        }
        do {
            try child.run()
            worker = child
            log("host started pid \(child.processIdentifier)")
        } catch {
            log("host failed to start: \(error.localizedDescription)")
        }
        refreshStatus()
    }

    private func workerExited(_ process: Process) {
        guard !stopping, process === worker else { return }
        log("host exited with status \(process.terminationStatus)")
        // Restart, but give up after 5 crashes in a minute to avoid a tight loop.
        restarts = restarts.filter { $0.timeIntervalSinceNow > -60 } + [Date()]
        if restarts.count <= 5 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.startWorker() }
        }
        refreshStatus()
    }

    private func log(_ message: String) {
        guard let handle = try? FileHandle(forWritingTo: logURL) else { return }
        _ = try? handle.seekToEnd()
        handle.write(Data("[app \(Date())] \(message)\n".utf8))
        try? handle.close()
    }
}

extension HostApp: NSMenuDelegate {
    func menuWillOpen(_ menu: NSMenu) { refreshStatus() }
}

let app = NSApplication.shared
let delegate = HostApp()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
