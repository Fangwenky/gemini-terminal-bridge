// Gemini Terminal Bridge — macOS menu bar host.
// Keeps src/host.mjs running outside Gemini's task sandbox so Desktop Commander has the
// user's real shell environment, SSH keys, and Homebrew write access. Restarts on crash.
import AppKit
import ServiceManagement

final class HostApp: NSObject, NSApplicationDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let serviceLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private var loginItem: NSMenuItem?
    private var worker: Process?
    private var stopping = false
    private var restarts: [Date] = []

    private let home = FileManager.default.homeDirectoryForCurrentUser
    private var logURL: URL { home.appendingPathComponent("Library/Logs/GeminiTerminalBridge.log") }
    private var dcConfigURL: URL { home.appendingPathComponent(".claude-server-commander/config.json") }
    private var hostScript: String { Bundle.main.object(forInfoDictionaryKey: "GTBHostScript") as? String ?? "" }
    private var nodePath: String { Bundle.main.object(forInfoDictionaryKey: "GTBNodePath") as? String ?? "/opt/homebrew/bin/node" }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem.button?.title = ">_"
        statusItem.button?.toolTip = "Gemini Terminal Bridge"
        rebuildMenu()
        startWorker()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopping = true
        worker?.terminate()
    }

    private func refreshStatus() {
        serviceLine.title = worker?.isRunning == true ? "● 服务运行中" : "○ 服务未运行"
        loginItem?.state = SMAppService.mainApp.status == .enabled ? .on : .off
    }

    private func rebuildMenu() {
        let menu = NSMenu()
        menu.addItem(serviceLine)
        menu.addItem(.separator())
        add("重启服务", #selector(restartWorker), to: menu)
        add("编辑命令白/黑名单 (Desktop Commander)", #selector(openDCConfig), to: menu)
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

    @objc private func restartWorker() {
        restarts.removeAll()
        startWorker()
    }

    @objc private func openDCConfig() {
        if !FileManager.default.fileExists(atPath: dcConfigURL.path) {
            try? FileManager.default.createDirectory(at: dcConfigURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? Data("{\n  \"blockedCommands\": [\"sudo\", \"rm -rf /\"]\n}\n".utf8).write(to: dcConfigURL)
        }
        NSWorkspace.shared.open(dcConfigURL)
    }

    @objc private func openLog() {
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        NSWorkspace.shared.open(logURL)
    }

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
        // Restart, but stop after 5 crashes within a minute to avoid a tight loop.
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
