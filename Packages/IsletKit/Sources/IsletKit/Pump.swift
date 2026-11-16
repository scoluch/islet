import Foundation

/// Insulin pump data for a Dexcom account, as decoded by the push server from what the account's
/// pump phone uploads (`GET /v1/devices/:id/pump`). Times are Unix seconds, UTC.
public struct PumpSnapshot: Codable, Equatable, Sendable {
    public struct IOB: Codable, Equatable, Sendable {
        public var units: Double
        public var at: Int
    }

    public struct Bolus: Codable, Equatable, Sendable, Identifiable {
        public var id: Int
        public var units: Double
        public var at: Int
        /// A Control-IQ automatic correction rather than one the user gave.
        public var auto: Bool

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
    }

    public struct Basal: Codable, Equatable, Sendable {
        public var unitsPerHour: Double
        public var at: Int
    }

    public struct Cartridge: Codable, Equatable, Sendable {
        public var units: Double
        public var at: Int
    }

    public struct Battery: Codable, Equatable, Sendable {
        public var percent: Int
        public var at: Int
    }

    public struct CGMSession: Codable, Equatable, Sendable {
        public var startedAt: Int
        public var endsAt: Int
    }

    public var available: Bool
    public var updatedAt: Int?
    public var iob: IOB?
    public var boluses: [Bolus]
    public var currentBolus: Bolus?
    public var basal: Basal?
    public var cartridge: Cartridge?
    public var battery: Battery?
    public var cgmSession: CGMSession?

    public init(available: Bool, updatedAt: Int? = nil, iob: IOB? = nil, boluses: [Bolus] = [],
                currentBolus: Bolus? = nil, basal: Basal? = nil, cartridge: Cartridge? = nil,
                battery: Battery? = nil, cgmSession: CGMSession? = nil) {
        self.available = available
        self.updatedAt = updatedAt
        self.iob = iob
        self.boluses = boluses
        self.currentBolus = currentBolus
        self.basal = basal
        self.cartridge = cartridge
        self.battery = battery
        self.cgmSession = cgmSession
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        available = try c.decodeIfPresent(Bool.self, forKey: .available) ?? false
        updatedAt = try c.decodeIfPresent(Int.self, forKey: .updatedAt)
        iob = try c.decodeIfPresent(IOB.self, forKey: .iob)
        boluses = try c.decodeIfPresent([Bolus].self, forKey: .boluses) ?? []
        currentBolus = try c.decodeIfPresent(Bolus.self, forKey: .currentBolus)
        basal = try c.decodeIfPresent(Basal.self, forKey: .basal)
        cartridge = try c.decodeIfPresent(Cartridge.self, forKey: .cartridge)
        battery = try c.decodeIfPresent(Battery.self, forKey: .battery)
        cgmSession = try c.decodeIfPresent(CGMSession.self, forKey: .cgmSession)
    }

    public var updated: Date? { updatedAt.map { Date(timeIntervalSince1970: TimeInterval($0)) } }

    /// The pump hasn't been heard from in a while; values may be out of date.
    public func isStale(now: Date = .now) -> Bool {
        guard let updated else { return true }
        return now.timeIntervalSince(updated) > 15 * 60
    }

    /// The most recent bolus, newest first in `boluses`.
    public var lastBolus: Bolus? { boluses.max { $0.at < $1.at } }
}

extension DemoData {
    /// Plausible pump data to go with the demo readings.
    public static func pump(now: Date = .now) -> PumpSnapshot {
        let t = Int(now.timeIntervalSince1970)
        let boluses: [PumpSnapshot.Bolus] = [
            .init(id: 106, units: 0.35, at: t - 22 * 60, auto: true),
            .init(id: 105, units: 4.2, at: t - 95 * 60, auto: false),
            .init(id: 104, units: 0.6, at: t - 3 * 3600 - 10 * 60, auto: true),
            .init(id: 103, units: 6.0, at: t - 5 * 3600 - 40 * 60, auto: false),
            .init(id: 102, units: 0.45, at: t - 7 * 3600, auto: true),
            .init(id: 101, units: 3.1, at: t - 10 * 3600 - 15 * 60, auto: false),
        ]
        return PumpSnapshot(
            available: true, updatedAt: t - 70,
            iob: .init(units: 2.35, at: t - 70),
            boluses: boluses,
            basal: .init(unitsPerHour: 1.1, at: t - 70),
            cartridge: .init(units: 142, at: t - 600),
            battery: .init(percent: 68, at: t - 600))
    }
}
