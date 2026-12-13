import Foundation
import Testing
@testable import AppleCalendarHelper

@Suite("Calendar tools")
struct CalendarServiceTests {
    private let store = FakeStore()
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = shanghai
        return calendar
    }

    init() {
        store.calendarList = [
            CalendarRecord(id: "work", title: "Work", account: "iCloud", isEditable: true, isSubscribed: false),
            CalendarRecord(id: "home", title: "Home", account: "iCloud", isEditable: true, isSubscribed: false),
        ]
    }

    private func service(now: String = "2026-12-13T10:00:00+08:00") -> CalendarService {
        let calendar = calendar
        return CalendarService(store: store, calendar: { calendar }, now: { DateParsing.parse(now)!.date })
    }

    private func call(_ name: String, _ arguments: [String: JSONValue] = [:]) throws -> JSONValue {
        let tool = try #require(service().tools.first { $0.name == name })
        return try tool.run(arguments)
    }

    @Test(arguments: [CalendarAccessStatus.notDetermined, .denied, .writeOnly, .restricted])
    func everyToolExplainsMissingAccessWithoutReadingTheCalendar(status: CalendarAccessStatus) throws {
        store.accessStatus = status
        let realistic: [String: JSONValue] = ["identifier": "id-Standup", "title": "Lunch", "start": "2026-12-14", "end": "2026-12-14"]
        // Bad arguments too: the guidance must come before any argument error.
        let malformed: [String: JSONValue] = ["start": "tomorrow", "startDate": "2026-12-14"]
        for tool in service().tools {
            for arguments in [[:], realistic, malformed] {
                #expect(throws: ToolError(status.guidance!)) { try tool.run(arguments) }
            }
        }
        #expect(store.reads.isEmpty)
        #expect(store.created.isEmpty && store.updates.isEmpty && store.deletions.isEmpty)
    }

    @Test
    func eachCallReadsTheCurrentTimeZone() throws {
        let zone = Box(shanghai)
        let service = CalendarService(
            store: store,
            calendar: {
                var calendar = Calendar(identifier: .gregorian)
                calendar.timeZone = zone.value
                return calendar
            },
            now: { date("2026-12-13T10:00") }
        )
        let fetch = try #require(service.tools.first { $0.name == "events_fetch" })
        #expect(try fetch.run(["end": "2026-12-14"])["start"] == "2026-12-14T00:00:00+08:00")
        zone.value = TimeZone(identifier: "Asia/Tokyo")!
        #expect(try fetch.run(["end": "2026-12-14"])["start"] == "2026-12-14T00:00:00+09:00")
    }

    @Test
    func rejectsArgumentsTheSchemaDoesNotList() throws {
        #expect(
            throws: ToolError(
                "Unknown argument: from. Accepted arguments: availability, calendars, end, hasAlarms, includeAllDay, isRecurring, query, start, status"
            )
        ) {
            try call("events_fetch", ["from": "2026-12-14"])
        }
        #expect(store.reads.isEmpty)
    }

    /// Cherry checks arguments against these schemas, and its validator holds `date-time` to
    /// RFC 3339, which rejects the date-only and local times the tools accept.
    @Test
    func noToolDeclaresTheDateTimeFormat() {
        func formats(in schema: JSONValue) -> [String] {
            switch schema {
            case .object(let fields): fields.flatMap { key, value in key == "format" ? [value.stringValue ?? ""] : formats(in: value) }
            case .array(let items): items.flatMap { formats(in: $0) }
            default: []
            }
        }
        for tool in service().tools {
            #expect(!formats(in: tool.inputSchema).contains("date-time"), "\(tool.name)")
        }
    }

    @Test
    func guidanceNamesWhereToGrantAccess() {
        #expect(CalendarAccessStatus.notDetermined.guidance!.contains("My Extensions > MCP"))
        #expect(CalendarAccessStatus.denied.guidance!.contains("System Settings > Privacy & Security > Calendars"))
        #expect(CalendarAccessStatus.writeOnly.guidance!.contains("Full Access"))
        #expect(CalendarAccessStatus.restricted.guidance!.contains("administrator"))
        #expect(CalendarAccessStatus.fullAccess.guidance == nil)
    }

    @Test
    func aDateOnlyEndCoversThatWholeLocalDay() throws {
        store.eventList = [
            event("Standup", "2026-12-14T09:00", "2026-12-14T09:15"),
            event("Review", "2026-12-14T11:00", "2026-12-14T12:00", calendarID: "home"),
        ]
        let result = try call("events_fetch", ["end": "2026-12-14"])
        #expect(result["start"] == "2026-12-14T00:00:00+08:00")
        #expect(result["end"] == "2026-12-15T00:00:00+08:00")
        #expect(result["events"]?.arrayValue?.map { $0["title"] } == ["Standup", "Review"])
        #expect(store.requests.last?.calendarIDs == ["work", "home"])
        #expect(store.requests.map(\.start) == [DateParsing.parse("2026-12-14T00:00", timeZone: shanghai)!.date])
        #expect(store.requests.map(\.end) == [DateParsing.parse("2026-12-15T00:00", timeZone: shanghai)!.date])
    }

    // EventKit drops all but a query's first four years. The fake answers every query with the event,
    // as EventKit does for one that crosses a boundary.
    @Test
    func readsALongRangeAYearAtATime() throws {
        store.eventList = [event("Standup", "2026-12-14T09:00", "2026-12-14T09:15")]
        let result = try call("events_fetch", ["start": "2020-01-01", "end": "2026-12-14"])
        let local = { (string: String) in DateParsing.parse(string, timeZone: shanghai)!.date }
        #expect(store.requests.map(\.start) == (2020...2026).map { local("\($0)-01-01T00:00") })
        #expect(store.requests.map(\.end) == (2021...2026).map { local("\($0)-01-01T00:00") } + [local("2026-12-15T00:00")])
        #expect(result["events"]?.arrayValue?.count == 1)
    }

    // An empty window would come back as an empty list, which the model reports as a free day.
    @Test
    func rejectsAWindowThatEndsBeforeItStarts() {
        for arguments: [String: JSONValue] in [["end": "2026-12-13T08:00"], ["start": "2026-12-14T09:00", "end": "2026-12-14T09:00"]] {
            #expect(throws: ToolError("Invalid argument: end must be after start")) { try call("events_fetch", arguments) }
        }
        #expect(store.requests.isEmpty)
    }

    @Test
    func defaultsToTheNextWeekFromNow() throws {
        let result = try call("events_fetch")
        #expect(result["start"] == "2026-12-13T10:00:00+08:00")
        #expect(result["end"] == "2026-12-20T10:00:00+08:00")
    }

    @Test
    func reportsEventsInLocalTimeWithAttendeesAndSortedByStart() throws {
        let attendee = ParticipantRecord(name: "Alex", email: "alex@example.com", status: "accepted", role: "required", isCurrentUser: false)
        store.eventList = [
            event("Later", "2026-12-14T14:00", "2026-12-14T15:00", attendees: [attendee]),
            event("Earlier", "2026-12-14T09:00", "2026-12-14T09:15"),
        ]
        let events = try #require(try call("events_fetch", ["start": "2026-12-14", "end": "2026-12-14"])["events"]?.arrayValue)
        #expect(events.map { $0["title"] } == ["Earlier", "Later"])
        #expect(events[1]["start"] == "2026-12-14T14:00:00+08:00")
        #expect(events[1]["calendar"] == "Work")
        #expect(events[1]["attendees"]?.arrayValue?.first?["email"] == "alex@example.com")
        #expect(events[0]["attendees"] == nil)
    }

    @Test
    func filtersByCalendarNameAndRejectsUnknownNames() throws {
        store.eventList = [
            event("Standup", "2026-12-14T09:00", "2026-12-14T09:15"),
            event("Dinner", "2026-12-14T19:00", "2026-12-14T20:00", calendarID: "home"),
        ]
        let home = try call("events_fetch", ["start": "2026-12-14", "calendars": ["Home"]])
        #expect(home["events"]?.arrayValue?.map { $0["title"] } == ["Dinner"])
        #expect(throws: ToolError("Unknown calendar: Gym. Available calendars: Home, Work")) {
            try call("events_fetch", ["calendars": ["Gym"]])
        }
    }

    @Test
    func appliesTextAndAllDayFilters() throws {
        store.eventList = [
            event("Holiday", "2026-12-14", "2026-12-15", isAllDay: true),
            event("Product review", "2026-12-14T11:00", "2026-12-14T12:00"),
            event("Standup", "2026-12-14T09:00", "2026-12-14T09:15"),
        ]
        let timed = try call("events_fetch", ["start": "2026-12-14", "includeAllDay": false])
        #expect(timed["events"]?.arrayValue?.count == 2)
        let review = try call("events_fetch", ["start": "2026-12-14", "query": "REVIEW"])
        #expect(review["events"]?.arrayValue?.map { $0["title"] } == ["Product review"])
    }

    @Test
    func rejectsArgumentsItCannotHonor() {
        #expect(throws: ToolError("Invalid argument: start must be an ISO 8601 date")) {
            try call("events_fetch", ["start": "tomorrow"])
        }
        #expect(throws: ToolError("Invalid argument: status must be one of none, tentative, confirmed, canceled")) {
            try call("events_fetch", ["status": "maybe"])
        }
        #expect(throws: ToolError("Invalid argument: includeAllDay has the wrong type")) {
            try call("events_fetch", ["includeAllDay": "no"])
        }
    }

    @Test
    func listsCalendarsWithAccountAndEditability() throws {
        let calendars = try #require(try call("calendars_list").arrayValue)
        #expect(calendars.map { $0["title"] } == ["Home", "Work"])
        #expect(calendars.map { $0["identifier"] } == ["home", "work"])
        #expect(calendars[0]["account"] == "iCloud")
        #expect(calendars[0]["isEditable"] == true)
    }
}

