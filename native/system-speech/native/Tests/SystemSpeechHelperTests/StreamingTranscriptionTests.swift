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

private final class ScriptedLines: AsyncIteratorProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private let lines: [Data]
    private var lineIndex = 0
    private var byteIndex = 0
    private var startedCount = 0

    init(_ lines: [Data]) {
        self.lines = lines.map { line in
            var copy = line
            copy.append(0x0A)
            return copy
        }
    }

    var linesStarted: Int {
        lock.lock()
        defer { lock.unlock() }
        return startedCount
    }

    private func nextByte() -> UInt8? {
        lock.lock()
        defer { lock.unlock() }
        guard lineIndex < lines.count else { return nil }
        if byteIndex == 0 {
            startedCount += 1
        }
        let byte = lines[lineIndex][byteIndex]
        byteIndex += 1
        if byteIndex == lines[lineIndex].count {
            lineIndex += 1
            byteIndex = 0
        }
        return byte
    }

    func next() async -> UInt8? {
        nextByte()
    }
}

private func waitUntil(_ condition: @escaping @Sendable () -> Bool) async throws {
    for _ in 0 ..< 200 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(5))
    }
    Issue.record("Timed out waiting for expected queue state")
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
    func reportsRevokedTextAsAnEmptyRevision() {
        var assembler = TranscriptAssembler()
        #expect(assembler.receive(text: "um", isFinal: false)
            == TranscriptRevision(revision: 1, text: "um", provisionalStart: 0, final: false))
        #expect(assembler.receive(text: "", isFinal: false)
            == TranscriptRevision(revision: 2, text: "", provisionalStart: 0, final: false))
        #expect(assembler.receive(text: "", isFinal: true) == nil)
        #expect(assembler.receive(text: "Hello", isFinal: true)
            == TranscriptRevision(revision: 3, text: "Hello", provisionalStart: 5, final: false))
        #expect(assembler.receive(text: " um", isFinal: false)
            == TranscriptRevision(revision: 4, text: "Hello um", provisionalStart: 5, final: false))
        #expect(assembler.receive(text: "", isFinal: true)
            == TranscriptRevision(revision: 5, text: "Hello", provisionalStart: 5, final: false))
        #expect(assembler.finish()
            == TranscriptRevision(revision: 6, text: "Hello", provisionalStart: 5, final: true))
    }

    @Test
    func endsWithoutAFinalRevisionWhenEverythingWasRevoked() {
        var assembler = TranscriptAssembler()
        _ = assembler.receive(text: "um", isFinal: false)
        _ = assembler.receive(text: "", isFinal: true)
        #expect(assembler.finish() == nil)
        #expect(assembler.finalized.isEmpty)
    }

    @Test
    func reportsNothingForSilence() {
        var assembler = TranscriptAssembler()
        #expect(assembler.receive(text: "", isFinal: false) == nil)
        #expect(assembler.receive(text: "", isFinal: true) == nil)
        #expect(assembler.finish() == nil)
    }

    @Test
    @available(macOS 26.0, *)
    func suspendsFeedAtCapacityAndPreservesFifoOrder() async throws {
        let queue = BoundedAsyncQueue<[Float]>(capacity: 2)
        let scripted = ScriptedLines([
            pcm(0, [0]),
            pcm(1, [1]),
            pcm(2, [2]),
            pcm(3, [3]),
            pcm(4, [4]),
            Data(#"{"type":"end","frames":5}"#.utf8),
        ])
        let producer = Task {
            var input = InputLines(scripted)
            try await AppleStreamingAsr.feedPcmStream(input: &input, queue: queue) { $0 }
        }

        try await waitUntil { scripted.linesStarted == 3 }
        try await Task.sleep(for: .milliseconds(40))
        #expect(scripted.linesStarted == 3)

        var received: [[Float]] = []
        for await chunk in queue {
            received.append(chunk)
        }
        try await producer.value
        #expect(received == [[0], [1], [2], [3], [4]])
        #expect(scripted.linesStarted == 6)
    }

    @Test
    @available(macOS 26.0, *)
    func wakesParkedProducerWithConsumerError() async throws {
        let queue = BoundedAsyncQueue<[Float]>(capacity: 2)
        let scripted = ScriptedLines([
            pcm(0, [0]),
            pcm(1, [1]),
            pcm(2, [2]),
            pcm(3, [3]),
            Data(#"{"type":"end","frames":4}"#.utf8),
        ])
        let producer = Task {
            var input = InputLines(scripted)
            try await AppleStreamingAsr.feedPcmStream(input: &input, queue: queue) { $0 }
        }

        try await waitUntil { scripted.linesStarted == 3 }
        queue.close(error: HelperError(code: .transcriptionFailed))

        await #expect {
            try await producer.value
        } throws: { error in
            (error as? HelperError)?.code == .transcriptionFailed
        }
        #expect(scripted.linesStarted == 3)
    }

    @Test
    @available(macOS 26.0, *)
    func wakesParkedProducerOnProducerCancellation() async throws {
        let queue = BoundedAsyncQueue<[Float]>(capacity: 2)
        let scripted = ScriptedLines([
            pcm(0, [0]),
            pcm(1, [1]),
            pcm(2, [2]),
            pcm(3, [3]),
            Data(#"{"type":"end","frames":4}"#.utf8),
        ])
        let producer = Task {
            var input = InputLines(scripted)
            try await AppleStreamingAsr.feedPcmStream(input: &input, queue: queue) { $0 }
        }

        try await waitUntil { scripted.linesStarted == 3 }
        producer.cancel()

        await #expect(throws: CancellationError.self) {
            try await producer.value
        }
        #expect(scripted.linesStarted == 3)
    }

    @Test
    @available(macOS 26.0, *)
    func wakesParkedProducerOnConsumerCancellation() async throws {
        let queue = BoundedAsyncQueue<[Float]>(capacity: 2)
        let scripted = ScriptedLines([
            pcm(0, [0]),
            pcm(1, [1]),
            pcm(2, [2]),
            pcm(3, [3]),
            Data(#"{"type":"end","frames":4}"#.utf8),
        ])
        let producer = Task {
            var input = InputLines(scripted)
            try await AppleStreamingAsr.feedPcmStream(input: &input, queue: queue) { $0 }
        }

        try await waitUntil { scripted.linesStarted == 3 }
        let consumer = Task { () -> [Float]? in
            var iterator = queue.makeAsyncIterator()
            withUnsafeCurrentTask { $0?.cancel() }
            return await iterator.next()
        }

        #expect(await consumer.value == nil)
        await #expect(throws: CancellationError.self) {
            try await producer.value
        }
    }

    @Test
    @available(macOS 26.0, *)
    func wakesParkedProducerWhenIteratorDropsEarly() async throws {
        let queue = BoundedAsyncQueue<[Float]>(capacity: 2)
        let scripted = ScriptedLines([
            pcm(0, [0]),
            pcm(1, [1]),
            pcm(2, [2]),
            pcm(3, [3]),
            Data(#"{"type":"end","frames":4}"#.utf8),
        ])
        var iterator: BoundedAsyncQueue<[Float]>.Iterator? = queue.makeAsyncIterator()
        #expect(iterator != nil)
        let producer = Task {
            var input = InputLines(scripted)
            try await AppleStreamingAsr.feedPcmStream(input: &input, queue: queue) { $0 }
        }

        try await waitUntil { scripted.linesStarted == 3 }
        iterator = nil

        await #expect {
            try await producer.value
        } throws: { error in
            (error as? HelperError)?.code == .transcriptionFailed
        }
        #expect(scripted.linesStarted == 3)
    }

    @Test
    func unblocksWaitingConsumerOnProducerError() async {
        let queue = BoundedAsyncQueue<[Float]>(capacity: 2)
        let consumer = Task {
            await queue.next()
        }
        try? await Task.sleep(for: .milliseconds(20))
        queue.close(error: HelperError(code: .invalidRequest))
        #expect(await consumer.value == nil)
    }
}
