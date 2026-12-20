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

/// The calendar database as the tools use it. EventKit stays behind this seam so tools can be tested.
protocol CalendarStore: AnyObject {
    var accessStatus: CalendarAccessStatus { get }
    func calendars() -> [CalendarRecord]
    /// Events overlapping the range in the given calendars, in no particular order.
    func events(from start: Date, to end: Date, calendarIDs: Set<String>) -> [EventRecord]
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
