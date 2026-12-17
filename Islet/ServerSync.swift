import ActivityKit
import Foundation
import IsletKit
import Observation
import os
import UIKit

/// Talks to the Islet push server (see `server/`), which polls Dexcom and drives the Live Activity
/// over APNs so alerts appear even when the app isn't running. Also forwards ActivityKit push tokens.
@MainActor @Observable
final class ServerSync {
    struct Status: Decodable, Equatable {
        struct Reading: Decodable, Equatable { var t: Int; var v: Int }
        struct ActivityInfo: Decodable, Equatable { var running: Bool; var id: String?; var hasToken: Bool?; var startedAt: Int? }
        struct Push: Decodable, Equatable { var at: Int; var event: String; var status: Int; var reason: String? }

        var registered: Bool
        var polling: Bool?
        var lastPollAt: Int?
        var lastReading: Reading?
        var activity: ActivityInfo?
        var hasPushToStartToken: Bool?
        var lastPush: Push?
        var error: String?
    }

    var serverURL: String {
        didSet { defaults.set(serverURL, forKey: Keys.url) }
    }

    var apiKey: String {
        didSet { Keychain.saveString(apiKey, account: Keys.apiKey) }
    }

    private(set) var status: Status?
    private(set) var lastError: String?
    private(set) var isBusy = false

    /// Server mode is on once a URL and key are configured.
    var isConfigured: Bool { endpoint != nil && !apiKey.isEmpty }

    let deviceID: String

    private var pushToStartToken: String?
    private var settingsTask: Task<Void, Never>?
    private var observers: [Task<Void, Never>] = []
    private var observedActivities: Set<String> = []
    private let defaults = UserDefaults.standard
    private let log = Logger(subsystem: "Islet", category: "server")

    private enum Keys {
        static let url = "server.url"
        static let apiKey = "server.apiKey"
        static let deviceID = "server.deviceID"
        static let activityID = "server.activityID"
    }

    #if DEBUG
    private let environment = "sandbox"
    #else
    private let environment = "production"
    #endif

    init() {
        // Values entered in Settings win; otherwise fall back to the ones built in from Config/Local.xcconfig.
        let stored = defaults.string(forKey: Keys.url) ?? ""
        serverURL = stored.isEmpty ? Self.builtIn.url : stored
        let storedKey = Keychain.loadString(account: Keys.apiKey) ?? ""
        apiKey = storedKey.isEmpty ? Self.builtIn.apiKey : storedKey
        // The ID lives in the Keychain, which survives deleting and reinstalling the app (UserDefaults
        // doesn't), so a reinstall keeps talking to the same server record instead of orphaning it.
        if let id = Keychain.loadString(account: Keys.deviceID) ?? defaults.string(forKey: Keys.deviceID) {
            deviceID = id
        } else {
            deviceID = UUID().uuidString.lowercased()
        }
        Keychain.saveString(deviceID, account: Keys.deviceID)
    }

    /// Push-server defaults from Info.plist (set through the git-ignored Config/Local.xcconfig).
    private static let builtIn: (url: String, apiKey: String) = {
        func value(_ key: String) -> String {
            (Bundle.main.object(forInfoDictionaryKey: key) as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
        }
        let host = value("IsletServerHost")
        return (host.isEmpty ? "" : "https://\(host)", value("IsletAPIKey"))
    }()

    private var endpoint: URL? {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), url.scheme == "https" || url.host == "localhost" else { return nil }
        return url.appending(path: "v1/devices/\(deviceID)")
    }

    // MARK: Token observation

