// SpidyyHelper — narrowly scoped native macOS capabilities for Spidyy's ComputerAdapter.
// Every command prints one JSON object to stdout. No shell, no arbitrary execution.
//
//   permissions                       -> {accessibility, screenRecording}
//   request-permissions               -> prompts for Accessibility + Screen Recording
//   frontmost                         -> frontmost app {name, bundleId, pid}
//   apps                              -> running regular apps
//   windows                           -> on-screen windows (owner, title, bounds, pid)
//   ax-tree <pid> [maxNodes]          -> accessibility elements of the app's focused window
//   ax-press <pid> <index>            -> AXPress the element at that traversal index
//   ax-set-value <pid> <index> <text> -> set AXValue of a text element
//   click <x> <y> [count] [right]     -> mouse click at global screen points
//   move <x> <y>
//   scroll <dy>
//   type <text>                       -> Unicode keyboard input
//   key <combo>                       -> e.g. cmd+s, return, shift+tab
//   activate <pid>                    -> bring app to front
//   frames <video> <outDir> <count>   -> extract evenly spaced JPEG frames (AVFoundation)
//   screen-size
import Foundation
import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics

func out(_ obj: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []), let s = String(data: data, encoding: .utf8) {
        print(s)
    } else {
        print("{\"error\":\"serialization failed\"}")
    }
}

func fail(_ msg: String) -> Never {
    out(["error": msg])
    exit(1)
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else { fail("no command") }

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    let r = AXUIElementCopyAttributeValue(el, name as CFString, &v)
    return r == .success ? v : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String? {
    if let s = axAttr(el, name) as? String, !s.isEmpty { return s }
    return nil
}

func axFrame(_ el: AXUIElement) -> [String: Double]? {
    guard let posV = axAttr(el, kAXPositionAttribute), let sizeV = axAttr(el, kAXSizeAttribute) else { return nil }
    var p = CGPoint.zero, s = CGSize.zero
    AXValueGetValue(posV as! AXValue, .cgPoint, &p)
    AXValueGetValue(sizeV as! AXValue, .cgSize, &s)
    return ["x": Double(p.x), "y": Double(p.y), "w": Double(s.width), "h": Double(s.height)]
}

/// Deterministic depth-first traversal so indices are stable between ax-tree and ax-press.
func walk(_ root: AXUIElement, maxNodes: Int, visit: (Int, AXUIElement, Int) -> Bool) {
    var stack: [(AXUIElement, Int)] = [(root, 0)]
    var idx = 0
    while let (el, depth) = stack.popLast() {
        if idx >= maxNodes { return }
        if !visit(idx, el, depth) { return }
        idx += 1
        if let children = axAttr(el, kAXChildrenAttribute) as? [AXUIElement], depth < 25 {
            for c in children.reversed() { stack.append((c, depth + 1)) }
        }
    }
}

func appRoot(_ pid: pid_t) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    if let win = axAttr(app, kAXFocusedWindowAttribute) { return win as! AXUIElement }
    if let wins = axAttr(app, kAXWindowsAttribute) as? [AXUIElement], let w = wins.first { return w }
    return app
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
    "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
    "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41,
    "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51,
    "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96,
]

func postMouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, clickState: Int64 = 1) {
    let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button)
    e?.setIntegerValueField(.mouseEventClickState, value: clickState)
    e?.post(tap: .cghidEventTap)
}

switch cmd {
case "permissions":
    out(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])

case "request-permissions":
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    let ax = AXIsProcessTrustedWithOptions(opts)
    let sc = CGRequestScreenCaptureAccess()
    out(["accessibility": ax, "screenRecording": sc])

case "frontmost":
    guard let app = NSWorkspace.shared.frontmostApplication else { fail("no frontmost app") }
    out(["name": app.localizedName ?? "", "bundleId": app.bundleIdentifier ?? "", "pid": Int(app.processIdentifier)])

case "apps":
    let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map {
        ["name": $0.localizedName ?? "", "bundleId": $0.bundleIdentifier ?? "", "pid": Int($0.processIdentifier), "active": $0.isActive] as [String: Any]
    }
    out(["apps": apps])

case "windows":
    let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    let wins: [[String: Any]] = list.compactMap { w in
        guard (w[kCGWindowLayer as String] as? Int) == 0 else { return nil }
        let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        return ["owner": w[kCGWindowOwnerName as String] ?? "", "title": w[kCGWindowName as String] ?? "", "pid": w[kCGWindowOwnerPID as String] ?? 0, "bounds": b]
    }
    out(["windows": wins])

case "screen-size":
    let f = NSScreen.main?.frame ?? .zero
    out(["width": Double(f.width), "height": Double(f.height), "scale": Double(NSScreen.main?.backingScaleFactor ?? 1)])

