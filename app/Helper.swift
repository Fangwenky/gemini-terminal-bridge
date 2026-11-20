// gcu-helper — background desktop primitives that never move the user's cursor
// and never change the frontmost app.
//
//   capture --window <id> --out <png> [--ocr]     window-only capture (works when occluded) + OCR
//   click   --pid <pid> --window <id> --x X --y Y [--button left|right] [--count N] [--no-ax]
//   scroll  --pid <pid> --window <id> --x X --y Y [--dy N] [--dx N]
//   drag    --pid <pid> --window <id> --x X --y Y --x2 X --y2 Y
//   type    --pid <pid>            (text on stdin)
//   tree    --pid <pid> --window <id>   actionable accessibility elements, also for windows on other Spaces
//
// Coordinates are global screen points (top-left origin). Output is one JSON object.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

func emit(_ object: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(object["ok"] as? Bool == false ? 1 : 0)
}

func fail(_ message: String) -> Never { emit(["ok": false, "error": message]) }

var options: [String: String] = [:]
var flags: Set<String> = []
let argv = Array(CommandLine.arguments.dropFirst())
guard let command = argv.first else { fail("missing command") }
var index = 1
while index < argv.count {
    let key = argv[index]
    guard key.hasPrefix("--") else { index += 1; continue }
    let name = String(key.dropFirst(2))
    if index + 1 < argv.count, !argv[index + 1].hasPrefix("--") || Double(argv[index + 1]) != nil {
        options[name] = argv[index + 1]
        index += 2
    } else {
        flags.insert(name)
        index += 1
    }
}

func number(_ name: String) -> Double? { options[name].flatMap(Double.init) }
func required(_ name: String) -> Double {
    guard let value = number(name) else { fail("missing --\(name)") }
    return value
}

// MARK: capture + OCR

func recognizeText(_ image: CGImage) -> [[String: Any]] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    try? handler.perform([request])
    return (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox // normalized, bottom-left origin
        return [
            "text": candidate.string,
            "confidence": Double(candidate.confidence),
            "x": Double(box.minX), "y": Double(1 - box.maxY),
            "w": Double(box.width), "h": Double(box.height),
        ]
    }
}

func capture() async -> Never {
    guard let id = options["window"].flatMap(UInt32.init), let out = options["out"] else {
        fail("capture needs --window and --out")
    }
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let window = content.windows.first(where: { $0.windowID == id }) else { fail("window \(id) not found") }
        let single = SCContentFilter(desktopIndependentWindow: window)
        let scale = Double(single.pointPixelScale)
        let config = SCStreamConfiguration()
        config.width = Int(window.frame.width * scale)
        config.height = Int(window.frame.height * scale)
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: single, configuration: config)
        let url = URL(fileURLWithPath: out) as CFURL
        guard let destination = CGImageDestinationCreateWithURL(url, "public.png" as CFString, 1, nil) else {
            fail("cannot write \(out)")
        }
        CGImageDestinationAddImage(destination, image, nil)
        CGImageDestinationFinalize(destination)
        var result: [String: Any] = [
            "ok": true, "path": out, "width": image.width, "height": image.height, "scale": scale,
            "frame": ["x": window.frame.minX, "y": window.frame.minY,
                      "width": window.frame.width, "height": window.frame.height],
        ]
        if flags.contains("ocr") { result["text"] = recognizeText(image) }
        emit(result)
    } catch {
        fail("capture failed: \(error.localizedDescription)")
    }
}

// MARK: accessibility press at a point (background-safe for native controls)

