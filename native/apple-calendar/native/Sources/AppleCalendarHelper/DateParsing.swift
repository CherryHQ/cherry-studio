// Ported from iMCP 1.9.1 (https://github.com/mattt/iMCP), App/Extensions/Foundation+Extensions.swift.
// Copyright 2025 Mattt. MIT License; see LICENSE-iMCP.md in this package.
import Foundation

enum DateParsing {
    /// A parsed date and whether the input named only a day, such as `2026-12-14`.
    struct ParsedDate: Equatable {
        let date: Date
        let isDateOnly: Bool
    }

    /// Parses common ISO 8601 variants; input without a time zone is read as local time.
    static func parse(_ string: String, timeZone: TimeZone = .current) -> ParsedDate? {
        guard let date = lenientDate(string, timeZone: timeZone) else { return nil }
        return ParsedDate(date: date, isDateOnly: isDateOnly(string))
    }

    static func isDateOnly(_ string: String) -> Bool {
        string.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil
    }

    /// Formats a date with the local offset, so the model reads the times the user sees.
    static func format(_ date: Date, timeZone: TimeZone = .current) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = timeZone
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: date)
    }

    private static func lenientDate(_ string: String, timeZone: TimeZone) -> Date? {
        let formatter = ISO8601DateFormatter()
        let optionsToTry: [ISO8601DateFormatter.Options] = [
            [.withInternetDateTime, .withFractionalSeconds],
            [.withInternetDateTime],
            [.withFullDate, .withFullTime, .withSpaceBetweenDateAndTime, .withFractionalSeconds],
            [.withFullDate, .withFullTime, .withSpaceBetweenDateAndTime],
        ]
        for options in optionsToTry {
            formatter.formatOptions = options
            if let date = formatter.date(from: string) { return date }
        }

        // A bare `yyyy-MM-dd` must skip this check: its `-dd` would look like a time zone offset.
        let hasTimeZone =
            string.count > 10
            && string.range(of: #"([Zz]|[+-]\d{2}(:?\d{2})?)$"#, options: .regularExpression) != nil
        guard !hasTimeZone else { return dateWithoutSeconds(string, timeZone: timeZone) }

        let fallback = DateFormatter()
        fallback.locale = Locale(identifier: "en_US_POSIX")
        fallback.timeZone = timeZone
        for format in ["yyyy-MM-dd'T'HH:mm:ss.SSS", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd HH:mm:ss.SSS", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd"] {
            fallback.dateFormat = format
            if let date = fallback.date(from: string) { return date }
        }
        return dateWithoutSeconds(string, timeZone: timeZone)
    }

    /// Parses `yyyy-MM-dd'T'HH:mm` with an optional `Z` or offset; `ISO8601DateFormatter` rejects
    /// these, and appending `:00` would let it roll February 30 into March.
    private static func dateWithoutSeconds(_ string: String, timeZone: TimeZone) -> Date? {
        let pattern =
            #/([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2})(?:\x20?(?:([Zz])|([+-])([0-9]{2})(?::?([0-9]{2}))?))?/#
        guard let match = string.wholeMatch(of: pattern) else { return nil }
        let (_, day, time, utc, sign, hours, minutes) = match.output

        var offset: TimeInterval = 0
        if let sign, let hours = hours.flatMap({ Int($0) }) {
            let minutes = minutes.flatMap { Int($0) } ?? 0
            guard hours < 24, minutes < 60 else { return nil }
            offset = TimeInterval((sign == "-" ? -1 : 1) * (hours * 60 + minutes) * 60)
        }

        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = utc == nil && sign == nil ? timeZone : .gmt
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.date(from: "\(day) \(time)")?.addingTimeInterval(-offset)
    }
}

extension Calendar {
    func normalizedStartDate(from date: Date, isDateOnly: Bool) -> Date {
        isDateOnly ? startOfDay(for: date) : date
    }

    /// A date-only end includes that whole day, so it moves to the next local midnight.
    func normalizedEndDate(from date: Date, isDateOnly: Bool) -> Date {
        guard isDateOnly else { return date }
        let start = startOfDay(for: date)
        return self.date(byAdding: .day, value: 1, to: start) ?? start
    }
}
