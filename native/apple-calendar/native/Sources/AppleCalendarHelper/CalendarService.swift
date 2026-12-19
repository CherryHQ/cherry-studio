// Tool definitions, fetch semantics and write validation ported from iMCP 1.9.1 (https://github.com/mattt/iMCP), App/Services/Calendar.swift.
// Copyright 2025 Mattt. MIT License; see LICENSE-iMCP.md in this package.
import Foundation

/// The calendar tools. Every call checks authorization first and never requests it.
final class CalendarService {
    private let store: CalendarStore
    private let currentCalendar: () -> Calendar
    /// The calendar of the call in progress, taken from `currentCalendar` when the call starts.
    private var calendar: Calendar
    private let now: () -> Date

    init(
        store: CalendarStore,
        calendar: @escaping () -> Calendar = CalendarService.systemCalendar,
        now: @escaping () -> Date = Date.init
    ) {
        self.store = store
        currentCalendar = calendar
        self.calendar = calendar()
        self.now = now
    }

    var tools: [Tool] { [calendarsList, eventsFetch, eventsCreate, eventsUpdate, eventsDelete].map(checked) }

    /// The process caches the system time zone and has no run loop to hear it change, so a user
    /// who travels while Cherry runs would otherwise get dates in the old zone.
    static func systemCalendar() -> Calendar {
        NSTimeZone.resetSystemTimeZone()
        return Calendar.current
    }

    /// Checks access before anything else, then rejects argument names the schema does not list:
    /// a misspelled field would otherwise be ignored and the call reported as a success.
    private func checked(_ tool: Tool) -> Tool {
        Tool(name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations) {
            [self] arguments in
            try requireAccess()
            let known = tool.inputSchema["properties"]?.objectValue.map { Set($0.keys) } ?? []
            let unknown = arguments.keys.filter { !known.contains($0) }.sorted()
            guard unknown.isEmpty else {
                let accepted = known.isEmpty ? "none" : known.sorted().joined(separator: ", ")
                throw ToolError("Unknown argument: \(unknown.joined(separator: ", ")). Accepted arguments: \(accepted)")
            }
            calendar = currentCalendar()
            return try tool.run(arguments)
        }
    }

    private static let availabilities = ["busy", "free", "tentative", "unavailable"]
    private static let spans = ["thisEvent", "futureEvents"]