case "ax-tree":
    guard args.count >= 2, let pid = Int32(args[1]) else { fail("usage: ax-tree <pid> [maxNodes]") }
    if !AXIsProcessTrusted() { fail("accessibility permission not granted") }
    let maxNodes = args.count >= 3 ? Int(args[2]) ?? 400 : 400
    var nodes: [[String: Any]] = []
    walk(appRoot(pid), maxNodes: maxNodes) { idx, el, depth in
        let role = axString(el, kAXRoleAttribute) ?? ""
        let title = axString(el, kAXTitleAttribute) ?? axString(el, kAXDescriptionAttribute) ?? ""
        var value = ""
        if let v = axAttr(el, kAXValueAttribute) { value = String(describing: v) }
        if role == "AXSecureTextField" { value = "[secure]" }
        var n: [String: Any] = ["i": idx, "d": depth, "role": role]
        if !title.isEmpty { n["title"] = String(title.prefix(120)) }
        if !value.isEmpty { n["value"] = String(value.prefix(200)) }
        if let help = axString(el, kAXHelpAttribute) { n["help"] = String(help.prefix(120)) }
        if let f = axFrame(el) { n["frame"] = f }
        var actions: CFArray?
        if AXUIElementCopyActionNames(el, &actions) == .success, let a = actions as? [String], !a.isEmpty { n["actions"] = a }
        nodes.append(n)
        return true
    }
    out(["nodes": nodes])

case "ax-press", "ax-set-value":
    guard args.count >= 3, let pid = Int32(args[1]), let target = Int(args[2]) else { fail("usage: \(cmd) <pid> <index> [text]") }
    if !AXIsProcessTrusted() { fail("accessibility permission not granted") }
    var found: AXUIElement?
    walk(appRoot(pid), maxNodes: target + 1) { idx, el, _ in
        if idx == target { found = el; return false }
        return true
    }
    guard let el = found else { fail("element \(target) not found") }
    if cmd == "ax-press" {
        let r = AXUIElementPerformAction(el, kAXPressAction as CFString)
        out(["ok": r == .success, "code": Int(r.rawValue), "role": axString(el, kAXRoleAttribute) ?? ""])
    } else {
        if axString(el, kAXRoleAttribute) == "AXSecureTextField" { fail("refusing to set secure text field") }
        let text = args.count >= 4 ? args[3] : ""
        let r = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
        out(["ok": r == .success, "code": Int(r.rawValue)])
    }

case "click":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { fail("usage: click x y [count] [right]") }
    let count = args.count >= 4 ? Int(args[3]) ?? 1 : 1
    let right = args.count >= 5 && args[4] == "right"
    let p = CGPoint(x: x, y: y)
    postMouse(.mouseMoved, p)
    usleep(40000)
    for i in 1...max(1, count) {
        postMouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, clickState: Int64(i))
        usleep(30000)
        postMouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, clickState: Int64(i))
        usleep(60000)
    }
    out(["ok": true])

case "move":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { fail("usage: move x y") }
    postMouse(.mouseMoved, CGPoint(x: x, y: y))
    out(["ok": true])

case "scroll":
    guard args.count >= 2, let dy = Int32(args[1]) else { fail("usage: scroll dy") }
    let e = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0)
    e?.post(tap: .cghidEventTap)
    out(["ok": true])

case "type":
    guard args.count >= 2 else { fail("usage: type text") }
    let text = args[1]
    for ch in text.utf16 {
        var c = ch
        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        down?.post(tap: .cghidEventTap)
        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        up?.post(tap: .cghidEventTap)
        usleep(8000)
    }
    out(["ok": true, "chars": text.count])

case "key":
    guard args.count >= 2 else { fail("usage: key combo") }
    let parts = args[1].lowercased().split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    var code: CGKeyCode?
    for p in parts {
        switch p {
        case "cmd", "command": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: code = keyCodes[p]
        }
    }
    guard let k = code else { fail("unknown key in \(args[1])") }
    let d = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: true); d?.flags = flags; d?.post(tap: .cghidEventTap)
    usleep(20000)
    let u = CGEvent(keyboardEventSource: nil, virtualKey: k, keyDown: false); u?.flags = flags; u?.post(tap: .cghidEventTap)
    out(["ok": true])

case "activate":
    guard args.count >= 2, let pid = Int32(args[1]), let app = NSRunningApplication(processIdentifier: pid) else { fail("usage: activate pid") }
    out(["ok": app.activate(options: [])])

case "frames":
    guard args.count >= 4, let count = Int(args[3]) else { fail("usage: frames <video> <outDir> <count>") }
    let url = URL(fileURLWithPath: args[1])
    let outDir = URL(fileURLWithPath: args[2])
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    let asset = AVURLAsset(url: url)
    let sem = DispatchSemaphore(value: 0)
    var duration = 0.0
    Task {
        if let d = try? await asset.load(.duration) { duration = CMTimeGetSeconds(d) }
        sem.signal()
    }
    sem.wait()
    if duration <= 0 || duration.isNaN { fail("could not read video duration") }
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    // Exact frames, not the nearest keyframe (videos with sparse keyframes would repeat one frame).
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
    gen.maximumSize = CGSize(width: 960, height: 960)
    var files: [[String: Any]] = []
    for i in 0..<max(1, count) {
        let t = duration * (Double(i) + 0.5) / Double(max(1, count))
        let time = CMTime(seconds: t, preferredTimescale: 600)
        let s2 = DispatchSemaphore(value: 0)
        var img: CGImage?
        gen.generateCGImageAsynchronously(for: time) { image, _, _ in img = image; s2.signal() }
        s2.wait()
        guard let cg = img else { continue }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.7]) else { continue }
        let f = outDir.appendingPathComponent(String(format: "frame_%02d.jpg", i))
        try? data.write(to: f)
        files.append(["path": f.path, "t": t])
    }
    out(["duration": duration, "frames": files])

default:
    fail("unknown command \(cmd)")
}
