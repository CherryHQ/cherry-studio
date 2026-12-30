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
    private var last: (text: String, provisionalStart: Int)?

    /// A volatile result replaces the previous volatile text; a final result is appended for good.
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
        if !final, let last, last.text == text, last.provisionalStart == provisionalStart { return nil }
        if text.isEmpty { return nil }
        last = (text, provisionalStart)
        revision += 1
        return TranscriptRevision(revision: revision, text: text, provisionalStart: provisionalStart, final: final)
    }
}