let skippedRoles: Set<String> = ["AXWindow", "AXApplication", "AXScrollArea", "AXGroup", "AXWebArea",
                                 "AXSplitGroup", "AXLayoutArea", "AXList", "AXTable", "AXOutline", "AXUnknown"]

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func pressAt(pid: pid_t, x: Double, y: Double) -> [String: Any]? {
    let app = AXUIElementCreateApplication(pid)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(x), Float(y), &hit) == .success, var element = hit else { return nil }
    for _ in 0..<3 {
        let role = attribute(element, kAXRoleAttribute) as? String ?? ""
        if skippedRoles.contains(role) { return nil }
        var names: CFArray?
        AXUIElementCopyActionNames(element, &names)
        if let actions = names as? [String], actions.contains(kAXPressAction as String),
           AXUIElementPerformAction(element, kAXPressAction as CFString) == .success {
            let title = attribute(element, kAXTitleAttribute) as? String
                ?? attribute(element, kAXDescriptionAttribute) as? String ?? ""
            return ["method": "accessibility", "role": role, "title": title]
        }
        guard let parent = attribute(element, kAXParentAttribute) else { return nil }
        element = parent as! AXUIElement
    }
    return nil
}

// MARK: window lookup that also works for windows on other Spaces / behind full-screen apps

@_silgen_name("_AXUIElementCreateWithRemoteToken")
func _AXUIElementCreateWithRemoteToken(_ token: CFData) -> Unmanaged<AXUIElement>?
@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

func windowID(of element: AXUIElement) -> CGWindowID {
    var id: CGWindowID = 0
    _ = _AXUIElementGetWindow(element, &id)
    return id
}

// kAXWindowsAttribute only lists windows on the current Space. For others, enumerate
// remote element tokens the same way window switchers do.
func windowElement(pid: pid_t, id: CGWindowID) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    if let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement],
       let match = windows.first(where: { windowID(of: $0) == id }) {
        return match
    }
    for elementID: UInt64 in 0..<4000 {
        var token = Data(count: 20)
        token.replaceSubrange(0..<4, with: withUnsafeBytes(of: pid) { Data($0) })
        token.replaceSubrange(4..<8, with: withUnsafeBytes(of: Int32(0)) { Data($0) })
        token.replaceSubrange(8..<12, with: withUnsafeBytes(of: Int32(0x636f636f)) { Data($0) })
        token.replaceSubrange(12..<20, with: withUnsafeBytes(of: elementID) { Data($0) })
        guard let element = _AXUIElementCreateWithRemoteToken(token as CFData)?.takeRetainedValue() else { continue }
        if attribute(element, kAXRoleAttribute) as? String == "AXWindow", windowID(of: element) == id {
            return element
        }
    }
    return nil
}

func frame(of element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero
    var extent = CGSize.zero
    AXValueGetValue(position as! AXValue, .cgPoint, &point)
    AXValueGetValue(size as! AXValue, .cgSize, &extent)
    return CGRect(origin: point, size: extent)
}

func actions(of element: AXUIElement) -> [String] {
    var names: CFArray?
    AXUIElementCopyActionNames(element, &names)
    return names as? [String] ?? []
}

func children(of element: AXUIElement) -> [AXUIElement] {
    attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
}

func label(of element: AXUIElement) -> String {
    for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute] {
        if let text = attribute(element, name) as? String, !text.isEmpty { return text }
    }
    return ""
}

// Deepest element under `point` (searching inside `root`) that supports AXPress.
func pressInWindow(_ root: AXUIElement, at point: CGPoint) -> [String: Any]? {
    var best: AXUIElement?
    var visited = 0
    func visit(_ element: AXUIElement, depth: Int) {
        visited += 1
        guard depth < 60, visited < 8000 else { return }
        let box = frame(of: element)
        if let box, !box.contains(point), depth > 0 { return }
        if box != nil, actions(of: element).contains(kAXPressAction as String) { best = element }
        for child in children(of: element) { visit(child, depth: depth + 1) }
    }
    visit(root, depth: 0)
    guard let target = best, AXUIElementPerformAction(target, kAXPressAction as CFString) == .success else { return nil }
    return ["method": "accessibility", "role": attribute(target, kAXRoleAttribute) as? String ?? "", "title": label(of: target)]
}

func tree(_ root: AXUIElement) -> [[String: Any]] {
    var items: [[String: Any]] = []
    func visit(_ element: AXUIElement, depth: Int) {
        guard depth < 60, items.count < 400 else { return }
        let available = actions(of: element)
        let role = attribute(element, kAXRoleAttribute) as? String ?? ""
        let editable = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role)
        if let box = frame(of: element), box.width > 2, box.height > 2,
           editable || available.contains(kAXPressAction as String) {
            items.append(["role": role, "label": label(of: element), "actions": available,
                          "x": box.minX, "y": box.minY, "width": box.width, "height": box.height])
        }
        for child in children(of: element) { visit(child, depth: depth + 1) }
    }
    visit(root, depth: 0)
    return items
}

