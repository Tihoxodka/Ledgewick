// screen list                      visible windows of programs, front to back: [{id, app, x, y, w, h}]
// screen watch                     the same as a line on every change, while stdin is open
// screen front                     {app, busy}: the active program; busy: it is full screen, or a program other than
// ours uses the microphone
// screen daemon                    stays running: reads front/list commands from stdin, answers with JSON lines
// screen read <windows> <screen>   a screenshot from stdin -> [{app, text}], screen: [x, y, w, h]
// Needs no macOS permission: the app takes the screenshot, and window titles are not read.
import AppKit
import CoreAudio
import Vision

struct Window: Codable, Equatable { let id: Int; let app: String; let x, y, w, h: CGFloat
    var rect: CGRect { CGRect(x: x, y: y, width: w, height: h) } }
struct Front: Codable { let app: String; let busy: Bool }
struct FrontTitle: Codable { let app: String; let title: String }
struct Shown: Codable { let app: String; let text: String }

func visibleWindows() -> [Window] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let all = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    return all.compactMap { w in
        // Layer 0 is ordinary windows, without menus, the Dock and the character
        guard w[kCGWindowLayer as String] as? Int == 0, w[kCGWindowAlpha as String] as? Double ?? 1 > 0,
              let id = w[kCGWindowNumber as String] as? Int, let app = w[kCGWindowOwnerName as String] as? String,
              let bounds = w[kCGWindowBounds as String] as? NSDictionary,
              let r = CGRect(dictionaryRepresentation: bounds), r.width > 100, r.height > 100 else { return nil }
        return Window(id: id, app: app, x: r.minX, y: r.minY, w: r.width, h: r.height)
    }
}

/// The window covers the whole screen, the place of the menu bar included. On screens with a notch it starts below it.
/// shortcut: with a hidden Dock a merely zoomed window looks the same there; tell them apart if that gets in the way
func fullScreen() -> Bool {
    let windows = visibleWindows()
    return NSScreen.screens.contains { screen in
        guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID else { return false }
        var area = CGDisplayBounds(id)
        area.origin.y += screen.safeAreaInsets.top
        area.size.height -= screen.safeAreaInsets.top
        return windows.contains { $0.rect.contains(area) }
    }
}

func audio<T: BitwiseCopyable>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ empty: T) -> T {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var value = empty, size = UInt32(MemoryLayout<T>.size)
    return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr ? value : empty
}

/// A call: another program uses the microphone. Ours is opened by a child process of the app, just as this helper is
func othersListen() -> Bool {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal,
                                             mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return false }
    var processes = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) == noErr else { return false }
    return processes.contains {
        guard audio($0, kAudioProcessPropertyIsRunningInput, UInt32(0)) == 1 else { return false }
        let pid = audio($0, kAudioProcessPropertyPID, pid_t(0))
        var info = proc_bsdinfo()
        proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size))
        return pid != getppid() && info.pbi_ppid != UInt32(getppid())
    }
}

func recognize(_ image: CGImage) -> [(box: CGRect, text: String)] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["ru-RU", "en-US", "sv-SE"]
    request.usesLanguageCorrection = true
    try? VNImageRequestHandler(cgImage: image).perform([request])
    return (request.results ?? []).compactMap { line in
        guard let text = line.topCandidates(1).first?.string else { return nil }
        let b = line.boundingBox // the origin is at the bottom
        return (CGRect(x: b.minX, y: 1 - b.maxY, width: b.width, height: b.height), text)
    }
}

/// Lines get lost on a whole screen: every window is cut out and enlarged to two dots per pixel.
func enlarged(_ part: CGImage, _ scale: CGFloat) -> CGImage {
    if scale <= 1 { return part }
    let w = Int(CGFloat(part.width) * scale), h = Int(CGFloat(part.height) * scale)
    guard let g = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return part }
    g.interpolationQuality = .high
    g.draw(part, in: CGRect(x: 0, y: 0, width: w, height: h))
    return g.makeImage() ?? part
}

struct CropTask {
    let app: String
    let rect: CGRect
    let image: CGImage
    let coverRects: [CGRect]
}

