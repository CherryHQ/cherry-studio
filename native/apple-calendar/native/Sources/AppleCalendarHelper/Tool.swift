import Foundation

/// An error a tool reports to the model as a failed call, with a message it can act on.
struct ToolError: Error, Equatable {
    let message: String

    init(_ message: String) { self.message = message }
}

/// An MCP tool: what `tools/list` advertises and the code `tools/call` runs.
struct Tool {
    struct Annotations {
        var title: String
        var readOnlyHint = false
        var destructiveHint = false
        var idempotentHint = false

        var json: JSONValue {
            [
                "title": .string(title),
                "readOnlyHint": .bool(readOnlyHint),
                "destructiveHint": .bool(destructiveHint),
                "idempotentHint": .bool(idempotentHint),
                "openWorldHint": false,
            ]
        }
    }

    let name: String
    let description: String
    let inputSchema: JSONValue
    let annotations: Annotations
    let run: ([String: JSONValue]) throws -> JSONValue

    var listing: JSONValue {
        [
            "name": .string(name),
            "title": .string(annotations.title),
            "description": .string(description),
            "inputSchema": inputSchema,
            "annotations": annotations.json,
        ]
    }
}

/// Builds the JSON Schema fragments that tool definitions advertise.
enum Schema {
    static func object(_ properties: [String: JSONValue], required: [String] = []) -> JSONValue {
        var schema: [String: JSONValue] = [
            "type": "object",
            "properties": .object(properties),
            "additionalProperties": false,
        ]
        if !required.isEmpty { schema["required"] = .array(required.map { .string($0) }) }
        return .object(schema)
    }

    static func string(
        _ description: String? = nil,
        format: String? = nil,
        enumValues: [String]? = nil,
        defaultValue: String? = nil
    ) -> JSONValue {
        var schema: [String: JSONValue] = ["type": "string"]
        if let description { schema["description"] = .string(description) }
        if let format { schema["format"] = .string(format) }
        if let enumValues { schema["enum"] = .array(enumValues.map { .string($0) }) }
        if let defaultValue { schema["default"] = .string(defaultValue) }
        return .object(schema)
    }

    static func boolean(_ description: String? = nil, defaultValue: Bool? = nil) -> JSONValue {
        var schema: [String: JSONValue] = ["type": "boolean"]
        if let description { schema["description"] = .string(description) }
        if let defaultValue { schema["default"] = .bool(defaultValue) }
        return .object(schema)
    }

    static func integer(_ description: String? = nil) -> JSONValue {
        var schema: [String: JSONValue] = ["type": "integer"]
        if let description { schema["description"] = .string(description) }
        return .object(schema)
    }

    /// A property an update clears when the caller passes null.
    static func nullable(_ schema: JSONValue) -> JSONValue {
        ["anyOf": [schema, ["type": "null"]]]
    }

    static func array(_ description: String? = nil, items: JSONValue) -> JSONValue {
        var schema: [String: JSONValue] = ["type": "array", "items": items]
        if let description { schema["description"] = .string(description) }
        return .object(schema)
    }
}
