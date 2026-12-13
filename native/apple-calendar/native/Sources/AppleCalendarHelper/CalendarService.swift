// Tool definitions and fetch semantics ported from iMCP 1.9.1 (https://github.com/mattt/iMCP), App/Services/Calendar.swift.
// Copyright 2025 Mattt. MIT License; see LICENSE-iMCP.md in this package.
import Foundation

/// The calendar tools. Every call checks authorization first and never requests it.
final class CalendarService {
    private let store: CalendarStore
    private let calendar: Calendar
    private let now: () -> Date

    init(store: CalendarStore, calendar: Calendar = .current, now: @escaping () -> Date = Date.init) {
        self.store = store
        self.calendar = calendar
        self.now = now
    }

    var tools: [Tool] { [calendarsList, eventsFetch] }

    private var calendarsList: Tool {
        Tool(
            name: "calendars_list",
            description: "List available calendars",
            inputSchema: Schema.object([:]),
            annotations: .init(title: "List Calendars", readOnlyHint: true, idempotentHint: true)
        ) { [self] _ in
            try requireAccess()
            let calendars = store.calendars().sorted { ($0.account, $0.title) < ($1.account, $1.title) }
            return .array(
                calendars.map { calendar in
                    [
                        "title": .string(calendar.title),
                        "account": .string(calendar.account),
                        "isEditable": .bool(calendar.isEditable),
                        "isSubscribed": .bool(calendar.isSubscribed),
                    ]
                }
            )
        }
    }

    private var eventsFetch: Tool {
        Tool(
            name: "events_fetch",
            description: "Get events from the calendar with flexible filtering options",
            inputSchema: Schema.object([
                "start": Schema.string(
                    "Start date/time (defaults to now; if end is date-only and start is omitted, uses end's local midnight). If timezone is omitted, local time is assumed."
                ),
                "end": Schema.string(
                    "End date/time (defaults to one week from start; one day if start is date-only). If timezone is omitted, local time is assumed. A date-only value includes that whole day."
                ),
                "calendars": Schema.array(
                    "Names of calendars to fetch from; if empty, fetches from all calendars",
                    items: Schema.string()
                ),
                "query": Schema.string("Text to search for in event titles and locations"),
                "includeAllDay": Schema.boolean(defaultValue: true),
                "status": Schema.string("Filter by event status", enumValues: ["none", "tentative", "confirmed", "canceled"]),
                "availability": Schema.string("Filter by availability status", enumValues: ["busy", "free", "tentative", "unavailable"]),
                "hasAlarms": Schema.boolean(),
                "isRecurring": Schema.boolean(),
            ]),
            annotations: .init(title: "Fetch Events", readOnlyHint: true, idempotentHint: true)
        ) { [self] arguments in
            try fetchEvents(arguments)
        }
    }

    private func requireAccess() throws {
        if let guidance = store.accessStatus.guidance { throw ToolError(guidance) }
    }

    private func fetchEvents(_ arguments: [String: JSONValue]) throws -> JSONValue {
        let start = try arguments.date("start", timeZone: calendar.timeZone)
        let end = try arguments.date("end", timeZone: calendar.timeZone)
        let names = try arguments.strings("calendars") ?? []
        let query = try arguments.string("query")
        let includeAllDay = try arguments.bool("includeAllDay") ?? true
        let status = try arguments.choice("status", in: ["none", "tentative", "confirmed", "canceled"])
        let availability = try arguments.choice("availability", in: ["busy", "free", "tentative", "unavailable"])
        let hasAlarms = try arguments.bool("hasAlarms")
        let isRecurring = try arguments.bool("isRecurring")
        try requireAccess()

        let range = dateRange(start: start, end: end)
        let calendars = try resolveCalendars(names)
        var events = storedEvents(from: range.start, to: range.end, calendarIDs: Set(calendars.map(\.id)))

        if !includeAllDay { events.removeAll { $0.isAllDay } }
        if let query, !query.isEmpty {
            events = events.filter {
                $0.title.localizedCaseInsensitiveContains(query) || $0.location?.localizedCaseInsensitiveContains(query) == true
            }
        }
        if let status { events = events.filter { $0.status == status } }
        if let availability { events = events.filter { $0.availability == availability } }
        if let hasAlarms { events = events.filter { $0.hasAlarms == hasAlarms } }
        if let isRecurring { events = events.filter { $0.isRecurring == isRecurring } }
        events.sort { ($0.start, $0.title) < ($1.start, $1.title) }

        return [
            "start": .string(DateParsing.format(range.start, timeZone: calendar.timeZone)),
            "end": .string(DateParsing.format(range.end, timeZone: calendar.timeZone)),
            "events": .array(events.map(json)),
        ]
    }

