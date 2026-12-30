import Foundation

/// What the app shares with its widget extension through the app group: the account mode, settings,
/// and the most recent readings. Secrets live in `Keychain`.
public enum SharedStore {
    public static let appGroup = "group.com.scottluchetti.islet"
    /// How much history the widgets show and keep.
    public static let historyWindow: TimeInterval = 3 * 3600

    public enum Mode: String, Sendable {
        case signedOut, demo, live
    }

    private static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }

    private enum Keys {
        static let mode = "mode"
        static let settings = "settings"
        static let readings = "readings"
    }

    /// `nil` until the app has run once with widget support.
    public static var mode: Mode? {
        get { defaults.string(forKey: Keys.mode).flatMap(Mode.init(rawValue:)) }
        set { defaults.set(newValue?.rawValue, forKey: Keys.mode) }
    }

    public static var settings: IsletSettings? {
        get { defaults.data(forKey: Keys.settings).flatMap { try? JSONDecoder().decode(IsletSettings.self, from: $0) } }
        set { defaults.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: Keys.settings) }
    }

    /// The last `historyWindow` of readings, oldest first.
    public static var readings: [GlucoseReading] {
        get {
            defaults.data(forKey: Keys.readings)
                .flatMap { try? JSONDecoder().decode([GlucoseReading].self, from: $0) } ?? []
        }
        set {
            let trimmed = trim(newValue)
            defaults.set(trimmed.isEmpty ? nil : try? JSONEncoder().encode(trimmed), forKey: Keys.readings)
        }
    }

    /// Adds `fresh` to the stored readings and returns the result.
    @discardableResult
    public static func merge(_ fresh: [GlucoseReading]) -> [GlucoseReading] {
        var byDate = Dictionary(readings.map { ($0.date, $0) }, uniquingKeysWith: { _, b in b })
        for r in fresh { byDate[r.date] = r }
        let merged = trim(Array(byDate.values))
        readings = merged
        return merged
    }

    private static func trim(_ readings: [GlucoseReading]) -> [GlucoseReading] {
        guard let latest = readings.map(\.date).max() else { return [] }
        let cutoff = latest.addingTimeInterval(-historyWindow)
        return readings.filter { $0.date >= cutoff }.sorted { $0.date < $1.date }
    }
}
