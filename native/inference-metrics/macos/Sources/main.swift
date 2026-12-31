import Darwin
import Foundation
import IOKit

// MARK: - AppleSMC Reader (no sudo required on Apple Silicon)

private let kSMCSelector: UInt32 = 2
private let kSMCReadKey: UInt8 = 5
private let kSMCGetKeyFromIndex: UInt8 = 8
private let kSMCReadKeyInfo: UInt8 = 9

private struct SMCKeyDataVers {
    var major: UInt8 = 0
    var minor: UInt8 = 0
    var build: UInt8 = 0
    var reserved: UInt8 = 0
    var release: UInt16 = 0
}

private struct SMCKeyDataPLimit {
    var version: UInt16 = 0
    var length: UInt16 = 0
    var cpuPLimit: UInt32 = 0
    var gpuPLimit: UInt32 = 0
    var memPLimit: UInt32 = 0
}

private struct SMCKeyDataKeyInfo {
    var dataSize: UInt32 = 0
    var dataType: UInt32 = 0
    var dataAttributes: UInt8 = 0
    // Explicit tail padding so Swift matches C's 80-byte SMCKeyData_t layout.
    var _pad0: UInt8 = 0
    var _pad1: UInt8 = 0
    var _pad2: UInt8 = 0
}

private struct SMCKeyData {
    var key: UInt32 = 0
    var vers = SMCKeyDataVers()
    var pLimitData = SMCKeyDataPLimit()
    var keyInfo = SMCKeyDataKeyInfo()
    var result: UInt8 = 0
    var status: UInt8 = 0
    var data8: UInt8 = 0
    var data32: UInt32 = 0
    var bytes: (
        UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
        UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
        UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
        UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8
    ) = (
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    )
}

private func fourCharCode(_ key: String) -> UInt32 {
    var result: UInt32 = 0
    for byte in key.utf8.prefix(4) {
        result = (result << 8) | UInt32(byte)
    }
    return result
}

private final class SMCReader {
    private var conn: io_connect_t = 0
    private var keyInfoCache: [UInt32: SMCKeyDataKeyInfo] = [:]
    private var cpuKeys: [String] = []
    private var gpuKeys: [String] = []

    init() {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"))
        guard service != 0 else { return }
        defer { IOObjectRelease(service) }
        var connection: io_connect_t = 0
        if IOServiceOpen(service, mach_task_self_, 0, &connection) == KERN_SUCCESS {
            conn = connection
            discoverThermalKeys()
        }
    }

    private func discoverThermalKeys() {
        var infoInput = SMCKeyData()
        infoInput.key = fourCharCode("#KEY")
        infoInput.data8 = kSMCReadKeyInfo
        guard let infoOut = call(&infoInput), infoOut.keyInfo.dataSize == 4 else { return }

        var countInput = SMCKeyData()
        countInput.key = fourCharCode("#KEY")
        countInput.keyInfo.dataSize = 4
        countInput.data8 = kSMCReadKey
        guard let countOut = call(&countInput) else { return }
        let total =
            (UInt32(countOut.bytes.0) << 24)
            | (UInt32(countOut.bytes.1) << 16)
            | (UInt32(countOut.bytes.2) << 8)
            | UInt32(countOut.bytes.3)

        var discoveredCpu: [String] = []
        var discoveredGpu: [String] = []
        for idx in 0..<min(total, 4096) {
            var idxInput = SMCKeyData()
            idxInput.data8 = kSMCGetKeyFromIndex
            idxInput.data32 = idx
            guard let out = call(&idxInput) else { continue }
            let chars = [
                UInt8((out.key >> 24) & 0xff),
                UInt8((out.key >> 16) & 0xff),
                UInt8((out.key >> 8) & 0xff),
                UInt8(out.key & 0xff),
            ]
            guard let name = String(bytes: chars, encoding: .ascii) else { continue }
            if name.hasPrefix("Tp") || name.hasPrefix("Te") {
                discoveredCpu.append(name)
            } else if name.hasPrefix("Tg") {
                discoveredGpu.append(name)
            }
        }
        cpuKeys = discoveredCpu
        gpuKeys = discoveredGpu
    }