@Suite("Date parsing")
struct DateParsingTests {
    @Test
    func readsLocalTimesOffsetsAndDateOnlyValues() throws {
        let local = try #require(DateParsing.parse("2026-12-14T09:00", timeZone: shanghai))
        #expect(DateParsing.format(local.date, timeZone: shanghai) == "2026-12-14T09:00:00+08:00")
        #expect(local.isDateOnly == false)

        let utc = try #require(DateParsing.parse("2026-12-14T01:00:00Z", timeZone: shanghai))
        #expect(DateParsing.format(utc.date, timeZone: shanghai) == "2026-12-14T09:00:00+08:00")

        let day = try #require(DateParsing.parse("2026-12-14", timeZone: shanghai))
        #expect(day.isDateOnly)
        #expect(DateParsing.format(day.date, timeZone: shanghai) == "2026-12-14T00:00:00+08:00")
    }

    // Chile's clocks jump from midnight to 01:00 on this day, so the day has no local midnight.
    @Test
    func aDayWithoutLocalMidnightStartsAtItsFirstInstant() throws {
        let santiago = try #require(TimeZone(identifier: "America/Santiago"))
        let day = try #require(DateParsing.parse("2026-09-06", timeZone: santiago))
        #expect(day.isDateOnly)
        #expect(DateParsing.format(day.date, timeZone: santiago) == "2026-09-06T01:00:00-03:00")

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = santiago
        let fetch = try #require(CalendarService(store: FakeStore(), calendar: { calendar }).tools.first { $0.name == "events_fetch" })
        let window = try fetch.run(["start": "2026-09-06"])
        #expect(window["start"] == "2026-09-06T01:00:00-03:00")
        #expect(window["end"] == "2026-09-07T00:00:00-03:00")
    }

    @Test
    func rejectsImpossibleDates() {
        for impossible in [
            "2026-02-30T09:00+08:00",
            "2026-11-31T09:00:00+08:00",
            "2026-02-30T09:00:00Z",
            "2026-11-31 09:00:00",
            "2026-11-31",
            "2026-11-30T25:00:00+08:00",
            " 2026-11-31T09:00:00Z",
            "2026-11-30T09:00:00+25:00",
            "2026-11-30T09:00:00+25:00 ",
            "next friday",
        ] {
            #expect(DateParsing.parse(impossible) == nil, "\(impossible)")
        }
        #expect(DateParsing.parse("2026-11-30T09:00:00+08:00", timeZone: shanghai)?.date == date("2026-11-30T09:00"))
    }
}
