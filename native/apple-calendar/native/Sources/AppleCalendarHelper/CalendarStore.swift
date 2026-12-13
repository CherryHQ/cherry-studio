// Occurrence lookup and event mapping ported from iMCP 1.9.1 (https://github.com/mattt/iMCP), App/Services/Calendar.swift.
// Copyright 2025 Mattt. MIT License; see LICENSE-iMCP.md in this package.
import EventKit
import Foundation

struct CalendarRecord: Equatable {
    let id: String
    let title: String
    /// The account the calendar belongs to, such as "iCloud".
    let account: String
    let isEditable: Bool
    let isSubscribed: Bool
}

struct ParticipantRecord: Equatable {
    let name: String?
    let email: String?
    let status: String
    let role: String
    let isCurrentUser: Bool
}

struct EventRecord: Equatable {
    let identifier: String
    let title: String
    let start: Date
    let end: Date
    let isAllDay: Bool
    let calendarID: String
    let calendarTitle: String
    let account: String
    let location: String?
    let notes: String?
    let url: String?
    let status: String
    let availability: String
    let isRecurring: Bool
    let hasAlarms: Bool
    let organizer: ParticipantRecord?
    let attendees: [ParticipantRecord]
}

enum AlarmDraft: Equatable {
    /// Minutes before the start; negative is after it.
    case relative(minutes: Int)
    case absolute(Date)
}

/// An event to create, already validated against the store's calendars.
struct NewEvent: Equatable {
    var title: String
    var start: Date
    var end: Date
    var isAllDay: Bool
    var calendarID: String
    var location: String?
    var notes: String?
    var url: URL?
    var availability: String?
    var alarms: [AlarmDraft]?
}

/// One field of an update: left as it is, set, or cleared by a null argument.
enum FieldChange<Value: Equatable>: Equatable {
    case keep
    case set(Value)
    case clear
}

struct EventChanges: Equatable {
    var title: FieldChange<String> = .keep
    var start: Date?
    var end: Date?
    var isAllDay: Bool?
    var calendarID: String?
    var location: FieldChange<String> = .keep
    var notes: FieldChange<String> = .keep
    var url: FieldChange<URL> = .keep
    var availability: String?
    var alarms: FieldChange<[AlarmDraft]> = .keep
}

/// The event an edit applies to: a series identifier, plus the occurrence's start for a recurring event.
struct EventReference: Equatable {
    let identifier: String
    let occurrenceStart: Date?
}

enum EventSpan: String {
    case thisEvent
    case futureEvents
}

/// The calendar database as the tools use it. EventKit stays behind this seam so tools can be tested.
protocol CalendarStore: AnyObject {
    var accessStatus: CalendarAccessStatus { get }
    /// The calendar new events go to when the caller names none.
    var defaultCalendarID: String? { get }
    func calendars() -> [CalendarRecord]
    /// Events overlapping the range in the given calendars, in no particular order.
    func events(from start: Date, to end: Date, calendarIDs: Set<String>) -> [EventRecord]
    /// The event with exactly this identifier; for a recurring event, its first occurrence.
    func event(identifier: String) -> EventRecord?
    /// Occurrences of a series starting at `start`, including any detached by an earlier edit.
    func occurrences(of seriesIdentifier: String, startingAt start: Date) -> [EventRecord]
    func create(_ event: NewEvent) throws -> EventRecord
    func update(_ reference: EventReference, with changes: EventChanges, span: EventSpan) throws -> EventRecord
    func delete(_ reference: EventReference, span: EventSpan) throws
}

/// The process's single `EKEventStore`. It never requests access; see `CalendarAccessStatus.guidance`.
final class EventKitStore: CalendarStore {
    private let store = EKEventStore()

    var accessStatus: CalendarAccessStatus {
        CalendarAccessStatus(EKEventStore.authorizationStatus(for: .event))
    }

    func calendars() -> [CalendarRecord] {
        store.calendars(for: .event).map(Self.record)
    }