    deinit {
        if conn != 0 {
            IOServiceClose(conn)
        }
    }

    private func call(_ input: inout SMCKeyData) -> SMCKeyData? {
        guard conn != 0 else { return nil }
        var output = SMCKeyData()
        var outputSize = MemoryLayout<SMCKeyData>.stride
        let kr = IOConnectCallStructMethod(
            conn,
            kSMCSelector,
            &input,
            MemoryLayout<SMCKeyData>.stride,
            &output,
            &outputSize
        )
        return kr == KERN_SUCCESS ? output : nil
    }

    private func readTemperature(_ name: String) -> Double? {
        let code = fourCharCode(name)
        let info: SMCKeyDataKeyInfo
        if let cached = keyInfoCache[code] {
            info = cached
        } else {
            var infoInput = SMCKeyData()
            infoInput.key = code
            infoInput.data8 = kSMCReadKeyInfo
            guard let infoOut = call(&infoInput), infoOut.keyInfo.dataSize > 0 else { return nil }
            info = infoOut.keyInfo
            keyInfoCache[code] = info
        }

        var readInput = SMCKeyData()
        readInput.key = code
        readInput.keyInfo.dataSize = info.dataSize
        readInput.data8 = kSMCReadKey
        guard let out = call(&readInput) else { return nil }

        let type = info.dataType
        let fltType = fourCharCode("flt ")
        let sp78Type = fourCharCode("sp78")
        let value: Double
        if type == fltType, info.dataSize == 4 {
            let bits =
                UInt32(out.bytes.0)
                | (UInt32(out.bytes.1) << 8)
                | (UInt32(out.bytes.2) << 16)
                | (UInt32(out.bytes.3) << 24)
            value = Double(Float(bitPattern: bits))
        } else if type == sp78Type, info.dataSize == 2 {
            let raw = Int16(bitPattern: (UInt16(out.bytes.0) << 8) | UInt16(out.bytes.1))
            value = Double(raw) / 256.0
        } else {
            return nil
        }

        guard value.isFinite, value > 10.0, value < 125.0 else { return nil }
        return value
    }

    func sampleTemperatures() -> (cpuTemp: Double?, gpuTemp: Double?) {
        let cpuValues = cpuKeys.compactMap(readTemperature)
        let gpuValues = gpuKeys.compactMap(readTemperature)
        let cpuAvg = cpuValues.isEmpty ? nil : cpuValues.reduce(0, +) / Double(cpuValues.count)
        let gpuAvg = gpuValues.isEmpty ? nil : gpuValues.reduce(0, +) / Double(gpuValues.count)
        return (cpuAvg, gpuAvg)
    }
}

// MARK: - IOKit GPU & Per-PID Attribution

private func readHostGpu() -> (utilization: Double?, gpuBytes: UInt64?) {
    var iterator: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &iterator) == KERN_SUCCESS else {
        return (nil, nil)
    }
    defer { IOObjectRelease(iterator) }

    var bestUtil: Double?
    var bestBytes: UInt64?
    while case let entry = IOIteratorNext(iterator), entry != 0 {
        defer { IOObjectRelease(entry) }
        var propsRef: Unmanaged<CFMutableDictionary>?
        guard IORegistryEntryCreateCFProperties(entry, &propsRef, kCFAllocatorDefault, 0) == KERN_SUCCESS,
              let props = propsRef?.takeRetainedValue() as? [String: Any],
              let stats = props["PerformanceStatistics"] as? [String: Any]
        else { continue }

        if let util = (stats["Device Utilization %"] as? NSNumber)?.doubleValue, util >= 0, util <= 100 {
            bestUtil = max(bestUtil ?? 0, util)
        }
        if let bytes = (stats["In use system memory"] as? NSNumber)?.uint64Value {
            bestBytes = max(bestBytes ?? 0, bytes)
        } else if let bytes = (stats["Alloc system memory"] as? NSNumber)?.uint64Value {
            bestBytes = max(bestBytes ?? 0, bytes)
        }
    }
    return (bestUtil, bestBytes)
}