func read(_ windows: [Window], _ screen: CGRect, _ image: CGImage) -> [Shown] {
    let pixels = CGFloat(image.width) / screen.width
    var tasks: [CropTask] = []
    for (i, window) in windows.enumerated() where tasks.count < 4 {
        let rect = window.rect.intersection(screen)
        if rect.isNull || rect.isEmpty { continue }
        let coverRects = windows[..<i].map(\.rect)
        let uncovered = { (p: CGPoint) in !coverRects.contains { $0.contains(p) } }
        let grid = (0..<100).map { CGPoint(x: rect.minX + rect.width * (CGFloat($0 % 10) + 0.5) / 10,
                                           y: rect.minY + rect.height * (CGFloat($0 / 10) + 0.5) / 10) }
        // Only an edge of the window is visible: it does not exist for the reader
        if grid.filter(uncovered).count < 15 { continue }
        let crop = CGRect(x: (rect.minX - screen.minX) * pixels, y: (rect.minY - screen.minY) * pixels,
                          width: rect.width * pixels, height: rect.height * pixels)
        guard let part = image.cropping(to: crop) else { continue }
        tasks.append(CropTask(app: window.app, rect: rect, image: part, coverRects: coverRects))
    }
    if tasks.isEmpty { return [] }
    var results = [Shown?](repeating: nil, count: tasks.count)
    let lock = NSLock()
    DispatchQueue.concurrentPerform(iterations: tasks.count) { idx in
        autoreleasepool {
            let task = tasks[idx]
            let lines = recognize(enlarged(task.image, 2 / pixels)).filter { line in
                let p = CGPoint(x: task.rect.minX + line.box.midX * task.rect.width,
                                y: task.rect.minY + line.box.midY * task.rect.height)
                return !task.coverRects.contains { $0.contains(p) }
            }
            // The indent shows where a line stands: in chats the user's messages are on the right, the others' on the
            // left
            let text = lines.map { String(repeating: " ", count: Int($0.box.minX * 40)) + $0.text }.joined(separator: "\n")
            lock.lock()
            results[idx] = Shown(app: task.app, text: text)
            lock.unlock()
        }
    }
    return results.compactMap { $0 }
}

func currentFront() -> Front {
    let app = NSWorkspace.shared.frontmostApplication
    // Our own menu or window is open: the user still works in the other program
    let ours = app?.processIdentifier == getppid()
    return Front(app: ours ? "" : app?.localizedName ?? "", busy: fullScreen() || othersListen())
}

/// The active app and the title of its front window (only for "Watch together", where Screen Recording is already
/// allowed and macOS gives kCGWindowName without asking for Automation).
func currentFrontTitle() -> FrontTitle {
    let app = NSWorkspace.shared.frontmostApplication
    let pid = app?.processIdentifier ?? 0
    if pid == 0 || pid == getppid() { return FrontTitle(app: "", title: "") }
    let appName = app?.localizedName ?? ""
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let all = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    var title = ""
    for w in all {
        guard w[kCGWindowLayer as String] as? Int == 0,
              let ownerPid = w[kCGWindowOwnerPID as String] as? pid_t, ownerPid == pid,
              let name = w[kCGWindowName as String] as? String else { continue }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            title = trimmed
            break
        }
    }
    return FrontTitle(app: appName, title: title)
}

func printJSON<T: Encodable>(_ value: T) { print(String(decoding: try! JSONEncoder().encode(value), as: UTF8.self)) }

func daemon() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    setvbuf(stdout, nil, _IOLBF, 0)
    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine() {
            let cmd = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if cmd.isEmpty { continue }
            DispatchQueue.main.sync {
                autoreleasepool {
                    if cmd == "front" {
                        printJSON(currentFront())
                    } else if cmd == "front-title" {
                        printJSON(currentFrontTitle())
                    } else if cmd == "list" {
                        printJSON(visibleWindows())
                    } else {
                        print("{}")
                    }
                }
            }
        }
        exit(0)
    }
    app.run()
    exit(0)
}

func watch() -> Never {
    setvbuf(stdout, nil, _IOLBF, 0)
    // The app has quit or switched watching off: stdin is closed, so exit
    FileHandle.standardInput.readabilityHandler = { if $0.availableData.isEmpty { exit(0) } }
    var last: [Window] = []
    var changed = Date()
    while true {
        let now = autoreleasepool { visibleWindows() }
        if now != last { printJSON(now); last = now; changed = Date() }
        // Often, but only while windows move
        usleep(Date().timeIntervalSince(changed) < 1 ? 8_000 : 80_000)
    }
}

let args = CommandLine.arguments
if args.count == 2, args[1] == "list" {
    printJSON(visibleWindows())
} else if args.count == 2, args[1] == "front" {
    printJSON(currentFront())
} else if args.count == 2, args[1] == "front-title" {
    printJSON(currentFrontTitle())
} else if args.count == 2, args[1] == "daemon" {
    daemon()
} else if args.count == 2, args[1] == "watch" {
    watch()
} else if args.count == 4, args[1] == "read",
          let windows = try? JSONDecoder().decode([Window].self, from: Data(args[2].utf8)),
          let s = try? JSONDecoder().decode([CGFloat].self, from: Data(args[3].utf8)), s.count == 4,
          let source = CGImageSourceCreateWithData(FileHandle.standardInput.readDataToEndOfFile() as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) {
    printJSON(read(windows, CGRect(x: s[0], y: s[1], width: s[2], height: s[3]), image))
} else {
    exit(2)
}
