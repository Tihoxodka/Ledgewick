// mac_tools: one native helper for the Mac tools (EventKit, Messages SQLite, PDFKit, AXUIElement).
// Takes one JSON request on stdin: {"cmd": "...", "args": {...}}
// Prints a JSON answer to stdout: {"ok": true, "data": ...} or {"ok": false, "code": "...", "values": {...}, "permission": "..."}

import AppKit
import Contacts
import ApplicationServices
import EventKit
import Foundation
import PDFKit
import SQLite3

// --- JSON in and out ---

/// The code of an error: its words are in the app, "error.<code>" in packs/languages/<id>/app.json
func fail(_ code: String, _ values: [String: Any] = [:], permission: String? = nil) -> Never {
    var payload: [String: Any] = ["ok": false, "code": code, "values": values]
    if let permission { payload["permission"] = permission }
    printDict(payload)
    exit(0)
}

func succeed(_ data: Any) -> Never {
    printDict(["ok": true, "data": data])
    exit(0)
}

func printDict(_ obj: Any) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let str = String(data: data, encoding: .utf8) else {
        print("{\"ok\":false,\"code\":\"no-answer-json\"}")
        return
    }
    print(str)
}

// --- Dates ---

let isoFormatterFull: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    f.timeZone = TimeZone.current
    return f
}()

func formatISO(_ date: Date?) -> String? {
    guard let date else { return nil }
    return isoFormatterFull.string(from: date)
}

func parseDate(_ raw: String?) -> (date: Date, hasTime: Bool)? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = iso.date(from: s) { return (d, true) }
    iso.formatOptions = [.withInternetDateTime]
    if let d = iso.date(from: s) { return (d, true) }

    let formats: [(String, Bool)] = [
        ("yyyy-MM-dd'T'HH:mm:ss", true),
        ("yyyy-MM-dd'T'HH:mm", true),
        ("yyyy-MM-dd HH:mm:ss", true),
        ("yyyy-MM-dd HH:mm", true),
        ("yyyy-MM-dd", false),
    ]
    let df = DateFormatter()
    df.locale = Locale(identifier: "en_US_POSIX")
    df.timeZone = TimeZone.current
    for (fmt, hasTime) in formats {
        df.dateFormat = fmt
        if let d = df.date(from: s) { return (d, hasTime) }
    }
    return nil
}

// --- Permissions: status and requests ---

func reminderAuthStatus() -> String {
    let s = EKEventStore.authorizationStatus(for: .reminder)
    if #available(macOS 14.0, *) {
        if s == .fullAccess { return "granted" }
    }
    switch s {
    case .authorized: return "granted"
    case .notDetermined: return "not_determined"
    default: return "denied"
    }
}

func calendarAuthStatus() -> String {
    let s = EKEventStore.authorizationStatus(for: .event)
    if #available(macOS 14.0, *) {
        if s == .fullAccess { return "granted" }
    }
    switch s {
    case .authorized: return "granted"
    case .notDetermined: return "not_determined"
    default: return "denied"
    }
}

func canReadMessagesDB() -> Bool {
    let dbPath = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Messages/chat.db")
    var db: OpaquePointer?
    let rc = sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil)
    if let db { sqlite3_close(db) }
    return rc == SQLITE_OK
}

func ensureReminderAccess(_ store: EKEventStore) -> Bool {
    let status = reminderAuthStatus()
    if status == "granted" { return true }
    if status == "denied" { return false }
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    if #available(macOS 14.0, *) {
        store.requestFullAccessToReminders { ok, _ in
            granted = ok
            sem.signal()
        }
    } else {
        store.requestAccess(to: .reminder) { ok, _ in
            granted = ok
            sem.signal()
        }
    }
    _ = sem.wait(timeout: .now() + 30)
    return granted
}

func ensureCalendarAccess(_ store: EKEventStore) -> Bool {
    let status = calendarAuthStatus()
    if status == "granted" { return true }
    if status == "denied" { return false }
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    if #available(macOS 14.0, *) {
        store.requestFullAccessToEvents { ok, _ in
            granted = ok
            sem.signal()
        }
    } else {
        store.requestAccess(to: .event) { ok, _ in
            granted = ok
            sem.signal()
        }
    }
    _ = sem.wait(timeout: .now() + 30)
    return granted
}

func contactsAuthStatus() -> String {
    switch CNContactStore.authorizationStatus(for: .contacts) {
    case .authorized: return "granted"
    case .notDetermined: return "not_determined"
    default: return "denied"
    }
}

func cmdPermissionsStatus() -> Never {
    succeed([
        "contacts": contactsAuthStatus(),
        "reminders": reminderAuthStatus(),
        "calendar": calendarAuthStatus(),
        "accessibility": AXIsProcessTrusted(),
        "full_disk_access": canReadMessagesDB(),
    ])
}

func cmdRequestPermission(_ args: [String: Any]) -> Never {
    let target = (args["target"] as? String ?? "").lowercased()
    let store = EKEventStore()
    switch target {
    case "reminders":
        let ok = ensureReminderAccess(store)
        succeed(["target": "reminders", "granted": ok, "status": reminderAuthStatus()])
    case "calendar":
        let ok = ensureCalendarAccess(store)
        succeed(["target": "calendar", "granted": ok, "status": calendarAuthStatus()])
    case "accessibility":
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        let ok = AXIsProcessTrustedWithOptions(opts)
        succeed(["target": "accessibility", "granted": ok])
    case "contacts":
        if contactsAuthStatus() == "not_determined" {
            let sem = DispatchSemaphore(value: 0)
            CNContactStore().requestAccess(for: .contacts) { _, _ in sem.signal() }
            _ = sem.wait(timeout: .now() + 30)
        }
        succeed(["target": "contacts", "granted": contactsAuthStatus() == "granted", "status": contactsAuthStatus()])
    default:
        fail("unknown-permission", ["target": target])
    }
}

// --- Reminders (EventKit) ---

func createReminderListViaAppleScript(_ name: String) -> Bool {
    let escaped = name
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
    let script = "tell application \"Reminders\" to make new list with properties {name:\"\(escaped)\"}"
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    proc.arguments = ["-e", script]
    proc.standardOutput = Pipe()
    proc.standardError = Pipe()
    do {
        try proc.run()
        proc.waitUntilExit()
        return proc.terminationStatus == 0
    } catch {
        return false
    }
}

func findOrCreateReminderList(_ store: EKEventStore, name: String) -> (calendar: EKCalendar, created: Bool) {
    if let existing = store.calendars(for: .reminder).first(where: {
        $0.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
    }) {
        return (existing, false)
    }

    let cal = EKCalendar(for: .reminder, eventStore: store)
    cal.title = name
    if let defaultSource = store.defaultCalendarForNewReminders()?.source {
        cal.source = defaultSource
    } else if let source = store.sources.first(where: { $0.sourceType == .calDAV || $0.sourceType == .local }) {
        cal.source = source
    } else if let source = store.sources.first {
        cal.source = source
    } else {
        fail("no-reminders-account", ["list": name])
    }
    do {
        try store.saveCalendar(cal, commit: true)
        return (cal, true)
    } catch let ekErr {
        // Fall back to AppleScript if EventKit could not create a list in the iCloud account
        if createReminderListViaAppleScript(name) {
            store.refreshSourcesIfNecessary()
            usleep(250_000)
            if let createdCal = store.calendars(for: .reminder).first(where: {
                $0.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
            }) {
                return (createdCal, true)
            }
        }
        fail("reminder-list-not-created", ["list": name, "error": ekErr.localizedDescription])
    }
}