private func readProcessGpuTimes(targetPids: Set<Int32>) -> [Int32: UInt64] {
    guard !targetPids.isEmpty else { return [:] }
    var iterator: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("AGXDeviceUserClient"), &iterator) == KERN_SUCCESS else {
        return [:]
    }
    defer { IOObjectRelease(iterator) }

    var totals: [Int32: UInt64] = [:]
    while case let entry = IOIteratorNext(iterator), entry != 0 {
        defer { IOObjectRelease(entry) }
        var propsRef: Unmanaged<CFMutableDictionary>?
        guard IORegistryEntryCreateCFProperties(entry, &propsRef, kCFAllocatorDefault, 0) == KERN_SUCCESS,
              let props = propsRef?.takeRetainedValue() as? [String: Any],
              let creator = props["IOUserClientCreator"] as? String,
              creator.hasPrefix("pid ")
        else { continue }

        let rest = creator.dropFirst(4)
        guard let comma = rest.firstIndex(of: ","),
              let pid = Int32(rest[..<comma]),
              targetPids.contains(pid)
        else { continue }

        if let usage = props["AppUsage"] as? [[String: Any]] {
            var sum: UInt64 = 0
            for item in usage {
                if let gpuTime = (item["accumulatedGPUTime"] as? NSNumber)?.uint64Value {
                    sum &+= gpuTime
                }
            }
            totals[pid, default: 0] &+= sum
        }
    }
    return totals
}

private let timebaseInfo: mach_timebase_info_data_t = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return info
}()

private func machTicksToNs(_ ticks: UInt64) -> UInt64 {
    guard timebaseInfo.denom != 0 else { return ticks }
    return (ticks / UInt64(timebaseInfo.denom)) &* UInt64(timebaseInfo.numer)
}

private struct ProcessSample: Encodable {
    let memoryBytes: UInt64
    let cpuNs: UInt64
    let gpuNs: UInt64?
}

private func readProcessRusage(_ pid: Int32) -> (memoryBytes: UInt64, cpuNs: UInt64)? {
    var usage = rusage_info_v4()
    let rc = withUnsafeMutablePointer(to: &usage) { ptr in
        ptr.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { rusagePtr in
            proc_pid_rusage(pid, RUSAGE_INFO_V4, rusagePtr)
        }
    }
    guard rc == 0 else { return nil }
    let cpuNs = machTicksToNs(usage.ri_user_time &+ usage.ri_system_time)
    return (usage.ri_phys_footprint, cpuNs)
}

// MARK: - libIOReport ANE Power & Bandwidth Reader (no sudo required)

private final class IOReportReader {
    private typealias CopyChannelsFn = @convention(c) (CFString?, CFString?, UInt64, UInt64, UInt64) -> Unmanaged<CFDictionary>?
    private typealias MergeChannelsFn = @convention(c) (CFMutableDictionary, CFDictionary, CFTypeRef?) -> Void
    private typealias CreateSubFn = @convention(c) (
        UnsafeMutableRawPointer?,
        CFMutableDictionary,
        UnsafeMutablePointer<Unmanaged<CFMutableDictionary>?>,
        UInt64,
        CFTypeRef?
    ) -> UnsafeMutableRawPointer?
    private typealias CreateSamplesFn = @convention(c) (UnsafeMutableRawPointer, CFMutableDictionary, CFTypeRef?) -> Unmanaged<CFDictionary>?
    private typealias CreateDeltaFn = @convention(c) (CFDictionary, CFDictionary, CFTypeRef?) -> Unmanaged<CFDictionary>?
    private typealias SimpleGetIntFn = @convention(c) (CFDictionary, Int32) -> Int64
    private typealias GetNameFn = @convention(c) (CFDictionary) -> Unmanaged<CFString>?