    /// EventKit shortens a query to its first four years and drops the rest, so a long range is read a
    /// year at a time. An event that crosses a boundary comes back from both queries and is kept once.
    private func storedEvents(from start: Date, to end: Date, calendarIDs: Set<String>) -> [EventRecord] {
        var events: [EventRecord] = []
        var seen = Set<String>()
        var windowStart = start
        while windowStart < end {
            let windowEnd = min(calendar.date(byAdding: .year, value: 1, to: windowStart) ?? end, end)
            for event in store.events(from: windowStart, to: windowEnd, calendarIDs: calendarIDs)
            where seen.insert("\(event.identifier)@\(event.start.timeIntervalSinceReferenceDate)").inserted {
                events.append(event)
            }
            windowStart = windowEnd
        }
        return events
    }

    /// The fetch window, following iMCP's defaults for omitted and date-only bounds.
    private func dateRange(start: DateParsing.ParsedDate?, end: DateParsing.ParsedDate?) -> (start: Date, end: Date) {
        var startDate = start?.date ?? now()
        var startIsDateOnly = start?.isDateOnly ?? false
        let endIsDateOnly = end?.isDateOnly ?? false

        if start == nil, let end, end.isDateOnly {
            startDate = end.date
            startIsDateOnly = true
        }
        startDate = calendar.normalizedStartDate(from: startDate, isDateOnly: startIsDateOnly)

        let endDate: Date
        if let end {
            endDate = calendar.normalizedEndDate(from: end.date, isDateOnly: endIsDateOnly)
        } else if startIsDateOnly {
            endDate = calendar.normalizedEndDate(from: startDate, isDateOnly: true)
        } else {
            endDate = calendar.date(byAdding: .weekOfYear, value: 1, to: startDate) ?? startDate
        }
        return (startDate, endDate)
    }

    /// Every calendar for an empty list; otherwise each name must match at least one calendar title.
    private func resolveCalendars(_ names: [String]) throws -> [CalendarRecord] {
        let all = store.calendars()
        guard !names.isEmpty else { return all }
        let unknown = names.filter { name in !all.contains { $0.title == name } }
        guard unknown.isEmpty else {
            let available = Set(all.map(\.title)).sorted().joined(separator: ", ")
            throw ToolError("Unknown calendar: \(unknown.joined(separator: ", ")). Available calendars: \(available)")
        }
        return all.filter { names.contains($0.title) }
    }

    private func json(_ event: EventRecord) -> JSONValue {
        var object: [String: JSONValue] = [
            "identifier": .string(event.identifier),
            "title": .string(event.title),
            "start": .string(DateParsing.format(event.start, timeZone: calendar.timeZone)),
            "end": .string(DateParsing.format(event.end, timeZone: calendar.timeZone)),
            "isAllDay": .bool(event.isAllDay),
            "calendar": .string(event.calendarTitle),
            "account": .string(event.account),
            "status": .string(event.status),
            "availability": .string(event.availability),
            "isRecurring": .bool(event.isRecurring),
            "hasAlarms": .bool(event.hasAlarms),
        ]
        if let location = event.location { object["location"] = .string(location) }
        if let notes = event.notes { object["notes"] = .string(notes) }
        if let url = event.url { object["url"] = .string(url) }
        if let organizer = event.organizer { object["organizer"] = json(organizer) }
        if !event.attendees.isEmpty { object["attendees"] = .array(event.attendees.map(json)) }
        return .object(object)
    }

    private func json(_ participant: ParticipantRecord) -> JSONValue {
        var object: [String: JSONValue] = [
            "status": .string(participant.status),
            "role": .string(participant.role),
            "isCurrentUser": .bool(participant.isCurrentUser),
        ]
        if let name = participant.name { object["name"] = .string(name) }
        if let email = participant.email { object["email"] = .string(email) }
        return .object(object)
    }
}