    func events(from start: Date, to end: Date, calendarIDs: Set<String>) -> [EventRecord] {
        let calendars = store.calendars(for: .event).filter { calendarIDs.contains($0.calendarIdentifier) }
        // An empty calendar list means "every calendar" to EventKit, not "none".
        guard !calendars.isEmpty else { return [] }
        let predicate = store.predicateForEvents(withStart: start, end: end, calendars: calendars)
        return store.events(matching: predicate)
            .filter { calendarIDs.contains($0.calendar.calendarIdentifier) }
            .map(Self.record)
    }

    var defaultCalendarID: String? {
        store.defaultCalendarForNewEvents?.calendarIdentifier
    }

    func event(identifier: String) -> EventRecord? {
        store.event(withIdentifier: identifier).map(Self.record)
    }

    func occurrences(of seriesIdentifier: String, startingAt start: Date) -> [EventRecord] {
        ekEvents(startingAt: start)
            .filter {
                guard let identifier = $0.eventIdentifier else { return false }
                return identifier == seriesIdentifier || identifier.hasPrefix(seriesIdentifier + "/")
            }
            .map(Self.record)
    }

    func create(_ draft: NewEvent) throws -> EventRecord {
        let event = EKEvent(eventStore: store)
        event.calendar = try ekCalendar(draft.calendarID)
        event.title = draft.title
        event.startDate = draft.start
        event.endDate = draft.end
        event.isAllDay = draft.isAllDay
        event.location = draft.location
        event.notes = draft.notes
        event.url = draft.url
        if let availability = draft.availability { event.availability = EKEventAvailability(name: availability) }
        if let alarms = draft.alarms { event.alarms = alarms.map(Self.alarm) }
        try commit { try store.save(event, span: .thisEvent, commit: true) }
        return Self.record(event)
    }

    func update(_ reference: EventReference, with changes: EventChanges, span: EventSpan) throws -> EventRecord {
        let event = try ekEvent(reference)
        let calendar = try changes.calendarID.map(ekCalendar)
        apply(changes.title) { event.title = $0 }
        apply(changes.location) { event.location = $0 }
        apply(changes.notes) { event.notes = $0 }
        apply(changes.url) { event.url = $0 }
        apply(changes.alarms) { event.alarms = $0?.map(Self.alarm) }
        if let calendar { event.calendar = calendar }
        if let start = changes.start { event.startDate = start }
        if let end = changes.end { event.endDate = end }
        if let isAllDay = changes.isAllDay { event.isAllDay = isAllDay }
        if let availability = changes.availability { event.availability = EKEventAvailability(name: availability) }
        try commit { try store.save(event, span: EKSpan(span), commit: true) }
        return Self.record(event)
    }

    func delete(_ reference: EventReference, span: EventSpan) throws {
        let event = try ekEvent(reference)
        try commit { try store.remove(event, span: EKSpan(span), commit: true) }
    }

    /// EventKit keeps a failed change in its shared store, where the next successful save would commit it.
    private func commit(_ body: () throws -> Void) throws {
        do {
            try body()
        } catch {
            store.reset()
            throw error
        }
    }

    private func apply<Value>(_ change: FieldChange<Value>, _ set: (Value?) -> Void) {
        switch change {
        case .keep: break
        case .set(let value): set(value)
        case .clear: set(nil)
        }
    }

    private func ekCalendar(_ identifier: String) throws -> EKCalendar {
        guard let calendar = store.calendar(withIdentifier: identifier) else {
            throw ToolError("The calendar is no longer available. Nothing was changed.")
        }
        return calendar
    }

    private func ekEvent(_ reference: EventReference) throws -> EKEvent {
        let event =
            if let start = reference.occurrenceStart {
                ekEvents(startingAt: start).first { $0.eventIdentifier == reference.identifier }
            } else {
                store.event(withIdentifier: reference.identifier)
            }
        guard let event else { throw ToolError("No event found with identifier \(reference.identifier). Nothing was changed.") }
        return event
    }

