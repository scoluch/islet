import BackgroundTasks
import Foundation
import IsletKit
import Observation
import os
import WidgetKit

/// App state: account, readings, settings, polling. Drives the Live Activity after every refresh.
@MainActor @Observable
final class GlucoseStore {
    static let shared = GlucoseStore()

    nonisolated static let refreshTaskID = (Bundle.main.bundleIdentifier ?? "islet") + ".refresh"

    enum Mode: Equatable {
        case signedOut
        case demo
        case live(username: String, region: DexcomRegion)

        var shared: SharedStore.Mode {
            switch self {
            case .signedOut: .signedOut
            case .demo: .demo
            case .live: .live
            }
        }
    }

    private(set) var mode: Mode = .signedOut {
        didSet {
            guard mode != oldValue else { return }
            SharedStore.mode = mode.shared
            reloadWidgets()
        }
    }
    private(set) var readings: [GlucoseReading] = []
    /// Pump data for this Dexcom account, shared by its pump phone (possibly this one).
    private(set) var pump: PumpSnapshot?
    private(set) var isRefreshing = false
    private(set) var lastError: String?

    var settings: IsletSettings {
        didSet {
            guard settings != oldValue else { return }
            if let data = try? JSONEncoder().encode(settings) { defaults.set(data, forKey: Keys.settings) }
            SharedStore.settings = settings
            reloadWidgets()
            if case .live = mode { server.updateSettings(settings) }
            Task { await syncActivity() }
        }
    }

    let activity = LiveActivityController()
    let server: ServerSync
    /// Listens to the insulin pump and shares its data, when this phone is the pump phone.
    let pumpLink: PumpLink

    private var client: DexcomShareClient?
    private var pollTask: Task<Void, Never>?
    private let defaults = UserDefaults.standard
    private let log = Logger(subsystem: "Islet", category: "store")

    private enum Keys {
        static let settings = "settings"
        static let demo = "demoMode"
        static let cache = "readingsCache"
        static let pump = "pumpCache"
    }

    private init() {
        let server = ServerSync()
        self.server = server
        // Created at launch: when iOS relaunches Islet in the background for the pump, this is
        // what restores the Bluetooth connection.
        pumpLink = PumpLink(server: server)
        settings = defaults.data(forKey: Keys.settings)
            .flatMap { try? JSONDecoder().decode(IsletSettings.self, from: $0) } ?? IsletSettings()
        if defaults.bool(forKey: Keys.demo) {
            mode = .demo
        } else if let credentials = Keychain.load() {
            client = DexcomShareClient(credentials: credentials)
            mode = .live(username: credentials.username, region: credentials.region)
            readings = defaults.data(forKey: Keys.cache)
                .flatMap { try? JSONDecoder().decode([GlucoseReading].self, from: $0) } ?? []
            pump = defaults.data(forKey: Keys.pump).flatMap { try? JSONDecoder().decode(PumpSnapshot.self, from: $0) }
        }
        server.startObserving()
        pumpLink.canUpload = { [unowned self] in
            if case .live = mode { return true }
            return false
        }
        pumpLink.onUploaded = { [unowned self] in Task { await refreshPump() } }
        // Bring the widgets up to date, including after updating from a version without them.
        SharedStore.mode = mode.shared
        SharedStore.settings = settings
        if case .live = mode { SharedStore.merge(readings) }
    }

    /// The push server owns the Live Activity lifecycle when it's configured for a real account.
    var isServerManaged: Bool {
        if case .live = mode { return server.isConfigured }
        return false
    }

    var latest: GlucoseReading? { readings.last }

    var alerts: [AlertKind] {
        (AlertEngine.evaluate(readings, settings: settings.alerts, previous: activity.lastAlerts)
            + AlertEngine.pumpAlerts(pump, settings: settings.alerts)).sorted()
    }

    // MARK: Account

    func signIn(username: String, password: String, region: DexcomRegion) async throws {
        let credentials = DexcomCredentials(
            username: username.trimmingCharacters(in: .whitespacesAndNewlines),
            password: password,
            region: region)
        let client = DexcomShareClient(credentials: credentials)
        try await client.authenticate()
        try Keychain.save(credentials)
        Keychain.session = nil
        SharedStore.readings = []
        await server.register(credentials: credentials, settings: settings)
        defaults.set(false, forKey: Keys.demo)
        self.client = client
        readings = []
        pump = nil
        lastError = nil
        mode = .live(username: credentials.username, region: region)
        startPolling()
        pumpLink.flushSoon()
    }