    private var lib: UnsafeMutableRawPointer?
    private var subscription: UnsafeMutableRawPointer?
    private var subbedChannels: CFMutableDictionary?
    private var createSamplesFn: CreateSamplesFn?
    private var createDeltaFn: CreateDeltaFn?
    private var getSimpleFn: SimpleGetIntFn?
    private var getChannelNameFn: GetNameFn?
    private var getGroupFn: GetNameFn?
    private var getUnitFn: GetNameFn?
    private var lastSample: CFDictionary?
    private var lastTimestamp: TimeInterval = 0

    init() {
        guard let handle = dlopen("/usr/lib/libIOReport.dylib", RTLD_NOW) else { return }
        lib = handle
        guard let pCopy = dlsym(handle, "IOReportCopyChannelsInGroup"),
              let pMerge = dlsym(handle, "IOReportMergeChannels"),
              let pCreateSub = dlsym(handle, "IOReportCreateSubscription"),
              let pCreateSamples = dlsym(handle, "IOReportCreateSamples"),
              let pCreateDelta = dlsym(handle, "IOReportCreateSamplesDelta"),
              let pGetSimple = dlsym(handle, "IOReportSimpleGetIntegerValue"),
              let pGetName = dlsym(handle, "IOReportChannelGetChannelName"),
              let pGetGroup = dlsym(handle, "IOReportChannelGetGroup"),
              let pGetUnit = dlsym(handle, "IOReportChannelGetUnitLabel")
        else { return }

        let copyChannels = unsafeBitCast(pCopy, to: CopyChannelsFn.self)
        let mergeChannels = unsafeBitCast(pMerge, to: MergeChannelsFn.self)
        let createSub = unsafeBitCast(pCreateSub, to: CreateSubFn.self)
        createSamplesFn = unsafeBitCast(pCreateSamples, to: CreateSamplesFn.self)
        createDeltaFn = unsafeBitCast(pCreateDelta, to: CreateDeltaFn.self)
        getSimpleFn = unsafeBitCast(pGetSimple, to: SimpleGetIntFn.self)
        getChannelNameFn = unsafeBitCast(pGetName, to: GetNameFn.self)
        getGroupFn = unsafeBitCast(pGetGroup, to: GetNameFn.self)
        getUnitFn = unsafeBitCast(pGetUnit, to: GetNameFn.self)

        guard let energy = copyChannels("Energy Model" as CFString, nil, 0, 0, 0)?.takeRetainedValue(),
              let merged = CFDictionaryCreateMutableCopy(kCFAllocatorDefault, 0, energy)
        else { return }
        if let amc = copyChannels("AMC Stats" as CFString, nil, 0, 0, 0)?.takeRetainedValue() {
            mergeChannels(merged, amc, nil)
        }

        var outSubbed: Unmanaged<CFMutableDictionary>?
        guard let sub = createSub(nil, merged, &outSubbed, 0, nil),
              let subDict = outSubbed?.takeRetainedValue()
        else { return }
        subscription = sub
        subbedChannels = subDict
        lastSample = createSamplesFn?(sub, subDict, nil)?.takeRetainedValue()
        lastTimestamp = Date().timeIntervalSince1970
    }

