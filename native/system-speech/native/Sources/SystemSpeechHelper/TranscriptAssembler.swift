import Foundation

struct TranscriptRevision: Encodable, Equatable, Sendable {
    let type = "revision"
    let revision: Int
    let text: String
    /// UTF-16 offset where the text that may still change begins.
    let provisionalStart: Int
    let final: Bool
}

/// Turns per-range recogniser results into revisions of the whole transcript.
struct TranscriptAssembler {
    private(set) var finalized = ""
    private var revision = 0
    private var last = (text: "", provisionalStart: 0)

    /// A volatile result replaces the previous volatile text, and an empty one revokes it; a final
    /// result is appended for good.
    mutating func receive(text: String, isFinal: Bool) -> TranscriptRevision? {
        if isFinal { finalized += text }
        return emit(isFinal ? finalized : finalized + text, final: false)
    }

    /// Closes the stream with the text that the caller will receive as the result.
    mutating func finish() -> TranscriptRevision? {
        emit(finalized, final: true)
    }

    private mutating func emit(_ text: String, final: Bool) -> TranscriptRevision? {
        let provisionalStart = finalized.utf16.count
        // An empty transcript is only news when it revokes text that was already reported.
        if final ? text.isEmpty : last == (text, provisionalStart) { return nil }
        last = (text, provisionalStart)
        revision += 1
        return TranscriptRevision(revision: revision, text: text, provisionalStart: provisionalStart, final: final)
    }
}
