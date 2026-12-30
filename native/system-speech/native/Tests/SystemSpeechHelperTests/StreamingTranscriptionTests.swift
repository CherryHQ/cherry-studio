import Foundation
import Testing
@testable import SystemSpeechHelper

private func pcm(_ startFrame: Int, _ samples: [Float]) -> Data {
    var bytes = Data()
    for sample in samples {
        var bits = sample.bitPattern.littleEndian
        withUnsafeBytes(of: &bits) { bytes.append(contentsOf: $0) }
    }
    return Data(#"{"type":"pcm","startFrame":\#(startFrame),"data":"\#(bytes.base64EncodedString())"}"#.utf8)
}

private func bytes(_ text: String) -> AsyncStream<UInt8>.AsyncIterator {
    AsyncStream<UInt8> { continuation in
        for byte in Data(text.utf8) { continuation.yield(byte) }
        continuation.finish()
    }.makeAsyncIterator()
}

@Suite("Streaming transcription wire contract")
struct StreamingTranscriptionTests {
    @Test
    func validatesTheStreamingRequest() throws {
        let json = #"{"operation":"transcribe_stream","locale":"zh-CN","sampleRate":16000}"#
        let command = try JSONDecoder().decode(NativeRequest.self, from: Data(json.utf8)).validated()
        guard case let .transcribeStream(locale, sampleRate) = command else {
            Issue.record("Expected transcribe_stream command")
            return
        }
        #expect(locale == "zh-CN")
        #expect(sampleRate == 16000)
        for invalid in [
            #"{"operation":"transcribe_stream","locale":"zh-CN"}"#,
            #"{"operation":"transcribe_stream","locale":"zh-CN","sampleRate":4000}"#,
            #"{"operation":"transcribe_stream","sampleRate":16000}"#,
        ] {
            #expect(throws: HelperError.self) {
                try JSONDecoder().decode(NativeRequest.self, from: Data(invalid.utf8)).validated()
            }
        }
    }

    @Test
    func keepsLineSeparatorsThatJsonAllowsInsideARequest() async throws {
        var lines = InputLines(bytes("{\"text\":\"a\u{2028}b\\r\"}\nsecond\r\nlast"))
        #expect(try await lines.next() == Data("{\"text\":\"a\u{2028}b\\r\"}".utf8))
        #expect(try await lines.next() == Data("second\r".utf8))
        #expect(try await lines.rest() == Data("last".utf8))
        #expect(try await lines.next() == nil)
    }

    @Test
    func rejectsALineLongerThanTheLimit() async throws {
        var lines = InputLines(bytes("12345\n"))
        await #expect(throws: HelperError.self) {
            _ = try await lines.next(limit: 4)
        }
    }

    @Test
    func decodesOrderedChunksUntilTheExactFrameCount() throws {
        var reader = PcmStreamReader()
        #expect(try reader.decode(pcm(0, [0.25, -0.5])) == [0.25, -0.5])
        #expect(try reader.decode(pcm(2, [0.75])) == [0.75])
        #expect(try reader.decode(Data(#"{"type":"end","frames":3}"#.utf8)) == nil)
        #expect(reader.ended)
        #expect(throws: HelperError.self) { try reader.decode(pcm(3, [0.1])) }
    }

    @Test(arguments: [
        pcm(1, [0.25]),
        pcm(0, [Float.nan]),
        pcm(0, Array(repeating: 0.1, count: 1601)),
        Data(#"{"type":"pcm","startFrame":0,"data":"AAA="}"#.utf8),
        Data(#"{"type":"end","frames":0}"#.utf8),
        Data(#"{"type":"format","sampleRate":16000}"#.utf8),
        Data("not json".utf8),
    ])
    func rejectsMalformedInput(line: Data) {
        var reader = PcmStreamReader()
        #expect(throws: HelperError.self) { try reader.decode(line) }
    }

    @Test
    func rejectsAnEndThatMissesFrames() throws {
        var reader = PcmStreamReader()
        _ = try reader.decode(pcm(0, [0.25, -0.5]))
        #expect(throws: HelperError.self) { try reader.decode(Data(#"{"type":"end","frames":3}"#.utf8)) }
        #expect(!reader.ended)
    }

    @Test
    func replacesVolatileTextAndAppendsFinalText() {
        var assembler = TranscriptAssembler()
        #expect(assembler.receive(text: "你", isFinal: false)
            == TranscriptRevision(revision: 1, text: "你", provisionalStart: 0, final: false))
        #expect(assembler.receive(text: "你好", isFinal: false)
            == TranscriptRevision(revision: 2, text: "你好", provisionalStart: 0, final: false))
        // The recogniser repeats an unchanged volatile result; it is not a new revision.
        #expect(assembler.receive(text: "你好", isFinal: false) == nil)
        #expect(assembler.receive(text: "你好😀。", isFinal: true)
            == TranscriptRevision(revision: 3, text: "你好😀。", provisionalStart: 5, final: false))
        #expect(assembler.receive(text: "再见", isFinal: false)
            == TranscriptRevision(revision: 4, text: "你好😀。再见", provisionalStart: 5, final: false))
        #expect(assembler.receive(text: "再见", isFinal: true)
            == TranscriptRevision(revision: 5, text: "你好😀。再见", provisionalStart: 7, final: false))
        #expect(assembler.finish()
            == TranscriptRevision(revision: 6, text: "你好😀。再见", provisionalStart: 7, final: true))
        #expect(assembler.finalized == "你好😀。再见")
    }

    @Test
    func reportsNothingForSilence() {
        var assembler = TranscriptAssembler()
        #expect(assembler.receive(text: "", isFinal: false) == nil)
        #expect(assembler.receive(text: "", isFinal: true) == nil)
        #expect(assembler.finish() == nil)
    }
}
