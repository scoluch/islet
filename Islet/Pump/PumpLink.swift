import Foundation
import IsletKit
import Observation
import os
import UIKit

/// What this phone does with the insulin pump.
enum DeviceRole: String, CaseIterable, Identifiable {
    /// Shows glucose and, if another phone shares it, pump data.
    case viewer
    /// The phone paired with the pump: also listens to the pump and shares its data.
    case pump

    static let storageKey = "role"
    var id: String { rawValue }

    var label: String {
        switch self {
        case .viewer: "View glucose"
        case .pump: "Paired with the pump"
        }
    }

    static var stored: DeviceRole {
        UserDefaults.standard.string(forKey: storageKey).flatMap(DeviceRole.init(rawValue:)) ?? .viewer
    }
}

/// On the pump phone: listens to the pump (`PumpListener`) and uploads what it hears to the
/// push server, which decodes it for every phone on the same Dexcom account.
///
/// Messages queue on disk and go up in batches, about two seconds after the pump goes quiet,
/// inside a background task so an upload can finish after a Bluetooth wake. Failed uploads stay
/// queued for the next wake. Therapy settings (profiles, limits, versions) never leave the phone.
@MainActor @Observable
final class PumpLink {
    private(set) var role: DeviceRole
    private(set) var listenerState: PumpListener.State?
    private(set) var lastMessageAt: Date?
    private(set) var lastUploadAt: Date?
    private(set) var lastError: String?
    var pendingCount: Int { pending.messages.count + pending.events.count }

    /// Whether uploads may go out (signed in to a live account with a push server).
    var canUpload: () -> Bool = { false }
    /// Called after a successful upload, so the store can refresh its pump view.
    var onUploaded: () -> Void = {}

    private struct Pending: Codable {
        var messages: [Message] = []
        var events: [Event] = []
    }

    private struct Message: Codable {
        var ch: String
        var op: Int8
        var tx: UInt8
        var cargo: String
        var at: Int
    }

    private struct Event: Codable {
        var bits: UInt32
        var at: Int
    }

    /// Profiles, settings and version replies: kept on the phone.
    private static let privateOpcodes: Set<Int8> = [63, 65, 67, 87, 89, -117, -115, -59]
    private static let maxAge: TimeInterval = 24 * 3600
    private static let maxPending = 5000
    private static let batchSize = 500

    private let server: ServerSync
    private var listener: PumpListener?
    private var pending = Pending()
    private var flushTask: Task<Void, Never>?
    private var uploading = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private let log = Logger(subsystem: "Islet", category: "pump-link")

    private static let queueURL: URL = {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appending(path: "pump-queue.json")
    }()

    init(server: ServerSync) {
        self.server = server
        role = DeviceRole.stored
        if let data = try? Data(contentsOf: Self.queueURL),
           let saved = try? JSONDecoder().decode(Pending.self, from: data) {
            pending = saved
        }
        if role == .pump { startListening() }
    }

    func setRole(_ newRole: DeviceRole) {
        guard newRole != role else { return }
        role = newRole
        UserDefaults.standard.set(newRole.rawValue, forKey: DeviceRole.storageKey)
        if newRole == .pump {
            startListening()
        } else {
            listener?.stop()
            listener = nil
            listenerState = nil
            pending = Pending()
            save()
        }
    }

    /// Try to send whatever is queued, e.g. after signing in or when the app comes to the foreground.
    func flushSoon() {
        guard !pending.messages.isEmpty || !pending.events.isEmpty else { return }
        scheduleFlush()
    }

    private func startListening() {
        guard listener == nil else { return }
        listener = PumpListener(handlers: .init(
            message: { [weak self] channel, message, date in
                Task { @MainActor in self?.received(channel, message, at: date) }
            },
            events: { [weak self] bits, date in
                Task { @MainActor in self?.received(events: bits, at: date) }
            },
            state: { [weak self] state in
                Task { @MainActor in self?.listenerState = state }
            }))
    }

    private func received(_ channel: PumpListener.Channel, _ message: PumpMessage, at date: Date) {
        lastMessageAt = date
        if channel == .status, Self.privateOpcodes.contains(message.opcode) { return }
        pending.messages.append(.init(ch: channel.rawValue, op: message.opcode, tx: message.txId,
                                      cargo: message.cargoHex, at: Int(date.timeIntervalSince1970)))
        enqueued()
    }

    private func received(events bits: UInt32, at date: Date) {
        lastMessageAt = date
        pending.events.append(.init(bits: bits, at: Int(date.timeIntervalSince1970)))
        enqueued()
    }

    private func enqueued() {
        trim()
        save()
        scheduleFlush()
    }

    private func trim() {
        let cutoff = Int(Date.now.timeIntervalSince1970 - Self.maxAge)
        pending.messages.removeAll { $0.at < cutoff }
        pending.events.removeAll { $0.at < cutoff }
        if pending.messages.count > Self.maxPending {
            pending.messages.removeFirst(pending.messages.count - Self.maxPending)
        }
        if pending.events.count > Self.maxPending {
            pending.events.removeFirst(pending.events.count - Self.maxPending)
        }
    }

    private func save() {
        do {
            try JSONEncoder().encode(pending).write(to: Self.queueURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            log.error("couldn't save the upload queue: \(error.localizedDescription, privacy: .public)")
        }
    }

    // MARK: - Uploading

    private func scheduleFlush() {
        holdBackgroundTime()
        flushTask?.cancel()
        flushTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            await self?.flush()
        }
    }

    private func flush() async {
        defer { if !uploading { releaseBackgroundTime() } }
        guard !uploading, canUpload(), server.isConfigured else { return }
        uploading = true
        defer { uploading = false }

        while !pending.messages.isEmpty || !pending.events.isEmpty {
            let messages = Array(pending.messages.prefix(Self.batchSize))
            let events = Array(pending.events.prefix(Self.batchSize))
            let body: [String: Any] = [
                "utcOffset": TimeZone.current.secondsFromGMT(),
                "messages": messages.map { ["ch": $0.ch, "op": $0.op, "tx": $0.tx, "cargo": $0.cargo, "at": $0.at] },
                "events": events.map { ["bits": $0.bits, "at": $0.at] },
            ]
            switch await server.uploadPump(body) {
            case .success:
                pending.messages.removeFirst(messages.count)
                pending.events.removeFirst(events.count)
                save()
                lastUploadAt = .now
                lastError = nil
            case let .failure(message):
                lastError = message
                return // Kept for the next wake.
            }
        }
        onUploaded()
    }

    /// Ask iOS for time to finish an upload after a Bluetooth wake.
    private func holdBackgroundTime() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Pump upload") { [weak self] in
            MainActor.assumeIsolated { self?.releaseBackgroundTime() }
        }
    }

    private func releaseBackgroundTime() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }
}