    private var calendarsList: Tool {
        Tool(
            name: "calendars_list",
            description: "List available calendars",
            inputSchema: Schema.object([:]),
            annotations: .init(title: "List Calendars", readOnlyHint: true, idempotentHint: true)
        ) { [self] _ in
            let calendars = store.calendars().sorted { ($0.account, $0.title) < ($1.account, $1.title) }
            return .array(
                calendars.map { calendar in
                    [
                        "identifier": .string(calendar.id),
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

    private var eventsCreate: Tool {
        Tool(
            name: "events_create",
            description: "Create a new calendar event with specified properties",
            inputSchema: Schema.object(
                [
                    "title": Schema.string(),
                    "start": Schema.string(
                        "Start date/time for the event. If timezone is omitted, local time is assumed. Date-only uses local midnight."
                    ),
                    "end": Schema.string(
                        "End date/time for the event. If timezone is omitted, local time is assumed. Date-only uses local midnight. For an all-day event, an end at midnight is exclusive: a one-day event on 2026-12-15 ends 2026-12-15 or 2026-12-16."
                    ),
                    "calendar": Schema.string(
                        "Calendar to use: its identifier from calendars_list, or its title (uses the default calendar if not specified)"
                    ),
                    "location": Schema.string(),
                    "notes": Schema.string(),
                    "url": Schema.string(format: "uri"),
                    "isAllDay": Schema.boolean("Whether the event spans whole days", defaultValue: false),
                    "availability": Schema.string("Availability status", enumValues: Self.availabilities, defaultValue: "busy"),
                    "alarms": Schema.array("Alarm configurations for the event", items: Self.alarmSchema),
                ],
                required: ["title", "start", "end"]
            ),
            annotations: .init(title: "Create Event", destructiveHint: true)
        ) { [self] arguments in
            try createEvent(arguments)
        }
    }

    private var eventsUpdate: Tool {
        Tool(
            name: "events_update",
            description:
                "Update an existing calendar event. Only provide values for properties that need to be changed; omit any properties that should remain unchanged. Passing null clears title, location, notes, url, or alarms. For a recurring event, pass the start date of the occurrence to update.",
            inputSchema: Schema.object(
                [
                    "identifier": Schema.string("The event identifier"),
                    "title": Schema.nullable(Schema.string()),
                    "start": Schema.string(
                        "New start date/time for the event. If timezone is omitted, local time is assumed. Date-only uses local midnight."
                    ),
                    "end": Schema.string(
                        "New end date/time for the event. If timezone is omitted, local time is assumed. Date-only uses local midnight. For an all-day event, an end at midnight is exclusive: a one-day event on 2026-12-15 ends 2026-12-15 or 2026-12-16."
                    ),
                    "occurrence": Schema.string(
                        "Start date of the occurrence to update, since every occurrence of a recurring event shares the same identifier. Required for recurring events."
                    ),
                    "calendar": Schema.string("Calendar to move the event to: its identifier from calendars_list, or its title"),
                    "location": Schema.nullable(Schema.string("Location text. Pass null to clear.")),
                    "notes": Schema.nullable(Schema.string("Event notes. Pass null to clear.")),
                    "url": Schema.nullable(Schema.string("URL attached to the event. Pass null to clear.", format: "uri")),
                    "isAllDay": Schema.boolean("Whether the event spans the whole day"),
                    "availability": Schema.string("Availability status", enumValues: Self.availabilities),
                    "alarms": Schema.nullable(
                        Schema.array(
                            "Alarm configurations for the event, replacing any existing alarms. Pass null to remove all alarms.",
                            items: Self.alarmSchema
                        )
                    ),
                    "span": Schema.string(
                        "For recurring events: update only this occurrence, or this and all future events",
                        enumValues: Self.spans,
                        defaultValue: "thisEvent"
                    ),
                ],
                required: ["identifier"]
            ),
            annotations: .init(title: "Update Event", destructiveHint: true)
        ) { [self] arguments in
            try updateEvent(arguments)
        }
    }

    private var eventsDelete: Tool {
        Tool(
            name: "events_delete",
            description:
                "Delete a calendar event by identifier. For a recurring event, pass the start date of the occurrence to delete.",
            inputSchema: Schema.object(
                [
                    "identifier": Schema.string("The event identifier"),
                    "start": Schema.string(
                        "Start date of the occurrence to delete (ISO 8601). Required for recurring events, since every occurrence shares the same identifier."
                    ),
                    "span": Schema.string(
                        "For recurring events: delete only this occurrence, or this and all future events",
                        enumValues: Self.spans,
                        defaultValue: "thisEvent"
                    ),
                ],
                required: ["identifier"]
            ),
            annotations: .init(title: "Delete Event", destructiveHint: true, idempotentHint: true)
        ) { [self] arguments in
            try deleteEvent(arguments)
        }
    }

    private static let alarmSchema: JSONValue = [
        "anyOf": [
            Schema.object(
                [
                    "type": Schema.string(enumValues: ["relative"]),
                    "minutes": Schema.integer("Minutes before the event start (negative for after the event start)"),
                ],
                required: ["minutes"]
            ),
            Schema.object(
                [
                    "type": Schema.string(enumValues: ["absolute"]),
                    "datetime": Schema.string(
                        "Alarm date/time. If timezone is omitted, local time is assumed. Date-only uses local midnight."
                    ),
                ],
                required: ["type", "datetime"]
            ),
        ]
    ]

    private func createEvent(_ arguments: [String: JSONValue]) throws -> JSONValue {
        let title = try arguments.requiredString("title")
        let start = try requiredDate(arguments, "start")
        let end = try requiredDate(arguments, "end")
        let isAllDay = try arguments.bool("isAllDay") ?? false
        let location = try arguments.string("location")
        let notes = try arguments.string("notes")
        let url = try arguments.url("url")
        let availability = try arguments.choice("availability", in: Self.availabilities)
        let alarms = try arguments["alarms"].flatMap { $0.isNull ? nil : try self.alarms($0) }
        let calendarID = try writableCalendar(named: arguments.string("calendar"))
        let range = try writeRange(start: start, end: end, isAllDay: isAllDay)

        let event = NewEvent(
            title: title,
            start: range.start,
            end: range.end,
            isAllDay: isAllDay,
            calendarID: calendarID,
            location: location,
            notes: notes,
            url: url,
            availability: availability,
            alarms: alarms
        )
        return json(try write("create the event") { try store.create(event) })
    }

    private func updateEvent(_ arguments: [String: JSONValue]) throws -> JSONValue {
        let identifier = try arguments.requiredString("identifier")
        let span = try self.span(arguments)
        let target = try resolve(identifier, occurrence: arguments.date("occurrence", timeZone: calendar.timeZone), argument: "occurrence")
        try requireEditable(target.record.calendarID)

        var changes = EventChanges()
        let newStart = try optionalDate(arguments, "start")
        let newEnd = try optionalDate(arguments, "end")
        changes.isAllDay = try arguments.bool("isAllDay")
        let isAllDay = changes.isAllDay ?? target.record.isAllDay
        let range = try writeRange(start: newStart ?? target.record.start, end: newEnd ?? target.record.end, isAllDay: isAllDay)
        // An all-day event's bounds stay snapped to whole days even when only one of them moves.
        changes.start = isAllDay ? range.start : newStart
        changes.end = isAllDay ? range.end : newEnd
        changes.calendarID = try arguments.string("calendar").map { try writableCalendar(named: $0) }
        changes.title = try arguments.change("title")
        changes.location = try arguments.change("location")
        changes.notes = try arguments.change("notes")
        changes.url = try urlChange(arguments)
        changes.availability = try arguments.choice("availability", in: Self.availabilities)
        changes.alarms = try alarmChange(arguments)

        return json(try write("update the event") { try store.update(target.reference, with: changes, span: span) })
    }

    private func deleteEvent(_ arguments: [String: JSONValue]) throws -> JSONValue {
        let identifier = try arguments.requiredString("identifier")
        let span = try self.span(arguments)
        let target = try resolve(identifier, occurrence: arguments.date("start", timeZone: calendar.timeZone), argument: "start")
        try requireEditable(target.record.calendarID)

        try write("delete the event") { try store.delete(target.reference, span: span) }
        return ["deleted": true, "identifier": .string(identifier)]
    }

    /// The event an identifier names, and for a recurring event the occurrence starting at `occurrence`.
    private func resolve(
        _ identifier: String,
        occurrence: DateParsing.ParsedDate?,
        argument: String
    ) throws -> (record: EventRecord, reference: EventReference) {
        guard let (series, first) = lookUp(identifier) else { throw ToolError("No event found with identifier \(identifier)") }
        if let occurrence {
            let start = calendar.normalizedStartDate(from: occurrence.date, isDateOnly: occurrence.isDateOnly)
            let record = try self.occurrence(of: series, identifier: identifier, startingAt: start)
            return (record, EventReference(identifier: record.identifier, occurrenceStart: record.start))
        }
        guard !first.isRecurring else {
            throw ToolError("Event \(identifier) is recurring. Pass \(argument): the start date of the occurrence to change.")
        }
        // A `<series>/RID=<n>` identifier names one occurrence, never the standalone event it was cut from.
        guard series == identifier else { throw ToolError("No event found with identifier \(identifier)") }
        return (first, EventReference(identifier: series, occurrenceStart: nil))
    }

    /// A detached occurrence's own identifier must match exactly. The series identifier also reaches one
    /// detached from it, unless several start together and picking one would be a guess.
    private func occurrence(of series: String, identifier: String, startingAt start: Date) throws -> EventRecord {
        let candidates = store.occurrences(of: series, startingAt: start)
        if let exact = candidates.first(where: { $0.identifier == identifier }) { return exact }
        let when = DateParsing.format(start, timeZone: calendar.timeZone)
        guard identifier == series, let only = candidates.first else {
            throw ToolError("No occurrence of event \(identifier) starts at \(when)")
        }
        guard candidates.count == 1 else {
            let identifiers = candidates.map(\.identifier).sorted().joined(separator: ", ")
            throw ToolError("Several occurrences of event \(identifier) start at \(when): \(identifiers). Pass the identifier of the one to change. Nothing was changed.")
        }
        return only
    }

    /// Occurrences detached by an earlier edit carry `<series>/RID=<n>`, which EventKit cannot look up.
    private func lookUp(_ identifier: String) -> (series: String, record: EventRecord)? {
        if let record = store.event(identifier: identifier) { return (identifier, record) }
        guard let separator = identifier.range(of: "/RID=") else { return nil }
        let series = String(identifier[..<separator.lowerBound])
        return store.event(identifier: series).map { (series, $0) }
    }

    /// The calendar a write goes to: the one named by identifier or title, or the default. Checked here so nothing is half written.
    private func writableCalendar(named name: String?) throws -> String {
        guard let name else {
            guard let identifier = store.defaultCalendarID else {
                throw ToolError("There is no default calendar. Pass calendar: the title of a calendar to use.")
            }
            try requireEditable(identifier)
            return identifier
        }
        let all = store.calendars()
        let byIdentifier = all.filter { $0.id == name }
        let matches = byIdentifier.isEmpty ? all.filter { $0.title == name } : byIdentifier
        guard let first = matches.first else { throw unknownCalendars([name], in: all) }
        let editable = matches.filter(\.isEditable)
        guard let calendar = editable.first else { throw readOnly(first.title) }
        // Accounts can hold calendars with the same title; writing to either would be a guess.
        guard editable.count == 1 else {
            let choices = editable.map { "\($0.account): \($0.id)" }.joined(separator: "; ")
            throw ToolError("Several calendars are named \"\(name)\" (\(choices)). Pass calendar: the identifier of the one to use. Nothing was changed.")
        }
        return calendar.id
    }

    private func requireEditable(_ calendarID: String) throws {
        if let calendar = store.calendars().first(where: { $0.id == calendarID }), !calendar.isEditable {
            throw readOnly(calendar.title)
        }
    }

    private func readOnly(_ title: String) -> ToolError {
        ToolError("Calendar \"\(title)\" does not allow modifications. Nothing was changed.")
    }

    /// Reports a failed save as a failure the model cannot mistake for success.
    private func write<T>(_ action: String, _ body: () throws -> T) throws -> T {
        do {
            return try body()
        } catch let error as ToolError {
            throw error
        } catch {
            let reason = error.localizedDescription.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
            throw ToolError("Could not \(action): \(reason). Nothing was changed.")
        }
    }

    /// An all-day event runs from the start of its first day to the end of its last. An end at a later
    /// midnight, including a date-only end, is exclusive as in iCalendar; any other end includes its day.
    private func writeRange(start: Date, end: Date, isAllDay: Bool) throws -> (start: Date, end: Date) {
        guard end >= start else { throw ToolError("Invalid argument: end must not be before start") }
        guard isAllDay else { return (start, end) }
        let firstDay = calendar.startOfDay(for: start)
        var lastDay = calendar.startOfDay(for: end)
        if end == lastDay, lastDay > firstDay {
            lastDay = calendar.date(byAdding: .day, value: -1, to: lastDay) ?? lastDay
        }
        // Not 23:59:59, which a daylight-saving change can skip and Foundation then moves to the next day.
        let endOfDay = calendar.dateInterval(of: .day, for: lastDay).map { $0.end.addingTimeInterval(-1) } ?? lastDay
        return (firstDay, endOfDay)
    }

    private func optionalDate(_ arguments: [String: JSONValue], _ name: String) throws -> Date? {
        try arguments.date(name, timeZone: calendar.timeZone).map {
            calendar.normalizedStartDate(from: $0.date, isDateOnly: $0.isDateOnly)
        }
    }

    private func requiredDate(_ arguments: [String: JSONValue], _ name: String) throws -> Date {
        guard let date = try optionalDate(arguments, name) else { throw ToolError("Missing argument: \(name)") }
        return date
    }

    private func span(_ arguments: [String: JSONValue]) throws -> EventSpan {
        EventSpan(rawValue: try arguments.choice("span", in: Self.spans) ?? "thisEvent") ?? .thisEvent
    }

    private func urlChange(_ arguments: [String: JSONValue]) throws -> FieldChange<URL> {
        switch arguments["url"] {
        case nil: return .keep
        case .some(.null): return .clear
        default: return try arguments.url("url").map(FieldChange.set) ?? .keep
        }
    }

    private func alarmChange(_ arguments: [String: JSONValue]) throws -> FieldChange<[AlarmDraft]> {
        switch arguments["alarms"] {
        case nil: return .keep
        case .some(.null): return .clear
        case .some(let value): return .set(try alarms(value))
        }
    }

    private func alarms(_ value: JSONValue) throws -> [AlarmDraft] {
        guard let items = value.arrayValue else { throw ToolError("Invalid argument: alarms must be an array of alarm objects") }
        return try items.map(alarm)
    }

    private func alarm(_ value: JSONValue) throws -> AlarmDraft {
        guard let config = value.objectValue else { throw ToolError("Invalid argument: each alarm must be an object") }
        // Callers that skip schema validation can mix both forms, and the field this alarm ignores must not vanish.
        func requireOnly(_ field: String, in kind: String) throws {
            let extra = Set(config.keys).subtracting(["type", field]).sorted()
            guard extra.isEmpty else {
                throw ToolError("Invalid argument: \(kind) alarm takes only \(field), not \(extra.joined(separator: ", "))")
            }
        }
        switch config["type"] {
        case nil, .some(.string("relative")):
            try requireOnly("minutes", in: "a relative")
            guard let minutes = try? config.integer("minutes") else {
                throw ToolError("Invalid argument: alarm minutes must be an integer")
            }
            return .relative(minutes: minutes)
        case .some(.string("absolute")):
            try requireOnly("datetime", in: "an absolute")
            guard let datetime = try? config.date("datetime", timeZone: calendar.timeZone) else {
                throw ToolError("Invalid argument: alarm datetime must be an ISO 8601 date")
            }
            return .absolute(calendar.normalizedStartDate(from: datetime.date, isDateOnly: datetime.isDateOnly))
        default:
            throw ToolError("Invalid argument: alarm type must be one of relative, absolute")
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

        let range = dateRange(start: start, end: end)
        // An empty window would read as "no events", which the model reports as a free day.
        guard range.end > range.start else { throw ToolError("Invalid argument: end must be after start") }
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
        guard unknown.isEmpty else { throw unknownCalendars(unknown, in: all) }
        return all.filter { names.contains($0.title) }
    }

    private func unknownCalendars(_ names: [String], in all: [CalendarRecord]) -> ToolError {
        let available = Set(all.map(\.title)).sorted().joined(separator: ", ")
        return ToolError("Unknown calendar: \(names.joined(separator: ", ")). Available calendars: \(available)")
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
