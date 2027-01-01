import Foundation

/// Validates the stdin PCM contract: ordered mono Float32 chunks, then the exact frame count.
struct PcmStreamReader {
    static let maxFramesPerChunk = 1600
    static let maxLineBytes = 16384

    private(set) var frames = 0
    private(set) var ended = false

    /// Returns the samples of a `pcm` message, or nil for the closing `end` message.
    mutating func decode(_ line: Data) throws -> [Float]? {
        guard !ended, let message = try? JSONDecoder().decode(Message.self, from: line) else {
            throw HelperError(code: .invalidRequest)
        }
        switch message.type {
        case "pcm":
            guard message.startFrame == frames, message.frames == nil,
                  let encoded = message.data, let bytes = Data(base64Encoded: encoded),
                  !bytes.isEmpty, bytes.count % 4 == 0, bytes.count <= Self.maxFramesPerChunk * 4
            else { throw HelperError(code: .invalidRequest) }
            let samples = bytes.withUnsafeBytes { raw in
                (0 ..< bytes.count / 4).map { index in
                    Float(bitPattern: UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self)))
                }
            }
            guard samples.allSatisfy(\.isFinite) else { throw HelperError(code: .invalidRequest) }
            frames += samples.count
            return samples
        case "end":
            guard message.frames == frames, frames > 0, message.startFrame == nil, message.data == nil else {
                throw HelperError(code: .invalidRequest)
            }
            ended = true
            return nil
        default:
            throw HelperError(code: .invalidRequest)
        }
    }

    private struct Message: Decodable {
        let type: String
        let startFrame: Int?
        let data: String?
        let frames: Int?
    }
}