func cmdRemindersCreateList(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureReminderAccess(store) else {
        fail("reminders-closed", permission: "reminders")
    }
    let targetList = (args["list"] as? String ?? args["name"] as? String ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !targetList.isEmpty else { fail("no-list-name") }
    let result = findOrCreateReminderList(store, name: targetList)
    succeed([
        "list": result.calendar.title,
        "created": result.created,
        "alreadyExisted": !result.created,
    ])
}

func cmdRemindersList(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureReminderAccess(store) else {
        fail("reminders-closed", permission: "reminders")
    }
    let listName = (args["list"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let includeCompleted = args["includeCompleted"] as? Bool ?? false
    let limit = max(1, min(args["limit"] as? Int ?? 30, 100))

    var calendars: [EKCalendar]? = nil
    if !listName.isEmpty {
        let matched = store.calendars(for: .reminder).filter {
            $0.title.compare(listName, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
        }
        if matched.isEmpty {
            let names = store.calendars(for: .reminder).map(\.title)
            succeed(["list": listName, "items": [], "availableLists": names])
        }
        calendars = matched
    }

    let predicate = includeCompleted
        ? store.predicateForReminders(in: calendars)
        : store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: calendars)

    let sem = DispatchSemaphore(value: 0)
    var fetched: [EKReminder] = []
    store.fetchReminders(matching: predicate) { items in
        fetched = items ?? []
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 15)

    let sorted = fetched.sorted { a, b in
        let da = a.dueDateComponents?.date ?? Date.distantFuture
        let db = b.dueDateComponents?.date ?? Date.distantFuture
        if da != db { return da < db }
        return (a.creationDate ?? Date.distantPast) > (b.creationDate ?? Date.distantPast)
    }

    let items: [[String: Any]] = sorted.prefix(limit).map { r in
        var d: [String: Any] = [
            "id": r.calendarItemIdentifier,
            "title": r.title ?? "",
            "list": r.calendar?.title ?? "",
            "completed": r.isCompleted,
            "priority": r.priority,
        ]
        if let notes = r.notes, !notes.isEmpty { d["notes"] = String(notes.prefix(300)) }
        if let due = r.dueDateComponents?.date, let iso = formatISO(due) { d["due"] = iso }
        return d
    }

    let allLists = store.calendars(for: .reminder).map(\.title)
    succeed(["items": items, "total": fetched.count, "availableLists": allLists])
}

func cmdRemindersAdd(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureReminderAccess(store) else {
        fail("reminders-closed", permission: "reminders")
    }
    var titles: [String] = []
    if let arr = args["titles"] as? [Any] {
        for item in arr {
            if let s = item as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { titles.append(t) }
            }
        }
    }
    if let single = (args["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !single.isEmpty {
        if !titles.contains(single) { titles.insert(single, at: 0) }
    }
    guard !titles.isEmpty else {
        fail("no-reminder-text")
    }
    let targetList = (args["list"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !targetList.isEmpty else { fail("no-list-name") }

    let listRes = findOrCreateReminderList(store, name: targetList)
    let cal = listRes.calendar

    let notes = (args["notes"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let prio = (args["priority"] as? Int).map { max(0, min($0, 9)) }
    let dueParsed = (args["due"] as? String).flatMap { parseDate($0) }

    var savedItems: [[String: Any]] = []
    do {
        for title in titles {
            let reminder = EKReminder(eventStore: store)
            reminder.calendar = cal
            reminder.title = title
            if let notes, !notes.isEmpty { reminder.notes = notes }
            if let prio { reminder.priority = prio }
            if let parsed = dueParsed {
                let comps: Set<Calendar.Component> = parsed.hasTime
                    ? [.year, .month, .day, .hour, .minute]
                    : [.year, .month, .day]
                reminder.dueDateComponents = Calendar.current.dateComponents(comps, from: parsed.date)
                if parsed.hasTime {
                    reminder.addAlarm(EKAlarm(absoluteDate: parsed.date))
                }
            }
            try store.save(reminder, commit: false)
            var item: [String: Any] = [
                "id": reminder.calendarItemIdentifier,
                "title": reminder.title ?? title,
                "list": cal.title,
            ]
            if let due = reminder.dueDateComponents?.date, let iso = formatISO(due) { item["due"] = iso }
            savedItems.append(item)
        }
        try store.commit()
        if savedItems.count == 1 {
            var res = savedItems[0]
            res["listCreated"] = listRes.created
            succeed(res)
        } else {
            succeed([
                "list": cal.title,
                "listCreated": listRes.created,
                "count": savedItems.count,
                "items": savedItems,
            ])
        }
    } catch {
        fail("reminder-not-saved", ["error": error.localizedDescription])
    }
}

func cmdRemindersComplete(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureReminderAccess(store) else {
        fail("reminders-closed.short", permission: "reminders")
    }
    let id = (args["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let titleQuery = (args["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if id.isEmpty && titleQuery.isEmpty {
        fail("no-reminder")
    }

    let listName = (args["list"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    var calendars: [EKCalendar]? = nil
    if !listName.isEmpty {
        let matched = store.calendars(for: .reminder).filter {
            $0.title.compare(listName, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
        }
        if !matched.isEmpty { calendars = matched }
    }

    let pred = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: calendars)
    let sem = DispatchSemaphore(value: 0)
    var fetched: [EKReminder] = []
    store.fetchReminders(matching: pred) { items in
        fetched = items ?? []
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 15)

    let target: EKReminder?
    if !id.isEmpty {
        target = fetched.first { $0.calendarItemIdentifier == id }
    } else {
        let q = titleQuery.lowercased()
        target = fetched.first { ($0.title ?? "").lowercased() == q }
            ?? fetched.first { ($0.title ?? "").lowercased().contains(q) }
    }

    guard let reminder = target else {
        fail("reminder-not-found")
    }
    reminder.isCompleted = true
    do {
        try store.save(reminder, commit: true)
        succeed([
            "id": reminder.calendarItemIdentifier,
            "title": reminder.title ?? "",
            "list": reminder.calendar?.title ?? "",
            "completed": true,
        ])
    } catch {
        fail("reminder-not-ticked.why", ["error": error.localizedDescription])
    }
}

// --- Calendar (EventKit) ---

func cmdCalendarList(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureCalendarAccess(store) else {
        fail("calendar-closed", permission: "calendar")
    }
    let cal = Calendar.current
    let now = Date()
    let startOfToday = cal.startOfDay(for: now)
    let startDate: Date = {
        if let parsed = parseDate(args["from"] as? String) {
            return parsed.hasTime ? parsed.date : cal.startOfDay(for: parsed.date)
        }
        return startOfToday
    }()
    let endDate: Date = {
        if let parsed = parseDate(args["to"] as? String) {
            if parsed.hasTime { return parsed.date }
            return cal.date(byAdding: DateComponents(day: 1, second: -1), to: cal.startOfDay(for: parsed.date)) ?? parsed.date
        }
        let days = max(1, min(args["days"] as? Int ?? 7, 90))
        return cal.date(byAdding: .day, value: days, to: startDate) ?? startDate.addingTimeInterval(7 * 86400)
    }()
    let limit = max(1, min(args["limit"] as? Int ?? 40, 120))

    let pred = store.predicateForEvents(withStart: startDate, end: endDate, calendars: nil)
    let events = store.events(matching: pred).sorted { $0.startDate < $1.startDate }

    let items: [[String: Any]] = events.prefix(limit).map { ev in
        var d: [String: Any] = [
            "id": ev.eventIdentifier ?? "",
            "title": ev.title ?? "",
            "start": formatISO(ev.startDate) ?? "",
            "end": formatISO(ev.endDate) ?? "",
            "allDay": ev.isAllDay,
            "calendar": ev.calendar?.title ?? "",
        ]
        if let loc = ev.location, !loc.isEmpty { d["location"] = String(loc.prefix(200)) }
        if let notes = ev.notes, !notes.isEmpty { d["notes"] = String(notes.prefix(300)) }
        return d
    }

    let calNames = store.calendars(for: .event).map(\.title)
    succeed([
        "from": formatISO(startDate) ?? "",
        "to": formatISO(endDate) ?? "",
        "events": items,
        "total": events.count,
        "calendars": calNames,
    ])
}

func cmdCalendarAdd(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureCalendarAccess(store) else {
        fail("calendar-closed", permission: "calendar")
    }
    guard let title = (args["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
        fail("no-event-title")
    }
    guard let startParsed = parseDate(args["start"] as? String) else {
        fail("bad-event-start")
    }
    let allDay = args["allDay"] as? Bool ?? !startParsed.hasTime
    let startDate = startParsed.date
    let endDate: Date = {
        if let endParsed = parseDate(args["end"] as? String) { return endParsed.date }
        if allDay { return startDate }
        let dur = max(15, min(args["durationMinutes"] as? Int ?? 60, 720))
        return startDate.addingTimeInterval(TimeInterval(dur * 60))
    }()

    let targetCal: EKCalendar? = {
        if let name = (args["calendar"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            if let found = store.calendars(for: .event).first(where: {
                $0.allowsContentModifications &&
                $0.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
            }) {
                return found
            }
        }
        return store.defaultCalendarForNewEvents
            ?? store.calendars(for: .event).first(where: { $0.allowsContentModifications })
    }()

    guard let calendar = targetCal else {
        fail("no-calendar")
    }

    // Look for overlaps (events that are not all-day)
    var conflicts: [[String: Any]] = []
    if !allDay {
        let pred = store.predicateForEvents(withStart: startDate, end: endDate, calendars: nil)
        conflicts = store.events(matching: pred)
            .filter { !$0.isAllDay }
            .map { ev in
                [
                    "title": ev.title ?? "",
                    "start": formatISO(ev.startDate) ?? "",
                    "end": formatISO(ev.endDate) ?? "",
                ]
            }
    }

    let event = EKEvent(eventStore: store)
    event.calendar = calendar
    event.title = title
    event.startDate = startDate
    event.endDate = endDate
    event.isAllDay = allDay
    if let loc = args["location"] as? String, !loc.isEmpty { event.location = loc }
    if let notes = args["notes"] as? String, !notes.isEmpty { event.notes = notes }
    let alarmMinutes = args["alarmMinutes"] as? Int ?? (allDay ? -1 : 30)
    if alarmMinutes >= 0 {
        event.addAlarm(EKAlarm(relativeOffset: TimeInterval(-alarmMinutes * 60)))
    }

    do {
        try store.save(event, span: .thisEvent, commit: true)
        succeed([
            "id": event.eventIdentifier ?? "",
            "title": event.title ?? title,
            "start": formatISO(event.startDate) ?? "",
            "end": formatISO(event.endDate) ?? "",
            "allDay": event.isAllDay,
            "calendar": calendar.title,
            "location": event.location ?? "",
            "conflicts": conflicts,
        ])
    } catch {
        fail("event-not-saved", ["error": error.localizedDescription])
    }
}

/// Moves an event that is already there. With "look" it changes nothing and only says which event it is, for the question to
/// the person; then "id" and "expectStart" bring exactly that event.
func cmdCalendarMove(_ args: [String: Any]) -> Never {
    let store = EKEventStore()
    guard ensureCalendarAccess(store) else {
        fail("calendar-closed", permission: "calendar")
    }
    let title = (args["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !title.isEmpty else { fail("no-event-title") }
    guard let from = parseDate(args["from"] as? String), let to = parseDate(args["start"] as? String), to.hasTime else {
        fail("bad-event-start")
    }

    let cal = Calendar.current
    let day = cal.startOfDay(for: from.date)
    let pred = store.predicateForEvents(withStart: day, end: cal.date(byAdding: .day, value: 1, to: day)!, calendars: nil)
    let sameDay = store.events(matching: pred).filter { ev in
        guard !ev.isAllDay, cal.isDate(ev.startDate, inSameDayAs: day) else { return false }
        if let id = args["id"] as? String { return ev.eventIdentifier == id }
        return (ev.title ?? "").compare(title, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
    }
    // Two with one title in a day: only the time tells them apart. One alone may be found by the day
    let found = sameDay.count > 1 ? sameDay.filter { abs($0.startDate.timeIntervalSince(from.date)) < 60 } : sameDay
    guard found.count == 1, let event = found.first else { fail("event-not-found", ["title": title]) }
    if let expected = parseDate(args["expectStart"] as? String), abs(event.startDate.timeIntervalSince(expected.date)) >= 1 {
        fail("event-not-found", ["title": title])
    }
    guard event.calendar?.allowsContentModifications == true else { fail("event-read-only", ["title": event.title ?? title]) }
    // Others would get a letter about the new time
    guard !event.hasAttendees else { fail("event-has-guests", ["title": event.title ?? title]) }

    let oldStart = event.startDate!
    var length = event.endDate.timeIntervalSince(oldStart)
    if let minutes = args["durationMinutes"] as? Int { length = TimeInterval(max(5, min(minutes, 1440)) * 60) }
    let newEnd = to.date.addingTimeInterval(length)
    let about: [String: Any] = [
        "id": event.eventIdentifier ?? "",
        "title": event.title ?? title,
        "from": formatISO(oldStart) ?? "",
        "start": formatISO(to.date) ?? "",
        "end": formatISO(newEnd) ?? "",
        "calendar": event.calendar?.title ?? "",
        "repeats": event.hasRecurrenceRules,
    ]
    if args["look"] as? Bool == true { succeed(about) }

    let around = store.predicateForEvents(withStart: to.date, end: newEnd, calendars: nil)
    let conflicts: [[String: Any]] = store.events(matching: around)
        .filter { !$0.isAllDay && !($0.eventIdentifier == event.eventIdentifier && $0.startDate == oldStart) }
        .map { ["title": $0.title ?? "", "start": formatISO($0.startDate) ?? "", "end": formatISO($0.endDate) ?? ""] }
    event.startDate = to.date
    event.endDate = newEnd
    do {
        // Of a repeating event only this one moves
        try store.save(event, span: .thisEvent, commit: true)
        succeed(about.merging(["conflicts": conflicts]) { $1 })
    } catch {
        fail("event-not-saved", ["error": error.localizedDescription])
    }
}

// --- Messages (SQLite chat.db, read-only) ---

func decodeAttributedBody(_ data: Data) -> String? {
    // 1. The usual legacy typedstream, NSUnarchiver: this is how macOS Messages stores attributedBody
    if let attr = NSUnarchiver.unarchiveObject(with: data) as? NSAttributedString {
        let str = attr.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if !str.isEmpty { return str }
    }
    // 2. Fallback for NSKeyedArchiver
    if let attr = try? NSKeyedUnarchiver.unarchivedObject(ofClass: NSAttributedString.self, from: data) {
        let str = attr.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if !str.isEmpty { return str }
    }
    // 3. Binary fallback: find the NSString marker, '+' and the length in the typedstream
    let bytes = [UInt8](data)
    let marker: [UInt8] = Array("NSString".utf8)
    guard bytes.count > marker.count + 8 else { return nil }
    for i in 0..<(bytes.count - marker.count - 6) {
        if bytes[i..<(i + marker.count)].elementsEqual(marker) {
            var j = i + marker.count
            while j < bytes.count - 2 && bytes[j] != 0x2B { j += 1 } // '+'
            if j + 2 < bytes.count && bytes[j] == 0x2B {
                j += 1
                var len = 0
                if bytes[j] == 0x81 && j + 3 < bytes.count {
                    len = Int(bytes[j + 1]) | (Int(bytes[j + 2]) << 8)
                    j += 3
                } else {
                    len = Int(bytes[j])
                    j += 1
                }
                if len > 0 && j + len <= bytes.count,
                   let s = String(bytes: bytes[j..<(j + len)], encoding: .utf8) {
                    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty { return trimmed }
                }
            }
            break
        }
    }
    return nil
}

func cmdMessagesSearch(_ args: [String: Any]) -> Never {
    let dbPath = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Messages/chat.db")
    var db: OpaquePointer?
    let rc = sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil)
    guard rc == SQLITE_OK, let db else {
        if let db { sqlite3_close(db) }
        fail(
            "messages-closed",
            permission: "full_disk_access"
        )
    }
    defer { sqlite3_close(db) }

    let query = (args["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let senderFilter = (args["sender"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let days = max(1, min(args["days"] as? Int ?? 30, 365))
    let limit = max(1, min(args["limit"] as? Int ?? 15, 50))

    let cutoffDate = Date().addingTimeInterval(TimeInterval(-days * 86400))
    let appleEpochOffset: TimeInterval = 978307200 // 2001-01-01 vs 1970-01-01
    let cutoffAppleSec = cutoffDate.timeIntervalSince1970 - appleEpochOffset
    let cutoffAppleNano = Int64(cutoffAppleSec * 1_000_000_000)

    // Take the latest messages of the period (up to 600 rows, filtered with attributedBody in mind)
    let sql = """
    SELECT m.date, m.is_from_me, m.text, m.attributedBody,
           COALESCE(h.id, '') AS handle_id,
           COALESCE(c.display_name, '') AS chat_name,
           COALESCE(c.chat_identifier, '') AS chat_id
    FROM message m
    LEFT JOIN handle h ON m.handle_id = h.ROWID
    LEFT JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
    LEFT JOIN chat c ON cmj.chat_id = c.ROWID
    WHERE (m.date >= ?1 OR (m.date < 1000000000000 AND m.date >= ?2))
      AND (m.text IS NOT NULL OR m.attributedBody IS NOT NULL)
    ORDER BY m.date DESC
    LIMIT 600;
    """

    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
        fail("messages-query")
    }
    defer { sqlite3_finalize(stmt) }

    sqlite3_bind_int64(stmt, 1, cutoffAppleNano)
    sqlite3_bind_int64(stmt, 2, Int64(cutoffAppleSec))

    let queryTerms = query.split(whereSeparator: { $0.isWhitespace }).map(String.init).filter { !$0.isEmpty }
    var results: [[String: Any]] = []

    while sqlite3_step(stmt) == SQLITE_ROW && results.count < limit {
        let rawDate = sqlite3_column_int64(stmt, 0)
        let isFromMe = sqlite3_column_int(stmt, 1) != 0

        var body = ""
        if let cText = sqlite3_column_text(stmt, 2) {
            body = String(cString: cText).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if body.isEmpty, let blobPtr = sqlite3_column_blob(stmt, 3) {
            let blobLen = Int(sqlite3_column_bytes(stmt, 3))
            if blobLen > 0 {
                let data = Data(bytes: blobPtr, count: blobLen)
                body = decodeAttributedBody(data) ?? ""
            }
        }
        if body.isEmpty { continue }

        let handleId = sqlite3_column_text(stmt, 4).map { String(cString: $0) } ?? ""
        let chatName = sqlite3_column_text(stmt, 5).map { String(cString: $0) } ?? ""
        let chatId = sqlite3_column_text(stmt, 6).map { String(cString: $0) } ?? ""
        let sender = !chatName.isEmpty ? chatName : (!handleId.isEmpty ? handleId : chatId)

        let haystack = "\(sender) \(handleId) \(body)".lowercased()
        if !senderFilter.isEmpty && !"\(sender) \(handleId) \(chatId)".lowercased().contains(senderFilter) {
            continue
        }
        if !queryTerms.isEmpty {
            let matchesAll = queryTerms.allSatisfy { haystack.contains($0) }
            if !matchesAll { continue }
        }

        let secSince2001 = rawDate > 1_000_000_000_000 ? Double(rawDate) / 1_000_000_000.0 : Double(rawDate)
        let msgDate = Date(timeIntervalSinceReferenceDate: secSince2001)

        results.append([
            "date": formatISO(msgDate) ?? "",
            "isFromMe": isFromMe,
            "sender": sender,
            "text": String(body.prefix(1000)),
        ])
    }

    succeed([
        "messages": results,
        "count": results.count,
        "days": days,
    ])
}

/// The name from Contacts, if the person has allowed them. Nothing else of the card is read
func contactName(_ handle: String, _ store: CNContactStore) -> String {
    guard contactsAuthStatus() == "granted" else { return "" }
    let keys = [CNContactFormatter.descriptorForRequiredKeys(for: .fullName), CNContactOrganizationNameKey as CNKeyDescriptor]
    let predicate = handle.contains("@")
        ? CNContact.predicateForContacts(matchingEmailAddress: handle)
        : CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: handle))
    guard let card = try? store.unifiedContacts(matching: predicate, keysToFetch: keys).first else { return "" }
    return CNContactFormatter.string(from: card, style: .fullName) ?? card.organizationName
}

/// What has come after the row "after" and is not read yet: no reactions, no notices of a group, nothing of the person's own.
/// Without "after" only says where the messages end now. "db" is for the tests: a made-up file
func cmdMessagesNew(_ args: [String: Any]) -> Never {
    let dbPath = args["db"] as? String ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Messages/chat.db")
    var db: OpaquePointer?
    guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
        fail("messages-closed", permission: "full_disk_access")
    }
    sqlite3_busy_timeout(db, 2000)

    func rows(_ sql: String, _ bind: [Int64], _ each: (OpaquePointer) -> Void) {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { fail("messages-query") }
        for (i, value) in bind.enumerated() { sqlite3_bind_int64(stmt, Int32(i + 1), value) }
        while sqlite3_step(stmt) == SQLITE_ROW { each(stmt) }
        sqlite3_finalize(stmt)
    }
    func text(_ stmt: OpaquePointer, _ column: Int32) -> String {
        sqlite3_column_text(stmt, column).map { String(cString: $0) } ?? ""
    }

    var last: Int64 = 0
    rows("SELECT COALESCE(MAX(ROWID), 0) FROM message", []) { last = sqlite3_column_int64($0, 0) }
    guard let after = (args["after"] as? NSNumber)?.int64Value else { succeed(["last": last, "messages": []]) }

    let days = max(1, min(args["days"] as? Int ?? 3, 30))
    let limit = max(1, min(args["limit"] as? Int ?? 30, 100))
    let since = Int64((Date().timeIntervalSinceReferenceDate - Double(days) * 86400) * 1_000_000_000)
    let contacts = CNContactStore()
    var names: [String: String] = [:]
    var found: [[String: Any]] = []
    rows("""
    SELECT m.ROWID, m.date, m.text, m.attributedBody, COALESCE(h.id, ''), COALESCE(c.display_name, ''),
           COALESCE(c.style, 0), COALESCE(c.chat_identifier, ''), m.cache_has_attachments
    FROM message m
    LEFT JOIN handle h ON m.handle_id = h.ROWID
    LEFT JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
    LEFT JOIN chat c ON cmj.chat_id = c.ROWID
    WHERE m.ROWID > ?1 AND m.ROWID <= ?2 AND m.date > ?3 AND m.is_from_me = 0 AND m.is_read = 0
      AND m.item_type = 0 AND COALESCE(m.associated_message_type, 0) = 0
    GROUP BY m.ROWID ORDER BY m.ROWID DESC LIMIT ?4
    """, [after, last, since, Int64(limit)]) { stmt in
        var body = text(stmt, 2).trimmingCharacters(in: .whitespacesAndNewlines)
        if body.isEmpty, let blob = sqlite3_column_blob(stmt, 3) {
            body = decodeAttributedBody(Data(bytes: blob, count: Int(sqlite3_column_bytes(stmt, 3)))) ?? ""
        }
        // This character stands where a photo or a file is
        body = body.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        let attachment = sqlite3_column_int(stmt, 8) != 0
        if body.isEmpty && !attachment { return }
        let handle = text(stmt, 4)
        let name = names[handle] ?? contactName(handle, contacts)
        names[handle] = name
        let isNumber = handle.contains("@") || !handle.contains(where: { $0.isLetter }) // else it is the name of a company
        let group = sqlite3_column_int(stmt, 6) == 43
        found.append([
            "id": sqlite3_column_int64(stmt, 0),
            "chat": text(stmt, 7),
            "from": name.isEmpty && !isNumber ? handle : name,
            "group": group ? text(stmt, 5) : "",
            "isGroup": group,
            "at": formatISO(Date(timeIntervalSinceReferenceDate: Double(sqlite3_column_int64(stmt, 1)) / 1_000_000_000)) ?? "",
            "text": String(body.prefix(1500)),
            "attachment": attachment,
        ])
    }
    succeed(["last": last, "messages": Array(found.reversed())])
}

// --- Mail: its own list of letters ---

/// The letters of the inboxes since "since" (or those with the numbers "ids" from any mailbox), the newest first. "inboxes" are the names an inbox may have. Mail writes this file, we only
/// read it. Never an error: "state" says why there is nothing, and the app then asks Mail itself. "running" is for the tests
func cmdMailIndex(_ args: [String: Any]) -> Never {
    func only(_ state: String) -> Never { succeed(["state": state, "folder": "", "letters": [[String: Any]]()]) }
    let running = args["running"] as? Bool ?? !NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.mail").isEmpty
    guard running else { only("off") }
    let root = args["root"] as? String ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Mail")
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: root) else { only("closed") }
    // V10 now; an older one stays after an update of macOS
    let versions = names.compactMap { name in name.hasPrefix("V") ? Int(name.dropFirst()) : nil }
    guard let version = versions.max() else { only("unknown") }
    let folder = "\(root)/V\(version)"
    let path = "\(folder)/MailData/Envelope Index"
    guard FileManager.default.fileExists(atPath: path) else { only("unknown") }
    var handle: OpaquePointer?
    guard sqlite3_open_v2(path, &handle, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db = handle else { only("closed") }
    sqlite3_busy_timeout(db, 1000)

    func isBusy(_ code: Int32) -> Bool { [SQLITE_BUSY, SQLITE_LOCKED].contains(code & 0xFF) }
    func failed() -> Never { only(isBusy(sqlite3_errcode(db)) ? "busy" : "unknown") }
    func has(_ sql: String) -> Bool {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        let code = sqlite3_prepare_v2(db, sql, -1, &stmt, nil)
        if isBusy(code) { only("busy") }
        return code == SQLITE_OK
    }
    func rows(_ sql: String, _ each: (OpaquePointer) -> Void) {
        var prepared: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &prepared, nil) == SQLITE_OK, let stmt = prepared else { failed() }
        var code = sqlite3_step(stmt)
        while code == SQLITE_ROW { each(stmt); code = sqlite3_step(stmt) }
        if code != SQLITE_DONE { failed() }
        sqlite3_finalize(stmt)
    }
    func text(_ stmt: OpaquePointer, _ column: Int32) -> String {
        sqlite3_column_text(stmt, column).map { String(cString: $0) } ?? ""
    }

    var filter: String
    if let ids = args["ids"] as? [NSNumber] {
        filter = "m.ROWID IN (\(ids.map { String($0.int64Value) }.joined(separator: ",")))"
    } else {
        let inboxNames = Set(args["inboxes"] as? [String] ?? [])
        var inboxes: [String] = []
        rows("SELECT ROWID, url FROM mailboxes") { stmt in
            let parts = text(stmt, 1).components(separatedBy: "://").last?.split(separator: "/") ?? []
            let name = parts.last.flatMap { String($0).removingPercentEncoding }?.precomposedStringWithCanonicalMapping.lowercased() ?? ""
            if parts.count == 2, inboxNames.contains(name) { inboxes.append(String(sqlite3_column_int64(stmt, 0))) }
        }
        if inboxes.isEmpty { only("unknown") }
        let list = inboxes.joined(separator: ",")
        // Gmail keeps a letter in "All Mail" and the inbox is a label on it
        let labels = has("SELECT message_id, mailbox_id FROM labels")
            ? " OR EXISTS (SELECT 1 FROM labels l WHERE l.message_id = m.ROWID AND l.mailbox_id IN (\(list)))" : ""
        let since = (args["since"] as? NSNumber)?.int64Value ?? 0
        filter = "m.date_received > \(since) AND (m.mailbox IN (\(list))\(labels))"
        if args["unreadOnly"] as? Bool == true { filter += " AND m.read = 0" }
    }
    let summary = has("SELECT m.summary, s.summary FROM messages m JOIN summaries s ON m.summary = s.ROWID")
    var letters: [[String: Any]] = []
    rows("""
    SELECT m.ROWID, m.date_received, m.read, COALESCE(m.subject_prefix, '') || COALESCE(s.subject, ''),
           COALESCE(a.comment, ''), COALESCE(a.address, ''), b.url, \(summary ? "COALESCE(u.summary, '')" : "''")
    FROM messages m JOIN mailboxes b ON m.mailbox = b.ROWID
    LEFT JOIN subjects s ON m.subject = s.ROWID LEFT JOIN addresses a ON m.sender = a.ROWID
    \(summary ? "LEFT JOIN summaries u ON m.summary = u.ROWID" : "")
    WHERE m.deleted = 0 AND \(filter) ORDER BY m.date_received DESC LIMIT 5000
    """) { stmt in
        letters.append([
            "id": sqlite3_column_int64(stmt, 0), "date": sqlite3_column_int64(stmt, 1), "read": sqlite3_column_int(stmt, 2) != 0,
            "subject": text(stmt, 3), "name": text(stmt, 4), "address": text(stmt, 5), "mailbox": text(stmt, 6),
            "summary": String(text(stmt, 7).prefix(4000)),
        ])
    }
    // Seconds since 1970 and not since 2001, else this is another format
    if let newest = letters.first?["date"] as? Int64, newest < 1_000_000_000 { only("unknown") }
    succeed(["state": "ok", "folder": folder, "letters": letters])
}

// --- PDF Reading (PDFKit) ---

func cmdPdfRead(_ args: [String: Any]) -> Never {
    guard let path = args["path"] as? String, !path.isEmpty else {
        fail("no-pdf-path")
    }
    let url = URL(fileURLWithPath: path)
    guard let doc = PDFDocument(url: url) else {
        fail("pdf-not-opened")
    }
    let pageCount = doc.pageCount
    let startPage = max(1, min(args["pageStart"] as? Int ?? 1, max(1, pageCount)))
    let endPage = max(startPage, min(args["pageEnd"] as? Int ?? pageCount, pageCount))
    let maxChars = max(500, min(args["maxChars"] as? Int ?? 16_000, 60_000))

    let pageHeader = args["pageHeader"] as? String ?? "--- {page}/{pages} ---"

    var chunks: [String] = []
    var totalChars = 0
    var truncated = false
    var pagesRead = 0

    for p in startPage...endPage {
        guard let page = doc.page(at: p - 1) else { continue }
        let pageText = (page.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        pagesRead += 1
        if pageText.isEmpty { continue }
        let header = pageHeader
            .replacingOccurrences(of: "{page}", with: "\(p)").replacingOccurrences(of: "{pages}", with: "\(pageCount)") + "\n"
        let block = header + pageText
        if totalChars + block.count > maxChars {
            let remain = max(0, maxChars - totalChars)
            if remain > header.count + 20 {
                chunks.append(String(block.prefix(remain)))
            }
            truncated = true
            break
        }
        chunks.append(block)
        totalChars += block.count + 2
    }

    succeed([
        "pageCount": pageCount,
        "pageStart": startPage,
        "pagesRead": pagesRead,
        "truncated": truncated,
        "text": chunks.joined(separator: "\n\n"),
    ])
}

// --- Accessibility UI Inspection & Interaction ---

func axAttr<T>(_ el: AXUIElement, _ attr: String) -> T? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
    guard err == .success, let value else { return nil }
    return value as? T
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    if let s: String = axAttr(el, attr), !s.isEmpty { return s }
    return nil
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    axAttr(el, kAXChildrenAttribute) ?? []
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    var posVal: CFTypeRef?
    var sizeVal: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
          let posVal, let sizeVal else { return nil }
    var pos = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pos),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: pos, size: size)
}

func axSettable(_ el: AXUIElement, _ attr: String) -> Bool {
    var settable: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(el, attr as CFString, &settable) == .success && settable.boolValue
}

/// The program already asked about (pid), the one named, or the one in front now
func findTargetApp(_ args: [String: Any]) -> NSRunningApplication? {
    if let pid = args["pid"] as? Int {
        return NSRunningApplication(processIdentifier: pid_t(pid)).flatMap { $0.isTerminated ? nil : $0 }
    }
    return findTargetApp(args["app"] as? String)
}

func findTargetApp(_ name: String?) -> NSRunningApplication? {
    let myPid = getppid()
    if let q = name?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
        let lower = q.lowercased()
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        if let exact = apps.first(where: { ($0.localizedName ?? "").lowercased() == lower }) { return exact }
        if let partial = apps.first(where: {
            ($0.localizedName ?? "").lowercased().contains(lower) ||
            ($0.bundleIdentifier ?? "").lowercased().contains(lower)
        }) { return partial }
        return nil
    }
    if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != myPid {
        return front
    }
    // If Ledgewick itself is active, take the first ordinary visible window
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let all = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    for w in all {
        guard w[kCGWindowLayer as String] as? Int == 0,
              let pid = w[kCGWindowOwnerPID as String] as? pid_t,
              pid != myPid,
              let app = NSRunningApplication(processIdentifier: pid),
              app.activationPolicy == .regular else { continue }
        return app
    }
    return nil
}

func enableManualAccessibility(_ appEl: AXUIElement) {
    // Switches on the full AX tree in Electron and Chromium apps
    _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

func focusedWindow(of appEl: AXUIElement) -> AXUIElement? {
    if let win: AXUIElement = axAttr(appEl, kAXFocusedWindowAttribute) { return win }
    if let main: AXUIElement = axAttr(appEl, kAXMainWindowAttribute) { return main }
    let windows: [AXUIElement] = axAttr(appEl, kAXWindowsAttribute) ?? []
    return windows.first
}

let INTERACTIVE_ROLES: Set<String> = [
    "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXPopUpButton",
    "AXMenuButton", "AXCheckBox", "AXRadioButton", "AXButton", "AXDateField",
    "AXIncrementor", "AXSlider", "AXTabGroup", "AXSegmentedControl", "AXWebArea",
]

let EDITABLE_ROLES: Set<String> = [
    "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXDateField",
]

func axLabel(of el: AXUIElement) -> String {
    if let title = axString(el, kAXTitleAttribute) { return title }
    if let desc = axString(el, kAXDescriptionAttribute) { return desc }
    if let placeholder = axString(el, kAXPlaceholderValueAttribute) { return placeholder }
    if let titleEl: AXUIElement = axAttr(el, kAXTitleUIElementAttribute) {
        if let v = axString(titleEl, kAXValueAttribute) ?? axString(titleEl, kAXTitleAttribute) {
            return v
        }
    }
    if let help = axString(el, kAXHelpAttribute) { return help }
    return ""
}

func axValuePreview(_ el: AXUIElement, role: String) -> String {
    if role == "AXSecureTextField" { return "***" }
    let subrole = axString(el, kAXSubroleAttribute) ?? ""
    if subrole == "AXSecureTextField" { return "***" }
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &raw) == .success, let raw else {
        return ""
    }
    if let s = raw as? String { return String(s.prefix(300)) }
    if let n = raw as? NSNumber { return n.stringValue }
    return ""
}

func elementAtPath(_ root: AXUIElement, path: String) -> AXUIElement? {
    if path.isEmpty { return root }
    let indices = path.split(separator: ".").compactMap { Int($0) }
    var cur = root
    for idx in indices {
        let kids = axChildren(cur)
        guard idx >= 0 && idx < kids.count else { return nil }
        cur = kids[idx]
    }
    return cur
}

func isPasswordField(_ el: AXUIElement) -> Bool {
    let role = axString(el, kAXRoleAttribute) ?? ""
    let subrole = axString(el, kAXSubroleAttribute) ?? ""
    return role == "AXSecureTextField" || subrole == "AXSecureTextField"
}

/// The label seen on the screen. Buttons on web pages may have it only inside, in a nested text
func shownLabel(_ el: AXUIElement) -> String {
    let own = axLabel(of: el)
    if !own.isEmpty { return String(own.prefix(120)) }
    func inner(_ el: AXUIElement, depth: Int) -> String? {
        for kid in axChildren(el).prefix(12) {
            if axString(kid, kAXRoleAttribute) == "AXStaticText",
               let text = axString(kid, kAXValueAttribute) ?? axString(kid, kAXTitleAttribute) { return text }
            if depth < 3, let text = inner(kid, depth: depth + 1) { return text }
        }
        return nil
    }
    return String((inner(el, depth: 0) ?? "").prefix(120))
}

/// The element by its path from ui_inspect or, without a path, by its label
func locate(_ win: AXUIElement, _ spec: [String: Any], editableOnly: Bool) -> AXUIElement? {
    let path = spec["path"] as? String ?? ""
    let label = spec["label"] as? String ?? ""
    return (!path.isEmpty ? elementAtPath(win, path: path) : nil)
        ?? (!label.isEmpty ? findElementByLabel(win, query: label, editableOnly: editableOnly) : nil)
}

/// What the action will hit, found before the question about it: the real program, window and labels from the screen,
/// not from the model's words
func cmdUiTarget(_ args: [String: Any]) -> Never {
    guard AXIsProcessTrusted() else {
        fail("windows-closed", permission: "accessibility")
    }
    guard let app = findTargetApp(args) else {
        let name = args["app"] as? String ?? ""
        if name.isEmpty { fail("no-active-window") }
        fail("app-not-running", ["app": name])
    }
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    enableManualAccessibility(appEl)
    guard let win = focusedWindow(of: appEl) else {
        fail("app-no-open-window", ["app": app.localizedName ?? ""])
    }
    var out: [String: Any] = [
        "app": app.localizedName ?? "",
        "bundleId": app.bundleIdentifier ?? "",
        "pid": Int(app.processIdentifier),
        "windowTitle": axString(win, kAXTitleAttribute) ?? "",
    ]
    if let focused: AXUIElement = axAttr(appEl, kAXFocusedUIElementAttribute) {
        out["focused"] = shownLabel(focused)
    }
    if let fields = args["fields"] as? [[String: Any]] {
        out["fields"] = fields.map { spec -> [String: Any] in
            guard let el = locate(win, spec, editableOnly: true) else { return ["found": false] }
            return ["found": true, "label": shownLabel(el), "role": axString(el, kAXRoleAttribute) ?? ""]
        }
    } else if args["path"] != nil || args["label"] != nil {
        guard let el = locate(win, args, editableOnly: false) else { fail("no-element") }
        out["element"] = ["label": shownLabel(el), "role": axString(el, kAXRoleAttribute) ?? ""]
    }
    succeed(out)
}

func cmdUiInspect(_ args: [String: Any]) -> Never {
    guard AXIsProcessTrusted() else {
        fail("windows-closed", permission: "accessibility")
    }
    let appName = args["app"] as? String
    guard let app = findTargetApp(appName) else {
        guard let appName else { fail("no-active-window") }
        fail("app-not-running", ["app": appName])
    }
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    enableManualAccessibility(appEl)

    guard let win = focusedWindow(of: appEl) else {
        succeed([
            "app": app.localizedName ?? "",
            "pid": app.processIdentifier,
            "windowTitle": "",
            "documentPath": "",
            "elements": [],
        ])
    }

    let windowTitle = axString(win, kAXTitleAttribute) ?? ""
    var docPath = ""
    if let docRaw = axString(win, kAXDocumentAttribute) {
        if let url = URL(string: docRaw), url.isFileURL {
            docPath = url.path
        } else {
            docPath = docRaw
        }
    }

    let maxElements = max(10, min(args["maxElements"] as? Int ?? 90, 150))
    var elements: [[String: Any]] = []
    var staticHints: [String] = []
    var lastStaticLabel = ""

    func walk(_ el: AXUIElement, path: [Int], depth: Int) {
        if depth > 14 || elements.count >= maxElements { return }
        let role = axString(el, kAXRoleAttribute) ?? ""
        if role == "AXMenuBar" || role == "AXScrollBar" { return }

        let subrole = axString(el, kAXSubroleAttribute) ?? ""
        let label = axLabel(of: el)
        let isSecure = role == "AXSecureTextField" || subrole == "AXSecureTextField"

        if role == "AXStaticText" {
            let txt = (axString(el, kAXValueAttribute) ?? label).trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty && txt.count <= 100 {
                lastStaticLabel = txt
                if staticHints.count < 30 { staticHints.append(txt) }
            }
        } else if INTERACTIVE_ROLES.contains(role) || isSecure {
            let editable = !isSecure && (EDITABLE_ROLES.contains(role) || axSettable(el, kAXValueAttribute))
            let val = axValuePreview(el, role: role)
            let effectiveLabel = !label.isEmpty ? label : (editable ? lastStaticLabel : "")
            if !effectiveLabel.isEmpty || editable || !val.isEmpty {
                var item: [String: Any] = [
                    "ref": "e\(elements.count + 1)",
                    "path": path.map(String.init).joined(separator: "."),
                    "role": isSecure ? "AXSecureTextField" : role,
                    "label": String(effectiveLabel.prefix(120)),
                    "editable": editable,
                ]
                if !val.isEmpty { item["value"] = val }
                if let f = axFrame(el) {
                    item["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
                }
                elements.append(item)
                if editable { lastStaticLabel = "" }
            }
        }

        let kids = axChildren(el)
        for (i, kid) in kids.enumerated() {
            if elements.count >= maxElements { break }
            walk(kid, path: path + [i], depth: depth + 1)
        }
    }

    walk(win, path: [], depth: 0)

    var focusedInfo: [String: Any] = [:]
    if let focused: AXUIElement = axAttr(appEl, kAXFocusedUIElementAttribute) {
        let role = axString(focused, kAXRoleAttribute) ?? ""
        focusedInfo = [
            "role": isPasswordField(focused) ? "AXSecureTextField" : role,
            "label": axLabel(of: focused),
            "editable": !isPasswordField(focused) && (EDITABLE_ROLES.contains(role) || axSettable(focused, kAXValueAttribute)),
            "value": axValuePreview(focused, role: role),
        ]
    }

    succeed([
        "app": app.localizedName ?? "",
        "pid": app.processIdentifier,
        "windowTitle": windowTitle,
        "documentPath": docPath,
        "focused": focusedInfo,
        "elements": elements,
    ])
}

func sendKeyCombo(keyCode: CGKeyCode, flags: CGEventFlags) {
    let src = CGEventSource(stateID: .hidSystemState)
    if let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    if let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }
}

func clickPoint(_ pt: CGPoint) {
    let src = CGEventSource(stateID: .hidSystemState)
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
    }
    usleep(30_000)
    if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left) {
        down.post(tap: .cghidEventTap)
    }
    usleep(30_000)
    if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
        up.post(tap: .cghidEventTap)
    }
}

/// The whole clipboard: pictures, files and styled text, not only the string
func savedClipboard() -> [NSPasteboardItem] {
    var left = 100 * 1024 * 1024
    return (NSPasteboard.general.pasteboardItems ?? []).map { item in
        let copy = NSPasteboardItem()
        for type in item.types {
            guard left > 0, let data = item.data(forType: type) else { continue }
            left -= data.count
            copy.setData(data, forType: type)
        }
        return copy
    }
}

func pasteTextPreservingClipboard(_ text: String, selectAllFirst: Bool) {
    let pb = NSPasteboard.general
    let saved = savedClipboard()
    pb.clearContents()
    pb.setString(text, forType: .string)
    // Asks clipboard managers not to remember this text
    pb.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    let ours = pb.changeCount
    usleep(40_000)
    if selectAllFirst {
        sendKeyCombo(keyCode: 0, flags: .maskCommand) // Cmd+A
        usleep(40_000)
    }
    sendKeyCombo(keyCode: 9, flags: .maskCommand) // Cmd+V
    usleep(250_000)
    guard pb.changeCount == ours else { return } // something new was copied meanwhile
    pb.clearContents()
    if !saved.isEmpty { pb.writeObjects(saved) }
}

func findElementByLabel(_ root: AXUIElement, query: String, editableOnly: Bool) -> AXUIElement? {
    let q = query.lowercased()
    var match: AXUIElement?
    var lastStatic = ""

    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 14 || match != nil { return }
        let role = axString(el, kAXRoleAttribute) ?? ""
        if role == "AXMenuBar" || role == "AXScrollBar" { return }
        if role == "AXStaticText" {
            let txt = (axString(el, kAXValueAttribute) ?? axLabel(of: el)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty && txt.count <= 100 { lastStatic = txt }
        } else if INTERACTIVE_ROLES.contains(role) {
            let editable = !isPasswordField(el) && (EDITABLE_ROLES.contains(role) || axSettable(el, kAXValueAttribute))
            if !editableOnly || editable {
                let lbl = axLabel(of: el)
                let eff = (!lbl.isEmpty ? lbl : (editable ? lastStatic : "")).lowercased()
                if !eff.isEmpty && (eff == q || eff.contains(q)) {
                    match = el
                    return
                }
            }
        }
        for kid in axChildren(el) {
            walk(kid, depth: depth + 1)
            if match != nil { return }
        }
    }
    walk(root, depth: 0)
    return match
}

func activateApp(_ app: NSRunningApplication) {
    if #available(macOS 14.0, *) {
        app.activate()
    } else {
        app.activate(options: [.activateIgnoringOtherApps])
    }
}

func findFirstEditable(_ root: AXUIElement) -> AXUIElement? {
    var found: AXUIElement?
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 14 || found != nil { return }
        let role = axString(el, kAXRoleAttribute) ?? ""
        if role == "AXMenuBar" || role == "AXScrollBar" { return }
        if !isPasswordField(el) && (role == "AXTextArea" || role == "AXTextField" || role == "AXWebArea") {
            found = el
            return
        }
        for kid in axChildren(el) {
            walk(kid, depth: depth + 1)
            if found != nil { return }
        }
    }
    walk(root, depth: 0)
    return found
}

func cmdUiSetValues(_ args: [String: Any]) -> Never {
    guard AXIsProcessTrusted() else {
        fail("windows-closed.short", permission: "accessibility")
    }
    guard let app = findTargetApp(args) else {
        fail("no-app")
    }
    guard let fields = args["fields"] as? [[String: Any]], !fields.isEmpty else {
        fail("no-fields")
    }

    activateApp(app)
    usleep(180_000)

    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    enableManualAccessibility(appEl)
    guard let win = focusedWindow(of: appEl) else {
        fail("app-no-active-window", ["app": app.localizedName ?? ""])
    }

    let yesWords = args["yesWords"] as? [String] ?? []
    var results: [[String: Any]] = []
    for f in fields {
        let path = f["path"] as? String ?? ""
        let label = f["label"] as? String ?? ""
        let value = (f["value"] as? String) ?? (f["value"].map { "\($0)" } ?? "")

        guard let target = locate(win, f, editableOnly: true) else {
            results.append(["label": label, "path": path, "ok": false, "code": "no-element"])
            continue
        }
        if let expected = f["expectLabel"] as? String, shownLabel(target) != expected {
            results.append(["label": label, "path": path, "ok": false, "code": "field-changed"])
            continue
        }
        if isPasswordField(target) {
            results.append(["label": label, "path": path, "ok": false, "code": "password-field"])
            continue
        }

        let role = axString(target, kAXRoleAttribute) ?? ""
        if role == "AXCheckBox" {
            let wantOn = (["true", "1", "yes"] + yesWords).contains(value.lowercased())
            let curOn = (axValuePreview(target, role: role) == "1")
            if wantOn != curOn {
                _ = AXUIElementPerformAction(target, kAXPressAction as CFString)
            }
            results.append(["label": label, "path": path, "ok": true, "method": "checkbox"])
            continue
        }

        // Try AXValue directly, then check that it worked; for Electron/React fall back to focus and paste
        let directErr = AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, value as CFString)
        usleep(40_000)
        let afterVal = axValuePreview(target, role: role)
        if directErr == .success && afterVal == String(value.prefix(300)) {
            results.append(["label": label, "path": path, "ok": true, "method": "ax_value"])
            continue
        }

        _ = AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if let frame = axFrame(target), frame.width > 4, frame.height > 4 {
            clickPoint(CGPoint(x: frame.midX, y: frame.midY))
            usleep(60_000)
        }
        pasteTextPreservingClipboard(value, selectAllFirst: true)
        results.append(["label": label, "path": path, "ok": true, "method": "paste"])
    }

    succeed([
        "app": app.localizedName ?? "",
        "results": results,
    ])
}

func cmdUiTypeText(_ args: [String: Any]) -> Never {
    guard AXIsProcessTrusted() else {
        fail("windows-closed.short", permission: "accessibility")
    }
    guard let text = args["text"] as? String, !text.isEmpty else {
        fail("no-text")
    }
    guard let app = findTargetApp(args) else {
        fail("no-app")
    }
    let mode = (args["mode"] as? String ?? "insert").lowercased()

    activateApp(app)
    usleep(180_000)

    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    enableManualAccessibility(appEl)

    if let focused: AXUIElement = axAttr(appEl, kAXFocusedUIElementAttribute) {
        if isPasswordField(focused) {
            fail("no-typing-password")
        }
    } else if let win = focusedWindow(of: appEl) {
        // Try to focus the main text area
        if let area = findFirstEditable(win) {
            _ = AXUIElementSetAttributeValue(area, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            usleep(60_000)
        }
    }

    if mode == "append" {
        sendKeyCombo(keyCode: 125, flags: .maskCommand) // Cmd+Down (end of the document)
        usleep(40_000)
        pasteTextPreservingClipboard("\n" + text, selectAllFirst: false)
    } else if mode == "replace" {
        pasteTextPreservingClipboard(text, selectAllFirst: true)
    } else {
        pasteTextPreservingClipboard(text, selectAllFirst: false)
    }

    succeed([
        "app": app.localizedName ?? "",
        "mode": mode,
        "chars": text.count,
    ])
}

func cmdUiClick(_ args: [String: Any]) -> Never {
    guard AXIsProcessTrusted() else {
        fail("windows-closed.short", permission: "accessibility")
    }
    guard let app = findTargetApp(args) else {
        fail("no-app")
    }
    let path = args["path"] as? String ?? ""
    let label = args["label"] as? String ?? ""
    if path.isEmpty && label.isEmpty {
        fail("no-button-name")
    }

    activateApp(app)
    usleep(180_000)

    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    enableManualAccessibility(appEl)
    guard let win = focusedWindow(of: appEl) else {
        fail("app-no-window-to-click", ["app": app.localizedName ?? ""])
    }

    guard let target = locate(win, args, editableOnly: false) else {
        fail("no-element")
    }
    // The question was about one button, and the window may have changed since
    if let expected = args["expectLabel"] as? String {
        let shown = shownLabel(target)
        if shown != expected {
            fail("button-changed", ["shown": shown, "expected": expected])
        }
    }

    if AXUIElementPerformAction(target, kAXPressAction as CFString) == .success {
        succeed(["app": app.localizedName ?? "", "clicked": true, "method": "ax_press"])
    }
    if let frame = axFrame(target), frame.width > 2, frame.height > 2 {
        clickPoint(CGPoint(x: frame.midX, y: frame.midY))
        succeed(["app": app.localizedName ?? "", "clicked": true, "method": "mouse_click"])
    }
    fail("not-pressed")
}

// --- Entry point ---

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let obj = try? JSONSerialization.jsonObject(with: inputData) as? [String: Any],
      let cmd = obj["cmd"] as? String else {
    fail("bad-request")
}
let args = obj["args"] as? [String: Any] ?? [:]

switch cmd {
case "permissions_status": cmdPermissionsStatus()
case "request_permission": cmdRequestPermission(args)
case "reminders_list": cmdRemindersList(args)
case "reminders_create_list": cmdRemindersCreateList(args)
case "reminders_add": cmdRemindersAdd(args)
case "reminders_complete": cmdRemindersComplete(args)
case "calendar_list": cmdCalendarList(args)
case "calendar_add": cmdCalendarAdd(args)
case "calendar_move": cmdCalendarMove(args)
case "messages_search": cmdMessagesSearch(args)
case "messages_new": cmdMessagesNew(args)
case "mail_index": cmdMailIndex(args)
case "pdf_read": cmdPdfRead(args)
case "ui_inspect": cmdUiInspect(args)
case "ui_target": cmdUiTarget(args)
case "ui_set_values": cmdUiSetValues(args)
case "ui_type_text": cmdUiTypeText(args)
case "ui_click": cmdUiClick(args)
default:
    fail("unknown-command", ["command": cmd])
}
