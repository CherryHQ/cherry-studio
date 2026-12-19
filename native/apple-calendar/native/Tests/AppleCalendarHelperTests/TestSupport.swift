import Foundation
@testable import AppleCalendarHelper

let shanghai = TimeZone(identifier: "Asia/Shanghai")!

func date(_ string: String) -> Date {
    DateParsing.parse(string, timeZone: shanghai)!.date
}

func event(
    _ title: String,
    _ start: String,
    _ end: String,
    identifier: String? = nil,
    calendarID: String = "work",
    isAllDay: Bool = false,
    isRecurring: Bool = false,
    attendees: [ParticipantRecord] = []
) -> EventRecord {
    EventRecord(
        identifier: identifier ?? "id-\(title)",
        title: title,
        start: date(start),
        end: date(end),
        isAllDay: isAllDay,
        calendarID: calendarID,
        calendarTitle: calendarID.capitalized,
        account: "iCloud",
        location: nil,
        notes: nil,
        url: nil,
        status: "confirmed",
        availability: "busy",
        isRecurring: isRecurring,
        hasAlarms: false,
        organizer: nil,
        attendees: attendees
    )
}

struct StoreFailure: LocalizedError {
    var errorDescription: String? { "The calendar is read-only" }
}

final class FakeStore: CalendarStore {
    var accessStatus: CalendarAccessStatus = .fullAccess
    var defaultCalendarID: String? = "work"
    var calendarList: [CalendarRecord] = []
    var eventList: [EventRecord] = []
    /// What `event(identifier:)` finds: the event itself, or a series' first occurrence.
    var eventsByIdentifier: [String: EventRecord] = [:]
    var occurrences: [EventRecord] = []
    var failure: Error?
    /// Every read the tools made, by store method name.
    private(set) var reads: [String] = []
    private(set) var requests: [(start: Date, end: Date, calendarIDs: Set<String>)] = []
    private(set) var created: [NewEvent] = []
    private(set) var updates: [(reference: EventReference, changes: EventChanges, span: EventSpan)] = []
    private(set) var deletions: [(reference: EventReference, span: EventSpan)] = []

    func calendars() -> [CalendarRecord] {
        reads.append("calendars")
        return calendarList
    }

    func events(from start: Date, to end: Date, calendarIDs: Set<String>) -> [EventRecord] {
        reads.append("events")
        requests.append((start, end, calendarIDs))
        return eventList.filter { calendarIDs.contains($0.calendarID) }
    }

    func event(identifier: String) -> EventRecord? {
        reads.append("event")
        return eventsByIdentifier[identifier]
    }

    func occurrences(of seriesIdentifier: String, startingAt start: Date) -> [EventRecord] {
        reads.append("occurrence")
        return occurrences.filter {
            ($0.identifier == seriesIdentifier || $0.identifier.hasPrefix(seriesIdentifier + "/")) && $0.start == start
        }
    }

    func create(_ event: NewEvent) throws -> EventRecord {
        if let failure { throw failure }
        created.append(event)
        return record(identifier: "new-event", title: event.title, start: event.start, end: event.end, calendarID: event.calendarID)
    }

    func update(_ reference: EventReference, with changes: EventChanges, span: EventSpan) throws -> EventRecord {
        if let failure { throw failure }
        updates.append((reference, changes, span))
        return record(identifier: reference.identifier, title: "Updated", start: changes.start ?? .distantPast, end: changes.end ?? .distantPast, calendarID: changes.calendarID ?? "work")
    }

    func delete(_ reference: EventReference, span: EventSpan) throws {
        if let failure { throw failure }
        deletions.append((reference, span))
    }

    private func record(identifier: String, title: String, start: Date, end: Date, calendarID: String) -> EventRecord {
        EventRecord(
            identifier: identifier,
            title: title,
            start: start,
            end: end,
            isAllDay: false,
            calendarID: calendarID,
            calendarTitle: calendarID.capitalized,
            account: "iCloud",
            location: nil,
            notes: nil,
            url: nil,
            status: "confirmed",
            availability: "busy",
            isRecurring: false,
            hasAlarms: false,
            organizer: nil,
            attendees: []
        )
    }
}

/// Holds a value a test changes between calls to a service.
final class Box<Value> {
    var value: Value
    init(_ value: Value) { self.value = value }
}
