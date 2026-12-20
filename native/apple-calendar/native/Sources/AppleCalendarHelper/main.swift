import EventKit
import Foundation

let helperVersion = "0.1.0"

/// Prints `{"status": ...}` for Main, which runs these subcommands; the MCP server never requests access.
func printStatus() {
    let status = CalendarAccessStatus(EKEventStore.authorizationStatus(for: .event))
    print((try? JSONCoding.line(["status": .string(status.rawValue)])) ?? "{}")
}

switch CommandLine.arguments.dropFirst().first {
case nil:
    MCPServer(name: "cherry-apple-calendar", version: helperVersion, tools: CalendarService(store: EventKitStore()).tools).run()
case "status":
    printStatus()
case "request-access":
    // macOS shows the prompt only while the status is undetermined; otherwise report the current status.
    if EKEventStore.authorizationStatus(for: .event) == .notDetermined {
        _ = try? await EKEventStore().requestFullAccessToEvents()
    }
    printStatus()
default:
    FileHandle.standardError.write(Data("usage: cherry-apple-calendar [status | request-access]\n".utf8))
    exit(64)
}
