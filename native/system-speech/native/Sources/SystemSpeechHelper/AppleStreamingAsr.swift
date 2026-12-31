import AVFAudio
import Foundation
import Speech

/// Writes one NDJSON message per call; callers never write concurrently.
struct NdjsonWriter: Sendable {
    let output: FileHandle

    func write<Value: Encodable>(_ value: Value) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        var data = try encoder.encode(value)
        data.append(0x0A)
        try output.write(contentsOf: data)
    }
}

private struct StreamReady: Encodable {
    let type = "ready"
}

/// Converts mono Float32 chunks to the format the analyzer asked for, keeping resampler state.
private final class PcmConverter {
    private let source: AVAudioFormat
    private let target: AVAudioFormat
    private let converter: AVAudioConverter?

    init(source: AVAudioFormat, target: AVAudioFormat) throws {
        self.source = source
        self.target = target
        if source == target {
            converter = nil
        } else {
            guard let converter = AVAudioConverter(from: source, to: target) else {
                throw HelperError(code: .transcriptionFailed)
            }
            self.converter = converter
        }
    }

    func convert(_ samples: [Float]) throws -> AVAudioPCMBuffer? {
        guard let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = input.floatChannelData
        else { throw HelperError(code: .transcriptionFailed) }
        samples.withUnsafeBufferPointer { channel[0].update(from: $0.baseAddress!, count: samples.count) }
        input.frameLength = AVAudioFrameCount(samples.count)
        guard let converter else { return input }

        let capacity = AVAudioFrameCount((Double(samples.count) * target.sampleRate / source.sampleRate).rounded(.up)) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else {
            throw HelperError(code: .transcriptionFailed)
        }
        nonisolated(unsafe) var pending: AVAudioPCMBuffer? = input
        var failure: NSError?
        let status = converter.convert(to: output, error: &failure) { _, inputStatus in
            guard let buffer = pending else {
                inputStatus.pointee = .noDataNow
                return nil
            }
            pending = nil
            inputStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, failure == nil else { throw HelperError(code: .transcriptionFailed) }
        return output.frameLength > 0 ? output : nil
    }
}

@available(macOS 26.0, *)
enum AppleStreamingAsr {
    // 4 x 100 ms chunks keeps the helper bounded so slow analysis pushes back to stdin.
    static let maxBufferedChunks = 4

    static func feedPcmStream<Bytes: AsyncIteratorProtocol, Output: Sendable>(
        input: inout InputLines<Bytes>,
        queue: BoundedAsyncQueue<Output>,
        transform: ([Float]) throws -> Output?
    ) async throws where Bytes.Element == UInt8 {
        var reader = PcmStreamReader()
        while let line = try await input.next(limit: PcmStreamReader.maxLineBytes) {
            guard let samples = try reader.decode(line) else { break }
            if let item = try transform(samples) {
                try await queue.push(item)
            }
        }
        guard reader.ended else { throw HelperError(code: .invalidRequest) }
        queue.finish()
    }

    /// Announces `ready`, then reads PCM from stdin and writes a revision whenever the transcript changes.
    static func transcribe<Bytes: AsyncIteratorProtocol>(
        locale identifier: String,
        sampleRate: Int,
        input: inout InputLines<Bytes>,
        output: FileHandle = .standardOutput
    ) async throws where Bytes.Element == UInt8 {
        guard let supported = await SpeechTranscriber.supportedLocale(
            equivalentTo: Locale(identifier: identifier)
        ) else {
            throw HelperError(code: .unsupportedLocale)
        }

        let transcriber = SpeechTranscriber(locale: supported, preset: .progressiveTranscription)
        guard await AssetInventory.status(forModules: [transcriber]) == .installed else {
            throw HelperError(code: .assetRequired)
        }
        guard let source = AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate), channels: 1, interleaved: false
        ), let target = await SpeechAnalyzer.bestAvailableAudioFormat(
            compatibleWith: [transcriber], considering: source
        ) else {
            throw HelperError(code: .transcriptionFailed)
        }

        let converter = try PcmConverter(source: source, target: target)
        let writer = NdjsonWriter(output: output)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let audio = BoundedAsyncQueue<AnalyzerInput>(capacity: maxBufferedChunks)
        let results = Task { () throws -> String in
            defer { audio.closeIfOpen(error: HelperError(code: .transcriptionFailed)) }
            do {
                var assembler = TranscriptAssembler()
                for try await result in transcriber.results {
                    let text = String(result.text.characters)
                    if let revision = assembler.receive(text: text, isFinal: result.isFinal) {
                        try writer.write(revision)
                    }
                }
                if let revision = assembler.finish() { try writer.write(revision) }
                return assembler.finalized
            } catch {
                audio.close(error: error)
                throw error
            }
        }

        do {
            try await analyzer.start(inputSequence: audio)
            try writer.write(StreamReady())
            try await feedPcmStream(input: &input, queue: audio) { samples in
                guard let buffer = try converter.convert(samples) else { return nil }
                return AnalyzerInput(buffer: buffer)
            }
            try await analyzer.finalizeAndFinishThroughEndOfInput()
            let text = try await results.value
            try writer.write(
                SuccessEnvelope(
                    value: TranscribeStreamSuccess(
                        result: TranscribeResult(locale: supported.identifier, text: text)
                    )
                )
            )
        } catch {
            audio.close(error: error)
            results.cancel()
            await analyzer.cancelAndFinishNow()
            if let error = error as? HelperError { throw error }
            if error is CancellationError { throw HelperError(code: .cancelled) }
            throw HelperError(code: .transcriptionFailed)
        }
    }
}
