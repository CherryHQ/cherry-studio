import Foundation

/// The MCP server side of the stdio transport: one JSON-RPC message per line in, one per line out.
///
/// Only what a tools-only server needs is implemented: `initialize`, `ping`,
/// `tools/list` and `tools/call`. Requests are handled one at a time, in order.
final class MCPServer {
    static let supportedProtocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

    private let name: String
    private let version: String
    private let tools: [Tool]

    init(name: String, version: String, tools: [Tool]) {
        self.name = name
        self.version = version
        self.tools = tools
    }

    /// Reads requests from standard input until it closes.
    func run() {
        while let line = readLine(strippingNewline: true) {
            // Nothing drains the main thread's pool between requests, so EventKit objects would pile up.
            autoreleasepool {
                guard let response = handle(line) else { return }
                FileHandle.standardOutput.write(Data((response + "\n").utf8))
            }
        }
    }

    /// Handles one message and returns the response line, or `nil` for a notification.
    func handle(_ line: String) -> String? {
        guard !line.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        let message: JSONValue
        do {
            message = try JSONCoding.decode(line)
        } catch {
            return encode(error: -32700, message: "Parse error", id: .null)
        }
        guard let method = message["method"]?.stringValue else {
            // Responses from the client are not expected; anything else is an invalid request.
            if message["id"] == nil || message["result"] != nil || message["error"] != nil { return nil }
            return encode(error: -32600, message: "Invalid request", id: message["id"] ?? .null)
        }
        guard let id = message["id"], !id.isNull else { return nil }
        let params = message["params"]?.objectValue ?? [:]

        switch method {
        case "initialize":
            return encode(result: initialize(params), id: id)
        case "ping":
            return encode(result: [:], id: id)
        case "tools/list":
            return encode(result: ["tools": .array(tools.map(\.listing))], id: id)
        case "tools/call":
            guard let toolName = params["name"]?.stringValue else {
                return encode(error: -32602, message: "Missing tool name", id: id)
            }
            guard let tool = tools.first(where: { $0.name == toolName }) else {
                return encode(error: -32602, message: "Unknown tool: \(toolName)", id: id)
            }
            return encode(result: call(tool, arguments: params["arguments"]?.objectValue ?? [:]), id: id)
        default:
            return encode(error: -32601, message: "Method not found: \(method)", id: id)
        }
    }

    private func initialize(_ params: [String: JSONValue]) -> JSONValue {
        let requested = params["protocolVersion"]?.stringValue
        let version =
            requested.flatMap { Self.supportedProtocolVersions.contains($0) ? $0 : nil }
            ?? Self.supportedProtocolVersions[0]
        return [
            "protocolVersion": .string(version),
            "capabilities": ["tools": ["listChanged": false]],
            "serverInfo": ["name": .string(name), "version": .string(self.version)],
        ]
    }

    /// Tool failures are results with `isError`, so the model reads the message instead of a protocol error.
    private func call(_ tool: Tool, arguments: [String: JSONValue]) -> JSONValue {
        do {
            let output = try tool.run(arguments)
            return ["content": [["type": "text", "text": .string(try JSONCoding.line(output))]], "isError": false]
        } catch let error as ToolError {
            return ["content": [["type": "text", "text": .string(error.message)]], "isError": true]
        } catch {
            return ["content": [["type": "text", "text": .string(error.localizedDescription)]], "isError": true]
        }
    }

    private func encode(result: JSONValue, id: JSONValue) -> String {
        line(["jsonrpc": "2.0", "id": id, "result": result])
    }

    private func encode(error code: Int, message: String, id: JSONValue) -> String {
        line(["jsonrpc": "2.0", "id": id, "error": ["code": .int(code), "message": .string(message)]])
    }

    private func line(_ value: JSONValue) -> String {
        // Encoding a JSONValue cannot fail: every case maps to a JSON primitive or container.
        (try? JSONCoding.line(value)) ?? #"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}"#
    }
}
