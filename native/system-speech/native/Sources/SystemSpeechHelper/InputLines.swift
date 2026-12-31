import Foundation

/// Splits stdin on LF only, so separators that JSON allows inside strings never end a request.
struct InputLines<Bytes: AsyncIteratorProtocol> where Bytes.Element == UInt8 {
    private var bytes: Bytes

    init(_ bytes: Bytes) {
        self.bytes = bytes
    }

    /// Returns the next line without its LF, or nil once the input has ended.
    mutating func next(limit: Int? = nil) async throws -> Data? {
        var line = Data()
        while let byte = try await bytes.next() {
            if byte == 0x0A { return line }
            if let limit, line.count >= limit { throw HelperError(code: .invalidRequest) }
            line.append(byte)
        }
        return line.isEmpty ? nil : line
    }

    mutating func rest() async throws -> Data {
        var data = Data()
        while let byte = try await bytes.next() {
            data.append(byte)
        }
        return data
    }
}
