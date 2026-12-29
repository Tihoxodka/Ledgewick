// audio_capture: the system sound of macOS and filtered frames through ScreenCaptureKit.
// Leaves out the sound and windows of the parent process (Ledgewick) and of call apps (Discord, FaceTime, Zoom, Teams,
// Skype, Webex).
// Updates SCContentFilter when a call app starts or quits.
//
// Arguments:
// [--display-id <CGDirectDisplayID>]
//
// Commands on stdin:
// shot <id> [width] [quality]   - take a fresh filtered frame
// EOF (stdin closed)            - normal exit
//
// Prints JSON lines to stdout:
// {"ready":true,"excluded":["Discord"]}
// {"excluded":["Discord"]}
// {"pcm16":"<base64>","rms":0.04,"durationSec":10.0,"image":"<jpeg-base64>"}
// {"silent":true,"rms":0.0001}
// {"shotId":"<id>","image":"<jpeg-base64>"}
// {"error":"permission"|"failed","detail":"..."}

import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

let TARGET_RATE: Double = 16_000
let MIN_CHUNK_SECONDS: Double = 6.5
let MAX_CHUNK_SECONDS: Double = 10.0
let MIN_CHUNK_SAMPLES = Int(TARGET_RATE * MIN_CHUNK_SECONDS)
let MAX_CHUNK_SAMPLES = Int(TARGET_RATE * MAX_CHUNK_SECONDS)
let PAUSE_WINDOW_SAMPLES = Int(TARGET_RATE * 0.16) // 160 ms of silence to cut cleanly between phrases
let OVERLAP_SAMPLES = Int(TARGET_RATE * 0.4)       // 0.4 s of overlap when a chunk is cut at 10 s
let PAUSE_RMS: Float = 0.008
let SILENCE_RMS: Float = 0.0025
let WATCH_SHOT_WIDTH = 1152
let WATCH_SHOT_QUALITY: CGFloat = 0.68
let EPISODE_FRAME_INTERVAL_S: TimeInterval = 2.5
let EPISODE_FRAME_MAX_COUNT = 3
let EPISODE_FRAME_MAX_AGE_S: TimeInterval = 11.0

let EXCLUDED_BUNDLES: [String] = [
    "com.hnc.discord",
    "com.hnc.discordptb",
    "com.hnc.discordcanary",
    "dev.vencord.vesktop",
    "com.legcord.legcord",
    "com.armcord.armcord",
    "com.apple.facetime",
    "us.zoom.xos",
    "com.microsoft.teams",
    "com.microsoft.teams2",
    "com.skype.skype",
    "com.cisco.webexmeetingsapp",
    "cisco-systems.spark",
]

let EXCLUDED_APP_NAMES: Set<String> = [
    "discord",
    "discord ptb",
    "discord canary",
    "vesktop",
    "legcord",
    "armcord",
    "facetime",
    "zoom.us",
    "zoom workplace",
    "microsoft teams",
    "microsoft teams (work or school)",
    "skype",
    "webex",
]

func isExcludedCallApp(bundleId: String?, appName: String?) -> Bool {
    if let raw = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty {
        for b in EXCLUDED_BUNDLES {
            if raw == b || raw.hasPrefix(b + ".") { return true }
        }
    }
    if let rawName = appName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !rawName.isEmpty {
        if EXCLUDED_APP_NAMES.contains(rawName) { return true }
        if rawName.hasPrefix("discord ") || rawName.hasPrefix("microsoft teams ") { return true }
    }
    return false
}

func runningExcludedCallPids() -> Set<pid_t> {
    var pids = Set<pid_t>()
    for app in NSWorkspace.shared.runningApplications {
        if isExcludedCallApp(bundleId: app.bundleIdentifier, appName: app.localizedName) {
            pids.insert(app.processIdentifier)
        }
    }
    return pids
}

func encodeJpeg(_ image: CGImage, quality: CGFloat) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(
        data as CFMutableData,
        UTType.jpeg.identifier as CFString,
        1,
        nil
    ) else { return nil }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, image, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
}

