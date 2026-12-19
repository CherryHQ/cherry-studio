// Ported from iMCP 1.9.1 (https://github.com/mattt/iMCP), App/Models/ToolArguments.swift.
// Copyright 2025 Mattt. MIT License; see LICENSE-iMCP.md in this package.
import Foundation

/// Reads the optional arguments of a tool call.
///
/// Each accessor returns `nil` when the argument is absent or null, and throws a message naming
/// the argument when its value is wrong, so a tool never silently ignores a filter it was asked for.
extension [String: JSONValue] {
    func string(_ name: String) throws -> String? {
        try argument(name, as: \.stringValue)
    }

    func bool(_ name: String) throws -> Bool? {
        try argument(name, as: \.boolValue)
    }

    func strings(_ name: String) throws -> [String]? {
        guard let value = self[name], !value.isNull else { return nil }
        let strings = value.arrayValue?.map(\.stringValue)
        guard let strings, !strings.contains(nil) else {
            throw ToolError("Invalid argument: \(name) must be an array of strings")
        }
        return strings.compactMap(\.self)
    }

    func date(_ name: String, timeZone: TimeZone = .current) throws -> DateParsing.ParsedDate? {
        guard let string = try string(name) else { return nil }
        guard let date = DateParsing.parse(string, timeZone: timeZone) else {
            throw ToolError("Invalid argument: \(name) must be an ISO 8601 date")
        }
        return date
    }

    /// A string that must be one of `allowed`.
    func choice(_ name: String, in allowed: [String]) throws -> String? {
        guard let value = try string(name) else { return nil }
        guard allowed.contains(value) else {
            throw ToolError("Invalid argument: \(name) must be one of \(allowed.joined(separator: ", "))")
        }
        return value
    }

    private func argument<T>(_ name: String, as transform: (JSONValue) -> T?) throws -> T? {
        guard let value = self[name], !value.isNull else { return nil }
        guard let result = transform(value) else {
            throw ToolError("Invalid argument: \(name) has the wrong type")
        }
        return result
    }
}
