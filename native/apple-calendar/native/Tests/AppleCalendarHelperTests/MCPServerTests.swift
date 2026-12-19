import Foundation
import Testing
@testable import AppleCalendarHelper

@Suite("MCP stdio protocol")
struct MCPServerTests {
    private let server = MCPServer(
        name: "test",
        version: "1.0.0",
        tools: [
            Tool(name: "echo", description: "Echo", inputSchema: Schema.object([:]), annotations: .init(title: "Echo")) { arguments in
                .object(arguments)
            },
            Tool(name: "fail", description: "Fail", inputSchema: Schema.object([:]), annotations: .init(title: "Fail")) { _ in
                throw ToolError("not allowed")
            },
        ]
    )

    private func respond(_ request: JSONValue) throws -> JSONValue {
        let line = try #require(server.handle(try JSONCoding.line(request)))
        #expect(!line.contains("\n"))
        return try JSONCoding.decode(line)
    }

    @Test
    func echoesASupportedProtocolVersionAndOffersTheLatestOtherwise() throws {
        let supported = try respond(["jsonrpc": "2.0", "id": 1, "method": "initialize", "params": ["protocolVersion": "2025-06-18"]])
        #expect(supported["result"]?["protocolVersion"] == "2025-06-18")
        #expect(supported["result"]?["capabilities"]?["tools"] != nil)

        let unknown = try respond(["jsonrpc": "2.0", "id": 2, "method": "initialize", "params": ["protocolVersion": "1999-01-01"]])
        #expect(unknown["result"]?["protocolVersion"] == .string(MCPServer.supportedProtocolVersions[0]))
    }

    @Test
    func listsToolsWithSchemasAndAnnotations() throws {
        let response = try respond(["jsonrpc": "2.0", "id": "a", "method": "tools/list"])
        let tools = try #require(response["result"]?["tools"]?.arrayValue)
        #expect(tools.map { $0["name"] } == ["echo", "fail"])
        #expect(tools[0]["inputSchema"]?["type"] == "object")
        #expect(tools[0]["annotations"]?["title"] == "Echo")
        #expect(response["id"] == "a")
    }

    @Test
    func returnsToolOutputAsTextAndToolFailuresAsErrorResults() throws {
        let ok = try respond(["jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": ["name": "echo", "arguments": ["x": 1]]])
        #expect(ok["result"]?["isError"] == false)
        #expect(ok["result"]?["content"]?.arrayValue?.first?["text"] == #"{"x":1}"#)

        let failed = try respond(["jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": ["name": "fail"]])
        #expect(failed["result"]?["isError"] == true)
        #expect(failed["result"]?["content"]?.arrayValue?.first?["text"] == "not allowed")
    }

    @Test
    func rejectsUnknownToolsAndMethodsWithProtocolErrors() throws {
        let tool = try respond(["jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": ["name": "missing"]])
        #expect(tool["error"]?["code"] == -32602)
        let method = try respond(["jsonrpc": "2.0", "id": 6, "method": "resources/list"])
        #expect(method["error"]?["code"] == -32601)
    }

    @Test
    func ignoresNotificationsAndAnswersMalformedInputWithoutStopping() throws {
        #expect(server.handle(#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#) == nil)
        #expect(server.handle("") == nil)
        let parse = try JSONCoding.decode(try #require(server.handle("{not json")))
        #expect(parse["error"]?["code"] == -32700)
        #expect(parse["id"] == .null)
        let ping = try respond(["jsonrpc": "2.0", "id": 7, "method": "ping"])
        #expect(ping["result"] == [:])
    }
}