let emitLock = NSLock()
func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let str = String(data: data, encoding: .utf8) else { return }
    emitLock.lock()
    print(str)
    fflush(stdout)
    emitLock.unlock()
}

final class AudioCollector: NSObject, SCStreamOutput, SCStreamDelegate {
    private let lock = NSLock()
    private var buffer: [Float] = []
    private var stream: SCStream?
    private var currentDisplay: SCDisplay?
    private var currentFilter: SCContentFilter?
    private var lastExcludedCallPids = Set<pid_t>()
    private var lastExcludedNames: [String] = []
    private var refreshing = false
    private var refreshPending = false
    private var loggedFormat = false
    private var stopping = false
    private let preferredDisplayId: CGDirectDisplayID?
    private let parentPid: pid_t = getppid()
    private var observers: [NSObjectProtocol] = []
    private var recentFrames: [(at: TimeInterval, image: String)] = []
    private var lastSoundAt: TimeInterval = 0
    private var frameTimer: DispatchSourceTimer?
    private var capturingEpisodeFrame = false

    init(preferredDisplayId: CGDirectDisplayID?) {
        self.preferredDisplayId = preferredDisplayId
        super.init()
        buffer.reserveCapacity(MAX_CHUNK_SAMPLES + 16384)
    }

    private func pickDisplay(_ displays: [SCDisplay]) -> SCDisplay? {
        if let wanted = preferredDisplayId, let matched = displays.first(where: { $0.displayID == wanted }) {
            return matched
        }
        return displays.first
    }

    private func buildFilter(content: SCShareableContent) -> (display: SCDisplay, filter: SCContentFilter, excludedNames: [String], callPids: Set<pid_t>)? {
        guard let display = pickDisplay(content.displays) else { return nil }
        var excludedApps: [SCRunningApplication] = []
        var excludedNames: [String] = []
        var callPids = Set<pid_t>()
        for app in content.applications {
            if app.processID == parentPid {
                excludedApps.append(app)
                continue
            }
            if isExcludedCallApp(bundleId: app.bundleIdentifier, appName: app.applicationName) {
                excludedApps.append(app)
                callPids.insert(app.processID)
                let label = app.applicationName.isEmpty ? app.bundleIdentifier : app.applicationName
                if !label.isEmpty && !excludedNames.contains(label) {
                    excludedNames.append(label)
                }
            }
        }
        excludedNames.sort()
        let filter = SCContentFilter(
            display: display,
            excludingApplications: excludedApps,
            exceptingWindows: []
        )
        return (display, filter, excludedNames, callPids)
    }

    private func installWorkspaceObservers() {
        let nc = NSWorkspace.shared.notificationCenter
        let onChange: (Notification, Bool) -> Void = { [weak self] note, launched in
            guard let self else { return }
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if let app, !isExcludedCallApp(bundleId: app.bundleIdentifier, appName: app.localizedName) {
                return
            }
            let delay: TimeInterval = launched ? 0.45 : 0.15
            self.scheduleRefresh(after: delay, force: true)
            if launched {
                // Check again a little later: Electron apps (Discord) start their Audio/Renderer Helper with a delay
                self.scheduleRefresh(after: 2.0, force: true)
            }
        }
        observers.append(nc.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { note in
            onChange(note, true)
        })
        observers.append(nc.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { note in
            onChange(note, false)
        })
    }

