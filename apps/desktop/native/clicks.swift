// Prints the coordinates of mouse clicks ("x y" from the top left corner of the screen).
// Needs no macOS permission: those are only for watching the keyboard.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
setvbuf(stdout, nil, _IOLBF, 0)

NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { event in
    if let p = event.cgEvent?.location { print(Int(p.x), Int(p.y)) }
}

// The app has quit or switched watching off: stdin is closed, so exit
FileHandle.standardInput.readabilityHandler = { if $0.availableData.isEmpty { exit(0) } }
app.run()