    func sampleAne() -> (powerWatts: Double?, readBps: Double?, writeBps: Double?) {
        guard let sub = subscription,
              let subDict = subbedChannels,
              let createSamples = createSamplesFn,
              let createDelta = createDeltaFn,
              let getSimple = getSimpleFn,
              let getName = getChannelNameFn,
              let getGroup = getGroupFn,
              let getUnit = getUnitFn
        else { return (nil, nil, nil) }

        let now = Date().timeIntervalSince1970
        guard let current = createSamples(sub, subDict, nil)?.takeRetainedValue() else {
            return (nil, nil, nil)
        }
        defer {
            lastSample = current
            lastTimestamp = now
        }
        guard let previous = lastSample else { return (nil, nil, nil) }
        let elapsed = now - lastTimestamp
        guard elapsed > 0.001,
              let delta = createDelta(previous, current, nil)?.takeRetainedValue() as? NSDictionary,
              let channels = delta["IOReportChannels"] as? [NSDictionary]
        else { return (nil, nil, nil) }

        var aneWatts: Double?
        var aneReadBps: Double?
        var aneWriteBps: Double?

        for item in channels {
            let group = (getGroup(item)?.takeUnretainedValue() as String?) ?? ""
            let name = (getName(item)?.takeUnretainedValue() as String?) ?? ""
            let unit = ((getUnit(item)?.takeUnretainedValue() as String?) ?? "").trimmingCharacters(in: .whitespaces)

            if group == "Energy Model", name == "ANE" {
                let raw = Double(max(0, getSimple(item, 0)))
                let joules: Double
                switch unit {
                case "nJ": joules = raw / 1e9
                case "uJ": joules = raw / 1e6
                case "mJ": joules = raw / 1e3
                default: joules = raw / 1e3
                }
                aneWatts = joules / elapsed
            } else if group == "AMC Stats", name == "ANE DCS RD" {
                let bytes = Double(max(0, getSimple(item, 0)))
                aneReadBps = bytes / elapsed
            } else if group == "AMC Stats", name == "ANE DCS WR" {
                let bytes = Double(max(0, getSimple(item, 0)))
                aneWriteBps = bytes / elapsed
            }
        }
        return (aneWatts, aneReadBps, aneWriteBps)
    }
}

// MARK: - NDJSON Protocol Loop

private struct SampleRequest: Decodable {
    let op: String
    let pids: [Int32]?
}

private struct SampleResponse: Encodable {
    let timestampMs: Int64
    let cpuTemp: Double?
    let gpuTemp: Double?
    let gpu: Double?
    let gpuBytes: UInt64?
    let anePowerWatts: Double?
    let aneReadBps: Double?
    let aneWriteBps: Double?
    let processes: [String: ProcessSample]
}

private let smc = SMCReader()
private let ioReport = IOReportReader()
private let decoder = JSONDecoder()
private let encoder = JSONEncoder()

while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let req = try? decoder.decode(SampleRequest.self, from: data)
    else { continue }

    if req.op == "quit" { break }
    guard req.op == "sample" else { continue }

    let pids = Set((req.pids ?? []).filter { $0 > 0 })
    let temps = smc.sampleTemperatures()
    let hostGpu = readHostGpu()
    let ane = ioReport.sampleAne()
    let gpuTimes = readProcessGpuTimes(targetPids: pids)

    var processes: [String: ProcessSample] = [:]
    for pid in pids {
        if let usage = readProcessRusage(pid) {
            processes[String(pid)] = ProcessSample(
                memoryBytes: usage.memoryBytes,
                cpuNs: usage.cpuNs,
                gpuNs: gpuTimes[pid]
            )
        }
    }

    let response = SampleResponse(
        timestampMs: Int64(Date().timeIntervalSince1970 * 1000),
        cpuTemp: temps.cpuTemp,
        gpuTemp: temps.gpuTemp,
        gpu: hostGpu.utilization,
        gpuBytes: hostGpu.gpuBytes,
        anePowerWatts: ane.powerWatts,
        aneReadBps: ane.readBps,
        aneWriteBps: ane.writeBps,
        processes: processes
    )
    if let encoded = try? encoder.encode(response), let json = String(data: encoded, encoding: .utf8) {
        print(json)
        fflush(stdout)
    }
}