    /// `event(withIdentifier:)` returns a series' first occurrence, so a later one is found by its start.
    /// Occurrences detached by an earlier edit carry `<series>/RID=<n>` instead of the series identifier.
    private func ekEvents(startingAt start: Date) -> [EKEvent] {
        let predicate = store.predicateForEvents(withStart: start, end: start.addingTimeInterval(1), calendars: nil)
        return store.events(matching: predicate).filter { abs($0.startDate.timeIntervalSince(start)) < 1 }
    }

    private static func alarm(_ draft: AlarmDraft) -> EKAlarm {
        switch draft {
        case .relative(let minutes): EKAlarm(relativeOffset: -Double(minutes) * 60)
        case .absolute(let date): EKAlarm(absoluteDate: date)
        }
    }

    private static func record(_ calendar: EKCalendar) -> CalendarRecord {
        CalendarRecord(
            id: calendar.calendarIdentifier,
            title: calendar.title,
            account: calendar.source?.title ?? "",
            isEditable: calendar.allowsContentModifications,
            isSubscribed: calendar.isSubscribed
        )
    }

    private static func record(_ event: EKEvent) -> EventRecord {
        EventRecord(
            identifier: event.eventIdentifier ?? "",
            title: event.title ?? "",
            start: event.startDate,
            end: event.endDate,
            isAllDay: event.isAllDay,
            calendarID: event.calendar.calendarIdentifier,
            calendarTitle: event.calendar.title,
            account: event.calendar.source?.title ?? "",
            location: event.location.flatMap { $0.isEmpty ? nil : $0 },
            notes: event.notes.flatMap { $0.isEmpty ? nil : $0 },
            url: event.url?.absoluteString,
            status: event.status.name,
            availability: event.availability.name,
            isRecurring: event.hasRecurrenceRules,
            hasAlarms: event.hasAlarms,
            organizer: event.organizer.map(record),
            attendees: (event.attendees ?? []).map(record)
        )
    }

    private static func record(_ participant: EKParticipant) -> ParticipantRecord {
        let url = participant.url
        return ParticipantRecord(
            name: participant.name,
            email: url.scheme?.lowercased() == "mailto" ? String(url.absoluteString.dropFirst("mailto:".count)) : nil,
            status: participant.participantStatus.name,
            role: participant.participantRole.name,
            isCurrentUser: participant.isCurrentUser
        )
    }
}

extension EKEventStatus {
    static let names = ["none", "tentative", "confirmed", "canceled"]

    var name: String {
        switch self {
        case .none: return "none"
        case .tentative: return "tentative"
        case .confirmed: return "confirmed"
        case .canceled: return "canceled"
        @unknown default: return "none"
        }
    }
}

extension EKEventAvailability {
    static let names = ["busy", "free", "tentative", "unavailable"]

    init(name: String) {
        switch name {
        case "free": self = .free
        case "tentative": self = .tentative
        case "unavailable": self = .unavailable
        default: self = .busy
        }
    }

    var name: String {
        switch self {
        case .busy: return "busy"
        case .free: return "free"
        case .tentative: return "tentative"
        case .unavailable: return "unavailable"
        case .notSupported: return "notSupported"
        @unknown default: return "busy"
        }
    }
}

extension EKSpan {
    init(_ span: EventSpan) {
        switch span {
        case .thisEvent: self = .thisEvent
        case .futureEvents: self = .futureEvents
        }
    }
}

extension EKParticipantStatus {
    var name: String {
        switch self {
        case .pending: return "pending"
        case .accepted: return "accepted"
        case .declined: return "declined"
        case .tentative: return "tentative"
        case .delegated: return "delegated"
        case .completed: return "completed"
        case .inProcess: return "inProcess"
        case .unknown: return "unknown"
        @unknown default: return "unknown"
        }
    }
}

extension EKParticipantRole {
    var name: String {
        switch self {
        case .required: return "required"
        case .optional: return "optional"
        case .chair: return "chair"
        case .nonParticipant: return "nonParticipant"
        case .unknown: return "unknown"
        @unknown default: return "unknown"
        }
    }
}