    /// Start forwarding push-to-start tokens and per-activity update tokens. Safe to call repeatedly.
    func startObserving() {
        guard observers.isEmpty else { return }
        observers.append(Task { [weak self] in
            for await data in Activity<GlucoseActivityAttributes>.pushToStartTokenUpdates {
                guard let self else { return }
                let token = data.hexString
                self.pushToStartToken = token
                await self.deliver(["pushToStartToken": token])
            }
        })
        observers.append(Task { [weak self] in
            for await activity in Activity<GlucoseActivityAttributes>.activityUpdates {
                guard let self else { return }
                self.observe(activity)
                self.endAllExcept(activity.id)
            }
        })
        let activities = Self.alive
        for activity in activities { observe(activity) }
        // Launched with several: the newest content is the server's current one. On a tie (a new one
        // started from the same reading) it's the one we haven't reported before.
        let reported = defaults.string(forKey: Keys.activityID)
        if let newest = activities.max(by: {
            ($0.content.state.timestamp, $0.id == reported ? 0 : 1) < ($1.content.state.timestamp, $1.id == reported ? 0 : 1)
        }) {
            endAllExcept(newest.id)
        }
    }

    private static var alive: [Activity<GlucoseActivityAttributes>] {
        Activity<GlucoseActivityAttributes>.activities.filter { $0.activityState == .active || $0.activityState == .stale }
    }

    /// Only one glucose activity should exist; a push-started one supersedes any older ones, including
    /// stale ones the server lost track of.
    private func endAllExcept(_ id: String) {
        let others = Self.alive.map(\.id).filter { $0 != id }
        guard !others.isEmpty else { return }
        Task { await Self.end(ids: others) }
    }

    private func observe(_ activity: Activity<GlucoseActivityAttributes>) {
        let id = activity.id
        guard observedActivities.insert(id).inserted else { return }

        let tokens = activity.pushTokenUpdates
        let states = activity.activityStateUpdates
        observers.append(Task { [weak self] in
            for await data in tokens {
                await self?.report(id: id, token: data.hexString)
            }
        })
        observers.append(Task { [weak self] in
            for await state in states where state == .dismissed || state == .ended {
                guard let self else { return }
                self.observedActivities.remove(id)
                // This often arrives late, when iOS wakes the app for the next activity, so it names the
                // activity it's about: the server mustn't take it for the new one.
                await self.deliver(["activityEnded": ["id": id, "dismissed": state == .dismissed]])
                return
            }
        })
    }

    /// The server can only update or end an activity whose token it has.
    private func report(id: String, token: String) async {
        defaults.set(id, forKey: Keys.activityID)
        await deliver(["activity": ["id": id, "token": token]])
    }

    /// Sends something the server can't do without, usually from a brief background wake: asks iOS for
    /// time to finish and retries. If it still fails, `reconcileActivity` catches up later.
    private func deliver(_ body: [String: Any]) async {
        guard isConfigured else { return }
        var hold = UIBackgroundTaskIdentifier.invalid
        let release = {
            guard hold != .invalid else { return }
            UIApplication.shared.endBackgroundTask(hold)
            hold = .invalid
        }
        // iOS terminates an app that still holds background time when it runs out.
        hold = UIApplication.shared.beginBackgroundTask(withName: "Live Activity token") {
            MainActor.assumeIsolated { release() }
        }
        defer { release() }
        for delay in [0, 2, 5] {
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            if await patch(body) { return }
        }
    }