    func startDemo() {
        defaults.set(true, forKey: Keys.demo)
        client = nil
        readings = []
        lastError = nil
        mode = .demo
        startPolling()
    }

    func signOut() {
        stopPolling()
        if case .live = mode { Task { [server] in await server.unregister() } }
        Keychain.delete()
        SharedStore.readings = []
        defaults.set(false, forKey: Keys.demo)
        defaults.removeObject(forKey: Keys.cache)
        defaults.removeObject(forKey: Keys.pump)
        client = nil
        readings = []
        pump = nil
        lastError = nil
        mode = .signedOut
        Task { await activity.stop() }
    }

    // MARK: Refresh

    func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }

        do {
            switch mode {
            case .signedOut:
                return
            case .demo:
                readings = DemoData.readings()
                pump = DemoData.pump()
            case .live:
                guard let client else { return }
                let before = readings.last?.date
                readings = try await fetch(using: client)
                if let data = try? JSONEncoder().encode(readings) { defaults.set(data, forKey: Keys.cache) }
                SharedStore.merge(readings)
                if readings.last?.date != before { reloadWidgets() }
                await refreshPump()
            }
            lastError = nil
        } catch {
            log.error("refresh failed: \(error.localizedDescription, privacy: .public)")
            lastError = error.localizedDescription
        }
        await syncActivity()
    }

    /// Fetches this account's pump data from the push server.
    func refreshPump() async {
        guard isServerManaged, let snapshot = await server.fetchPump() else { return }
        pump = snapshot.available ? snapshot : nil
        defaults.set(pump.flatMap { try? JSONEncoder().encode($0) }, forKey: Keys.pump)
    }

    private func syncActivity() async {
        await activity.sync(readings: readings, settings: settings, pump: pump, serverManaged: isServerManaged)
    }

    // MARK: Live Activity actions

    func showActivity() async {
        await activity.show(readings: readings, settings: settings, pump: pump, serverManaged: isServerManaged)
        if isServerManaged { await server.setPinned(true) }
    }

    func endActivity() async {
        await activity.stop()
        if isServerManaged { await server.activityEndedByUser() }
    }

    // MARK: Push server

    /// Register with the push server using the stored Dexcom credentials (after configuring it in Settings).
    func connectServer() async {
        guard server.isConfigured, case .live = mode, let credentials = Keychain.load() else { return }
        await server.register(credentials: credentials, settings: settings)
        await syncActivity()
    }

    /// On foreground and in background refresh: refresh server status, re-registering if the server lost this device.
    private func checkServer() async {
        guard isServerManaged else { return }
        await server.refreshStatus()
        if server.status?.registered == false { await connectServer() }
        await server.reconcileActivity()
    }

    /// Fetch only what's new when we already have recent history, then merge and trim to 24 hours.
    private func fetch(using client: DexcomShareClient) async throws -> [GlucoseReading] {
        let now = Date.now
        var minutes = DexcomShareClient.maxMinutes
        if let last = readings.last, now.timeIntervalSince(last.date) < 3 * 3600, readings.count > 12 {
            minutes = Int(now.timeIntervalSince(last.date) / 60) + 15
        }
        let fresh = try await client.readings(minutes: minutes)
        var byDate = Dictionary(readings.map { ($0.date, $0) }, uniquingKeysWith: { _, b in b })
        for r in fresh { byDate[r.date] = r }
        let cutoff = now.addingTimeInterval(-24 * 3600)
        return byDate.values.filter { $0.date >= cutoff }.sorted { $0.date < $1.date }
    }

    func startPolling() {
        guard mode != .signedOut else { return }
        Task { await checkServer() }
        pumpLink.flushSoon()
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh()
                try? await Task.sleep(for: .seconds(self.nextPollDelay()))
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    /// Dexcom publishes every 5 minutes; poll just after the next reading is due, retrying every 30s if late.
    private func nextPollDelay() -> TimeInterval {
        guard let latest else { return 60 }
        let due = latest.date.addingTimeInterval(5 * 60 + 20).timeIntervalSinceNow
        return due > 5 ? min(due, 300) : 30
    }

    private func reloadWidgets() {
        WidgetCenter.shared.reloadAllTimelines()
    }

    // MARK: Background

    func handleBackgroundRefresh() async {
        Self.scheduleBackgroundRefresh()
        await refresh()
        await checkServer()
    }

    nonisolated static func scheduleBackgroundRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskID)
        request.earliestBeginDate = .now.addingTimeInterval(5 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }
}
