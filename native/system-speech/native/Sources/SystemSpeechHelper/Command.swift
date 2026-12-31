import Foundation

enum Operation: String, Codable, Sendable {
    case capabilities
    case resolveVoice = "resolve_voice"
    case listAsrLocales = "list_asr_locales"
    case installAsrAssets = "install_asr_assets"
    case transcribe
    case transcribeStream = "transcribe_stream"
    case synthesize
    case synthesizeStream = "synthesize_stream"
}

struct NativeRequest: Decodable, Sendable {
    let operation: Operation
    let locale: String?
    let confirmDownload: Bool?
    let inputPath: String?
    let voiceId: String?
    let text: String?
    let outputPath: String?
    let speed: Double?
    var sampleRate: Int? = nil
}

enum ValidatedCommand: Sendable {
    case capabilities(locale: String)
    case resolveVoice(locale: String?)
    case listAsrLocales
    case installAsrAssets(locale: String)
    case transcribe(locale: String, inputPath: String)
    case transcribeStream(locale: String, sampleRate: Int)
    case synthesizeStream(voiceId: String, text: String, speed: Double)
    case synthesize(voiceId: String, text: String, outputPath: String, speed: Double)
}

extension NativeRequest {
    func validated() throws -> ValidatedCommand {
        switch operation {
        case .resolveVoice:
            return .resolveVoice(locale: try locale.map { try required($0) })
        case .capabilities:
            return .capabilities(locale: try required(locale))
        case .listAsrLocales:
            return .listAsrLocales
        case .installAsrAssets:
            guard confirmDownload == true else { throw HelperError(code: .invalidRequest) }
            return .installAsrAssets(locale: try required(locale))
        case .transcribe:
            return .transcribe(locale: try required(locale), inputPath: try required(inputPath))
        case .transcribeStream:
            guard let sampleRate, (8000 ... 48000).contains(sampleRate) else {
                throw HelperError(code: .invalidRequest)
            }
            return .transcribeStream(locale: try required(locale), sampleRate: sampleRate)
        case .synthesizeStream:
            guard let speed, speed.isFinite, (0.5 ... 2.0).contains(speed) else {
                throw HelperError(code: .invalidRequest)
            }
            return .synthesizeStream(voiceId: try required(voiceId), text: try required(text), speed: speed)
        case .synthesize:
            guard let speed, speed.isFinite, (0.5 ... 2.0).contains(speed) else {
                throw HelperError(code: .invalidRequest)
            }
            return .synthesize(
                voiceId: try required(voiceId),
                text: try required(text),
                outputPath: try required(outputPath),
                speed: speed
            )
        }
    }

    private func required(_ value: String?) throws -> String {
        guard let value, !value.isEmpty else { throw HelperError(code: .invalidRequest) }
        return value
    }
}

enum ErrorCode: String, Encodable, Sendable {
    case unsupportedOs = "unsupported_os"
    case unsupportedLocale = "unsupported_locale"
    case assetRequired = "asset_required"
    case assetInstallationFailed = "asset_installation_failed"
    case localeLimitReached = "locale_limit_reached"
    case voiceUnavailable = "voice_unavailable"
    case transcriptionFailed = "transcription_failed"
    case synthesisFailed = "synthesis_failed"
    case cancelled
    case invalidRequest = "invalid_request"
    case nativeHelperFailed = "native_helper_failed"
}

struct HelperError: Error, Encodable, Sendable {
    let code: ErrorCode
    let message: String

    init(code: ErrorCode, message: String? = nil) {
        self.code = code
        self.message = message ?? code.rawValue
    }
}

struct FailureEnvelope: Encodable, Sendable {
    let ok = false
    let error: HelperError
}

struct SuccessEnvelope<Value: Encodable & Sendable>: Encodable, Sendable {
    let ok = true
    let value: Value
}

enum AppleAssetStatus: String, Encodable, Sendable {
    case unsupported
    case supported
    case downloading
    case installed
}

struct InstalledVoice: Encodable, Sendable {
    let id: String
    let name: String
    let locale: String
    let quality: Int
}

struct CapabilitiesResult: Encodable, Sendable {
    let osVersion: String
    let requestedLocale: String
    let supportedLocale: String?
    let appleAssetStatus: AppleAssetStatus
    let voices: [InstalledVoice]

    enum CodingKeys: String, CodingKey {
        case osVersion, requestedLocale, supportedLocale, appleAssetStatus, voices
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(osVersion, forKey: .osVersion)
        try container.encode(requestedLocale, forKey: .requestedLocale)
        try container.encode(supportedLocale, forKey: .supportedLocale)
        try container.encode(appleAssetStatus, forKey: .appleAssetStatus)
        try container.encode(voices, forKey: .voices)
    }
}

struct CapabilitiesSuccess: Encodable, Sendable {
    let operation = "capabilities"
    let result: CapabilitiesResult
}

struct AsrLocalesResult: Encodable, Sendable {
    let supported: [String]
    let installed: [String]
}

struct AsrLocalesSuccess: Encodable, Sendable {
    let operation = "list_asr_locales"
    let result: AsrLocalesResult
}

struct InstallAsrAssetsResult: Encodable, Sendable {
    let locale: String
    let status = "installed"
}

struct InstallAsrAssetsSuccess: Encodable, Sendable {
    let operation = "install_asr_assets"
    let result: InstallAsrAssetsResult
}

struct SynthesizeResult: Encodable, Sendable {
    let voiceId: String
    let outputPath: String
    let sampleRate: Int
    let channels: Int
    let frameCount: Int
}

struct SynthesizeSuccess: Encodable, Sendable {
    let operation = "synthesize"
    let result: SynthesizeResult
}

struct TranscribeResult: Encodable, Sendable {
    let locale: String
    let text: String
}

struct TranscribeSuccess: Encodable, Sendable {
    let operation = "transcribe"
    let result: TranscribeResult
}

struct TranscribeStreamSuccess: Encodable, Sendable {
    let operation = "transcribe_stream"
    let result: TranscribeResult
}

struct ResolveVoiceResult: Encodable, Sendable {
    let voice: InstalledVoice?

    enum CodingKeys: String, CodingKey { case voice }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(voice, forKey: .voice)
    }
}

struct ResolveVoiceSuccess: Encodable, Sendable {
    let operation = "resolve_voice"
    let result: ResolveVoiceResult
}