    nonisolated private static func end(ids: [String]) async {
        for activity in Activity<GlucoseActivityAttributes>.activities where ids.contains(activity.id) {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    // MARK: API

    /// Register (or re-register) this device with the server. Validates the Dexcom credentials server-side.
    func register(credentials: DexcomCredentials, settings: IsletSettings) async {
        guard isConfigured else { return }
        var body: [String: Any] = [
            "credentials": [
                "username": credentials.username,
                "password": credentials.password,
                "region": credentials.region.rawValue,
            ],
            "settings": Self.json(settings),
            "environment": environment,
        ]
        if let pushToStartToken { body["pushToStartToken"] = pushToStartToken }
        await send("PUT", body: body)
    }

    /// Debounced: steppers fire rapidly.
    func updateSettings(_ settings: IsletSettings) {
        guard isConfigured else { return }
        settingsTask?.cancel()
        settingsTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled else { return }
            await self?.patch(["settings": Self.json(settings)])
        }
    }

    func setPinned(_ pinned: Bool) async {
        await patch(["pinned": pinned])
    }

    func activityEndedByUser() async {
        await patch(["activity": NSNull(), "suppress": true])
    }

    func refreshStatus() async {
        await send("GET", body: nil)
    }

    /// Settles any disagreement between the server and the phone about the Live Activity.
    ///
    /// The phone has one the server isn't tracking: its token got lost, so the server can neither update
    /// nor end it and it would sit frozen on the Lock Screen. Report it again.
    ///
    /// The server thinks one is running but the phone has none. That happens when the app is reinstalled,
    /// or the activity ends while nothing is listening. The server would keep pushing updates to the dead
    /// activity (APNs still accepts them) and never start a new one, so tell it.
    func reconcileActivity() async {
        guard let status, status.registered, let info = status.activity else { return }
        if let activity = Self.alive.max(by: { $0.content.state.timestamp < $1.content.state.timestamp }) {
            // Activities started by the app itself have no token; the app updates those.
            guard let token = activity.pushToken, !info.running || info.hasToken != true || info.id != activity.id else { return }
            log.info("server isn't tracking the phone's activity; reporting it")
            await report(id: activity.id, token: token.hexString)
            return
        }
        guard info.running else { return }
        // A push-to-start may still be on its way to the phone.
        if let started = info.startedAt, Date.now.timeIntervalSince1970 - TimeInterval(started) < 120 { return }
        log.info("server had an activity the phone doesn't; clearing it")
        await patch(["activity": NSNull()])
    }

    func unregister() async {
        guard isConfigured else { return }
        await send("DELETE", body: nil)
        status = nil
    }

    // MARK: Pump

    enum UploadResult: Equatable {
        case success
        case failure(String)
    }

    /// Sends pump messages from this phone (the pump phone) to the server.
    func uploadPump(_ body: [String: Any]) async -> UploadResult {
        guard let url = endpoint?.appending(path: "pump") else { return .failure("No push server configured") }
        var request = authorized(url, method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(code) { return .success }
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            return .failure(message ?? "Server returned HTTP \(code)")
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    /// Pump data for this phone's Dexcom account, as shared by its pump phone.
    func fetchPump() async -> PumpSnapshot? {
        guard isConfigured, let url = endpoint?.appending(path: "pump") else { return nil }
        do {
            let (data, response) = try await URLSession.shared.data(for: authorized(url, method: "GET"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            return try JSONDecoder().decode(PumpSnapshot.self, from: data)
        } catch {
            log.error("pump fetch failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    private func authorized(_ url: URL, method: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        return request
    }

    /// Every update carries the APNs environment: installing a TestFlight build over a development one
    /// (or the reverse) keeps the server record but changes which APNs gateway the tokens belong to.
    @discardableResult
    private func patch(_ body: [String: Any]) async -> Bool {
        guard isConfigured else { return false }
        return await send("PATCH", body: body.merging(["environment": environment]) { current, _ in current })
    }

    /// Returns whether the server accepted the request.
    @discardableResult
    private func send(_ method: String, body: [String: Any]?) async -> Bool {
        guard let endpoint else { return false }
        var request = URLRequest(url: endpoint)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        isBusy = true
        defer { isBusy = false }
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            if code == 204 { lastError = nil; return true }
            if (200..<300).contains(code) {
                status = try? JSONDecoder().decode(Status.self, from: data)
                lastError = nil
                return true
            } else {
                let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
                lastError = message ?? "Server returned HTTP \(code)"
                if code == 404 { status = Status(registered: false) }
            }
        } catch {
            log.error("\(method) failed: \(error.localizedDescription, privacy: .public)")
            lastError = error.localizedDescription
        }
        return false
    }

    private static func json(_ settings: IsletSettings) -> Any {
        (try? JSONEncoder().encode(settings)).flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? [:]
    }
}

private extension Data {
    var hexString: String { map { String(format: "%02x", $0) }.joined() }
}