// MARK: synthetic events posted to one process (cursor does not move)

func post(_ event: CGEvent?, pid: pid_t, window: Int64) {
    guard let event else { return }
    if window > 0 {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: window)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: window)
    }
    event.postToPid(pid)
}

func mouseClick(pid: pid_t, window: Int64, at point: CGPoint, right: Bool, count: Int) {
    let source = CGEventSource(stateID: .hidSystemState)
    let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
    let button: CGMouseButton = right ? .right : .left
    for click in 1...max(1, count) {
        for type in [down, up] {
            let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button)
            event?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            post(event, pid: pid, window: window)
            usleep(30_000)
        }
    }
}

let pid = pid_t(options["pid"].flatMap(Int32.init) ?? 0)
let windowNumber = Int64(options["window"].flatMap(Int.init) ?? 0)

// ScreenCaptureKit and CGEvent need a WindowServer connection.
_ = NSApplication.shared

switch command {
case "capture":
    Task { await capture() }
    dispatchMain()

case "click":
    guard pid > 0 else { fail("missing --pid") }
    let x = required("x"), y = required("y")
    let right = options["button"] == "right"
    let count = Int(number("count") ?? 1)
    if !right, count == 1, !flags.contains("no-ax") {
        if windowNumber > 0, let window = windowElement(pid: pid, id: CGWindowID(windowNumber)),
           let pressed = pressInWindow(window, at: CGPoint(x: x, y: y)) {
            emit(["ok": true].merging(pressed) { $1 })
        }
        if let pressed = pressAt(pid: pid, x: x, y: y) { emit(["ok": true].merging(pressed) { $1 }) }
    }
    mouseClick(pid: pid, window: windowNumber, at: CGPoint(x: x, y: y), right: right, count: count)
    emit(["ok": true, "method": "event"])

case "scroll":
    guard pid > 0 else { fail("missing --pid") }
    let point = CGPoint(x: required("x"), y: required("y"))
    let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
                        wheel1: Int32(number("dy") ?? 0), wheel2: Int32(number("dx") ?? 0), wheel3: 0)
    event?.location = point
    post(event, pid: pid, window: windowNumber)
    emit(["ok": true])

case "drag":
    guard pid > 0 else { fail("missing --pid") }
    let from = CGPoint(x: required("x"), y: required("y"))
    let to = CGPoint(x: required("x2"), y: required("y2"))
    let source = CGEventSource(stateID: .hidSystemState)
    post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: from, mouseButton: .left), pid: pid, window: windowNumber)
    for step in 1...12 {
        let t = Double(step) / 12
        let point = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: point, mouseButton: .left), pid: pid, window: windowNumber)
        usleep(25_000)
    }
    post(CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: to, mouseButton: .left), pid: pid, window: windowNumber)
    emit(["ok": true])

case "type":
    // Text comes from stdin so any content (including leading dashes) is safe.
    let input = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    guard pid > 0, !input.isEmpty else { fail("type needs --pid and text on stdin") }
    let text = input
    let source = CGEventSource(stateID: .hidSystemState)
    let units = Array(text.utf16)
    var offset = 0
    while offset < units.count {
        let chunk = Array(units[offset..<min(offset + 16, units.count)])
        for isDown in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: isDown)
            event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            event?.postToPid(pid)
        }
        offset += 16
        usleep(15_000)
    }
    emit(["ok": true, "typed": units.count])

case "tree":
    guard pid > 0, windowNumber > 0 else { fail("tree needs --pid and --window") }
    guard let window = windowElement(pid: pid, id: CGWindowID(windowNumber)) else { fail("window not reachable via accessibility") }
    emit(["ok": true, "elements": tree(window)])

default:
    fail("unknown command \(command)")
}