    private func scheduleRefresh(after delay: TimeInterval, force: Bool) {
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            Task { await self.refreshFilterIfNeeded(force: force) }
        }
    }

    private func refreshFilterIfNeeded(force: Bool) async {
        let workspacePids = runningExcludedCallPids()
        let activeStream: SCStream? = lock.withLock {
            if stopping || stream == nil { return nil }
            if !force && workspacePids == lastExcludedCallPids { return nil }
            if refreshing {
                refreshPending = true
                return nil
            }
            refreshing = true
            return stream
        }
        guard let activeStream else { return }

        defer {
            let runAgain: Bool = lock.withLock {
                refreshing = false
                if refreshPending && !stopping {
                    refreshPending = false
                    return true
                }
                return false
            }
            if runAgain {
                Task { await self.refreshFilterIfNeeded(force: true) }
            }
        }

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let built = buildFilter(content: content) else { return }
            try await activeStream.updateContentFilter(built.filter)

            let mergedPids = built.callPids.union(runningExcludedCallPids())
            let namesChanged: Bool = lock.withLock {
                currentDisplay = built.display
                currentFilter = built.filter
                lastExcludedCallPids = mergedPids
                if lastExcludedNames != built.excludedNames {
                    lastExcludedNames = built.excludedNames
                    return true
                }
                return false
            }

            if namesChanged {
                emit(["excluded": built.excludedNames])
            }
        } catch {
            // On a temporary WindowServer error the previous filter stays
        }
    }

    func start() {
        installWorkspaceObservers()
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let built = buildFilter(content: content) else {
                    emit(["error": "failed", "detail": "There is no screen to capture the sound from"])
                    exit(1)
                }

                let cfg = SCStreamConfiguration()
                cfg.capturesAudio = true
                cfg.excludesCurrentProcessAudio = true
                // Native 48 kHz stereo for ScreenCaptureKit (at 16 kHz CoreMedia often returns broken buffers)
                cfg.sampleRate = 48_000
                cfg.channelCount = 2
                // A minimal video stream and an empty .screen handler, so that SCStream does not print "Dropping frame"
                cfg.width = 2
                cfg.height = 2
                cfg.minimumFrameInterval = CMTime(value: 5, timescale: 1)
                cfg.queueDepth = 2

                let s = SCStream(filter: built.filter, configuration: cfg, delegate: self)
                let audioQueue = DispatchQueue(label: "ledgewick.audio.capture", qos: .utility)
                let screenQueue = DispatchQueue(label: "ledgewick.screen.noop", qos: .background)
                try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
                try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: screenQueue)
                try await s.startCapture()

                let initialPids = built.callPids.union(runningExcludedCallPids())
                lock.withLock {
                    self.stream = s
                    self.currentDisplay = built.display
                    self.currentFilter = built.filter
                    self.lastExcludedCallPids = initialPids
                    self.lastExcludedNames = built.excludedNames
                }

                emit(["ready": true, "excluded": built.excludedNames])
                self.startEpisodeFrameTimer()
            } catch {
                let desc = error.localizedDescription
                let isPerm = desc.lowercased().contains("permission") || desc.lowercased().contains("declined") || desc.lowercased().contains("tcc")
                emit(["error": isPerm ? "permission" : "failed", "detail": desc])
                exit(1)
            }
        }
    }

    private func captureFilteredJpegBase64(width: Int, quality: CGFloat) async -> String? {
        await refreshFilterIfNeeded(force: false)
        let snapshot: (SCContentFilter, SCDisplay)? = lock.withLock {
            guard !stopping, let f = currentFilter, let d = currentDisplay else { return nil }
            return (f, d)
        }
        guard let (filter, display) = snapshot else { return nil }

        if #available(macOS 14.0, *) {
            let shotCfg = SCStreamConfiguration()
            let targetWidth = max(64, width)
            let targetHeight = max(64, Int((Double(targetWidth) * Double(display.height) / Double(max(1, display.width))).rounded()))
            shotCfg.width = targetWidth
            shotCfg.height = targetHeight
            shotCfg.showsCursor = false
            do {
                let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: shotCfg)
                guard let jpeg = encodeJpeg(cgImage, quality: quality) else { return nil }
                return jpeg.base64EncodedString()
            } catch {
                return nil
            }
        }
        return nil
    }

    func captureOnDemand(shotId: String, width: Int, quality: CGFloat) {
        Task {
            let image = await self.captureFilteredJpegBase64(width: width, quality: quality)
            var payload: [String: Any] = ["shotId": shotId]
            if let image { payload["image"] = image }
            emit(payload)
        }
    }

    private func startEpisodeFrameTimer() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + EPISODE_FRAME_INTERVAL_S, repeating: EPISODE_FRAME_INTERVAL_S)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let now = Date().timeIntervalSinceReferenceDate
            let shouldCapture: Bool = self.lock.withLock {
                if self.stopping || self.capturingEpisodeFrame { return false }
                // No needless screenshots on pause or in silence
                if now - self.lastSoundAt > 4.5 { return false }
                self.capturingEpisodeFrame = true
                return true
            }
            guard shouldCapture else { return }
            Task {
                defer { self.lock.withLock { self.capturingEpisodeFrame = false } }
                guard let b64 = await self.captureFilteredJpegBase64(width: WATCH_SHOT_WIDTH, quality: WATCH_SHOT_QUALITY) else { return }
                let capturedAt = Date().timeIntervalSinceReferenceDate
                self.lock.withLock {
                    if self.stopping { return }
                    self.recentFrames.append((at: capturedAt, image: b64))
                    self.recentFrames = self.recentFrames.filter { capturedAt - $0.at <= EPISODE_FRAME_MAX_AGE_S }
                    if self.recentFrames.count > EPISODE_FRAME_MAX_COUNT {
                        self.recentFrames.removeFirst(self.recentFrames.count - EPISODE_FRAME_MAX_COUNT)
                    }
                }
            }
        }
        lock.withLock {
            self.frameTimer?.cancel()
            self.frameTimer = timer
        }
        timer.resume()
    }

    func stopAndExit() {
        lock.lock()
        if stopping {
            lock.unlock()
            return
        }
        stopping = true
        let s = stream
        stream = nil
        let t = frameTimer
        frameTimer = nil
        recentFrames.removeAll()
        lock.unlock()
        t?.cancel()

        for obs in observers {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
        observers.removeAll()

        if let s {
            Task {
                try? await s.stopCapture()
                exit(0)
            }
        } else {
            exit(0)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emit(["error": "failed", "detail": error.localizedDescription])
        exit(1)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid, sampleBuffer.numSamples > 0 else { return }
        guard let desc = sampleBuffer.formatDescription,
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(desc) else { return }
        let asbd = asbdPtr.pointee
        let numFrames = sampleBuffer.numSamples
        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let srcRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 48_000.0

        var mono = [Float](repeating: 0, count: numFrames)
        var extracted = false

        do {
            try sampleBuffer.withAudioBufferList { abl, _ in
                let bufCount = abl.count
                guard bufCount > 0 else { return }
                if isFloat {
                    if isNonInterleaved {
                        let chCount = min(bufCount, channels)
                        for ch in 0..<chCount {
                            guard let mData = abl[ch].mData else { continue }
                            let n = min(numFrames, Int(abl[ch].mDataByteSize) / MemoryLayout<Float>.size)
                            let ptr = mData.assumingMemoryBound(to: Float.self)
                            for i in 0..<n { mono[i] += ptr[i] / Float(chCount) }
                        }
                        extracted = true
                    } else if let mData = abl[0].mData {
                        let totalFloats = Int(abl[0].mDataByteSize) / MemoryLayout<Float>.size
                        let frames = min(numFrames, totalFloats / channels)
                        let ptr = mData.assumingMemoryBound(to: Float.self)
                        for i in 0..<frames {
                            var sum: Float = 0
                            for ch in 0..<channels { sum += ptr[i * channels + ch] }
                            mono[i] = sum / Float(channels)
                        }
                        extracted = true
                    }
                } else if let mData = abl[0].mData {
                    let totalSamples = Int(abl[0].mDataByteSize) / MemoryLayout<Int16>.size
                    let frames = min(numFrames, totalSamples / channels)
                    let ptr = mData.assumingMemoryBound(to: Int16.self)
                    for i in 0..<frames {
                        var sum: Float = 0
                        for ch in 0..<channels { sum += Float(ptr[i * channels + ch]) / 32768.0 }
                        mono[i] = sum / Float(channels)
                    }
                    extracted = true
                }
            }
        } catch {
            // Fallback: read through CMBlockBuffer directly if the sampleBuffer gave no ABL
            if let dataBuf = sampleBuffer.dataBuffer {
                var length = 0
                var dataPtr: UnsafeMutablePointer<Int8>?
                if CMBlockBufferGetDataPointer(dataBuf, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &dataPtr) == kCMBlockBufferNoErr,
                   let dataPtr, length >= MemoryLayout<Float>.size {
                    let floatCount = length / MemoryLayout<Float>.size
                    let ptr = UnsafeRawPointer(dataPtr).assumingMemoryBound(to: Float.self)
                    if isNonInterleaved && channels > 1 && floatCount >= numFrames * channels {
                        for i in 0..<numFrames {
                            var sum: Float = 0
                            for ch in 0..<channels { sum += ptr[ch * numFrames + i] }
                            mono[i] = sum / Float(channels)
                        }
                    } else {
                        let frames = min(numFrames, floatCount / channels)
                        for i in 0..<frames {
                            var sum: Float = 0
                            for ch in 0..<channels { sum += ptr[i * channels + ch] }
                            mono[i] = sum / Float(channels)
                        }
                    }
                    extracted = true
                }
            }
        }

        guard extracted else { return }

        if !loggedFormat {
            loggedFormat = true
            emit(["format": ["rate": srcRate, "channels": channels, "float": isFloat, "nonInterleaved": isNonInterleaved]])
        }

        // Resampling: 48 kHz to 16 kHz by averaging three samples, other rates by linear interpolation
        let samples16k: [Float]
        if abs(srcRate - TARGET_RATE) < 1.0 {
            samples16k = mono
        } else if abs(srcRate - 48_000.0) < 1.0 {
            let outCount = mono.count / 3
            var out = [Float](repeating: 0, count: outCount)
            for i in 0..<outCount {
                let b = i * 3
                out[i] = (mono[b] + mono[b + 1] + mono[b + 2]) / 3.0
            }
            samples16k = out
        } else {
            let ratio = srcRate / TARGET_RATE
            let outCount = max(1, Int(Double(mono.count) / ratio))
            var out = [Float](repeating: 0, count: outCount)
            for i in 0..<outCount {
                let pos = Double(i) * ratio
                let idx = Int(pos)
                let frac = Float(pos - Double(idx))
                let a = mono[min(idx, mono.count - 1)]
                let b = mono[min(idx + 1, mono.count - 1)]
                out[i] = a + (b - a) * frac
            }
            samples16k = out
        }

        var sumBufSq: Double = 0
        for s in samples16k { sumBufSq += Double(s) * Double(s) }
        let bufRms = Float(sqrt(sumBufSq / Double(max(1, samples16k.count))))

        var readyChunk: [Float]? = nil
        lock.lock()
        if bufRms >= SILENCE_RMS {
            lastSoundAt = Date().timeIntervalSinceReferenceDate
        }
        buffer.append(contentsOf: samples16k)
        if buffer.count >= MIN_CHUNK_SAMPLES {
            let tailStart = buffer.count - PAUSE_WINDOW_SAMPLES
            var tailSq: Double = 0
            for i in tailStart..<buffer.count {
                let s = Double(buffer[i])
                tailSq += s * s
            }
            let tailRms = Float(sqrt(tailSq / Double(PAUSE_WINDOW_SAMPLES)))
            if tailRms < PAUSE_RMS {
                readyChunk = buffer
                buffer = []
                buffer.reserveCapacity(MAX_CHUNK_SAMPLES + 16384)
            } else if buffer.count >= MAX_CHUNK_SAMPLES {
                readyChunk = Array(buffer.prefix(MAX_CHUNK_SAMPLES))
                let keep = min(OVERLAP_SAMPLES, MAX_CHUNK_SAMPLES)
                buffer.removeFirst(MAX_CHUNK_SAMPLES - keep)
            }
        }
        lock.unlock()

        if let chunk = readyChunk {
            flushChunk(chunk)
        }
    }

    private func flushChunk(_ chunk: [Float]) {
        var sumSq: Double = 0
        for s in chunk { sumSq += Double(s) * Double(s) }
        let rms = Float(sqrt(sumSq / Double(max(1, chunk.count))))
        if rms < SILENCE_RMS {
            lock.withLock { recentFrames.removeAll() }
            emit(["silent": true, "rms": Double(rms)])
            return
        }

        var pcm16 = [Int16](repeating: 0, count: chunk.count)
        for i in 0..<chunk.count {
            let clamped = max(-1.0 as Float, min(1.0 as Float, chunk[i]))
            pcm16[i] = clamped < 0 ? Int16(clamped * 32768.0) : Int16(clamped * 32767.0)
        }
        let data = pcm16.withUnsafeBufferPointer { Data(buffer: $0) }
        let pcmBase64 = data.base64EncodedString()
        let durationSec = Double(chunk.count) / TARGET_RATE

        Task {
            let image = await self.captureFilteredJpegBase64(width: WATCH_SHOT_WIDTH, quality: WATCH_SHOT_QUALITY)
            let now = Date().timeIntervalSinceReferenceDate
            let episodeFrames: [[String: Any]] = lock.withLock {
                if stopping { return [] }
                if let image {
                    // Add a fresh frame if the last one is at least 0.8 s old
                    if let last = recentFrames.last, now - last.at < 0.8 {
                        recentFrames[recentFrames.count - 1] = (at: now, image: image)
                    } else {
                        recentFrames.append((at: now, image: image))
                    }
                }
                recentFrames = recentFrames.filter { now - $0.at <= EPISODE_FRAME_MAX_AGE_S }
                if recentFrames.count > EPISODE_FRAME_MAX_COUNT {
                    recentFrames.removeFirst(recentFrames.count - EPISODE_FRAME_MAX_COUNT)
                }
                return recentFrames.map { f in
                    ["dtSec": ((max(0.0, now - f.at)) * 10.0).rounded() / 10.0, "image": f.image]
                }
            }
            if lock.withLock({ stopping }) { return }

            var payload: [String: Any] = [
                "pcm16": pcmBase64,
                "rms": Double(rms),
                "durationSec": durationSec,
            ]
            if let image { payload["image"] = image }
            if !episodeFrames.isEmpty { payload["frames"] = episodeFrames }
            emit(payload)
        }
    }
}

var preferredDisplayId: CGDirectDisplayID? = nil
let cliArgs = CommandLine.arguments
if let idx = cliArgs.firstIndex(of: "--display-id"), idx + 1 < cliArgs.count,
   let parsed = UInt32(cliArgs[idx + 1]) {
    preferredDisplayId = CGDirectDisplayID(parsed)
}

setvbuf(stdout, nil, _IOLBF, 0)
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let collector = AudioCollector(preferredDisplayId: preferredDisplayId)

// Read commands from stdin; Electron closes stdin to stop the helper
DispatchQueue.global(qos: .utility).async {
    while let line = readLine() {
        let parts = line.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ")
        guard parts.count >= 2, parts[0] == "shot" else { continue }
        let id = String(parts[1])
        let width = parts.count >= 3 ? (Int(parts[2]) ?? WATCH_SHOT_WIDTH) : WATCH_SHOT_WIDTH
        let quality = parts.count >= 4 ? CGFloat(Double(parts[3]) ?? Double(WATCH_SHOT_QUALITY)) : WATCH_SHOT_QUALITY
        collector.captureOnDemand(shotId: id, width: width, quality: quality)
    }
    collector.stopAndExit()
}

collector.start()
app.run()
