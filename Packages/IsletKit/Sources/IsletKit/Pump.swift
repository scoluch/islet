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
        /// The bolus calculator's inputs, when the pump logged them.
        public var carbs: Int?
        public var bg: Int?
        public var foodUnits: Double?
        public var correctionUnits: Double?

        public init(id: Int, units: Double, at: Int, auto: Bool, carbs: Int? = nil, bg: Int? = nil,
                    foodUnits: Double? = nil, correctionUnits: Double? = nil) {
            self.id = id
            self.units = units
            self.at = at
            self.auto = auto
            self.carbs = carbs
            self.bg = bg
            self.foodUnits = foodUnits
            self.correctionUnits = correctionUnits
        }

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
    }

    public struct Basal: Codable, Equatable, Sendable {
        public var unitsPerHour: Double
        public var profileUnitsPerHour: Double?
        /// What set the rate: "profile", "temp", "controlIQ", "tempAndControlIQ" or "suspended".
        public var source: String?
        public var at: Int

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
        /// Control-IQ (or a temp rate) set it, rather than the profile.
        public var isAdjusted: Bool { source == "controlIQ" || source == "tempAndControlIQ" || source == "temp" }

        public init(unitsPerHour: Double, profileUnitsPerHour: Double? = nil, source: String? = nil, at: Int) {
            self.unitsPerHour = unitsPerHour
            self.profileUnitsPerHour = profileUnitsPerHour
            self.source = source
            self.at = at
        }

        /// A short label for what set the rate, if known.
        public var sourceLabel: String? {
            switch source {
            case "profile": "Profile"
            case "temp": "Temp rate"
            case "controlIQ", "tempAndControlIQ": "Control-IQ"
            case "suspended": "Suspended"
            default: nil
            }
        }
    }

    public struct Cartridge: Codable, Equatable, Sendable {
        public var units: Double
        public var at: Int
    }

    public struct Battery: Codable, Equatable, Sendable {
        public var percent: Int
        /// Nil when the pump doesn't say (older firmware).
        public var charging: Bool?
        public var at: Int
    }

    /// An alarm or malfunction the pump is showing.
    public struct Alarm: Codable, Equatable, Sendable, Identifiable {
        /// "alarm:2", "malfunction:5".
        public var id: String
        public var title: String
        public var detail: String
        public var since: Int

        public init(id: String, title: String, detail: String, since: Int) {
            self.id = id
            self.title = title
            self.detail = detail
            self.since = since
        }

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(since)) }
    }

    /// The pump is delivering no insulin: basal at zero (or suspended) and no bolus since `since`.
    public struct NoDelivery: Codable, Equatable, Sendable {
        public var since: Int
        public var suspended: Bool

        public init(since: Int, suspended: Bool) {
            self.since = since
            self.suspended = suspended
        }

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(since)) }
    }

    public struct CGMSession: Codable, Equatable, Sendable {
        public var startedAt: Int
        public var endsAt: Int
    }

    /// The last time a new infusion set was primed.
    public struct SiteChange: Codable, Equatable, Sendable {
        public var at: Int
        public var primeUnits: Double?

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
    }

    /// The last time a cartridge was filled.
    public struct CartridgeChange: Codable, Equatable, Sendable {
        public var at: Int
        public var units: Double?

        public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
    }

    /// Infusion sets are generally worn for up to three days.
    public static let siteLifetime: TimeInterval = 3 * 86400

    public var available: Bool
    public var updatedAt: Int?
    public var iob: IOB?
    public var boluses: [Bolus]
    public var currentBolus: Bolus?
    public var basal: Basal?
    public var cartridge: Cartridge?
    public var battery: Battery?
    /// Alarms and malfunctions the pump is showing now, oldest first.
    public var alarms: [Alarm]
    public var noDelivery: NoDelivery?
    public var cgmSession: CGMSession?
    /// Basal rates over the last day, oldest first; each holds until the next.
    public var basalHistory: [Basal]
    public var siteChange: SiteChange?
    public var cartridgeChange: CartridgeChange?

    public init(available: Bool, updatedAt: Int? = nil, iob: IOB? = nil, boluses: [Bolus] = [],
                currentBolus: Bolus? = nil, basal: Basal? = nil, cartridge: Cartridge? = nil,
                battery: Battery? = nil, alarms: [Alarm] = [], noDelivery: NoDelivery? = nil,
                cgmSession: CGMSession? = nil, basalHistory: [Basal] = [],
                siteChange: SiteChange? = nil,
                cartridgeChange: CartridgeChange? = nil) {
        self.available = available
        self.updatedAt = updatedAt
        self.iob = iob
        self.boluses = boluses
        self.currentBolus = currentBolus
        self.basal = basal
        self.cartridge = cartridge
        self.battery = battery
        self.alarms = alarms
        self.noDelivery = noDelivery
        self.cgmSession = cgmSession
        self.basalHistory = basalHistory
        self.siteChange = siteChange
        self.cartridgeChange = cartridgeChange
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
        alarms = try c.decodeIfPresent([Alarm].self, forKey: .alarms) ?? []
        noDelivery = try c.decodeIfPresent(NoDelivery.self, forKey: .noDelivery)
        cgmSession = try c.decodeIfPresent(CGMSession.self, forKey: .cgmSession)
        basalHistory = try c.decodeIfPresent([Basal].self, forKey: .basalHistory) ?? []
        siteChange = try c.decodeIfPresent(SiteChange.self, forKey: .siteChange)
        cartridgeChange = try c.decodeIfPresent(CartridgeChange.self, forKey: .cartridgeChange)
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
            .init(id: 105, units: 4.2, at: t - 95 * 60, auto: false, carbs: 45, bg: 142, foodUnits: 3.75, correctionUnits: 0.45),
            .init(id: 104, units: 0.6, at: t - 3 * 3600 - 10 * 60, auto: true),
            .init(id: 103, units: 6.0, at: t - 5 * 3600 - 40 * 60, auto: false, carbs: 70, foodUnits: 6.0),
            .init(id: 102, units: 0.45, at: t - 7 * 3600, auto: true),
            .init(id: 101, units: 3.1, at: t - 10 * 3600 - 15 * 60, auto: false),
        ]
        // Control-IQ raising and lowering the 1.1 U/h profile rate as glucose moves, every five minutes.
        let basalHistory = DemoData.readings(endingAt: now, hours: 24).map { r -> PumpSnapshot.Basal in
            let factor = min(max(1 + Double(r.value - 130) / 90, 0), 2.4)
            let rate = (1.1 * factor * 20).rounded() / 20
            return .init(unitsPerHour: rate, profileUnitsPerHour: 1.1, source: r.value < 75 ? "suspended" : "controlIQ",
                         at: Int(r.date.timeIntervalSince1970))
        }
        return PumpSnapshot(
            available: true, updatedAt: t - 70,
            iob: .init(units: 2.35, at: t - 70),
            boluses: boluses,
            basal: basalHistory.last,
            cartridge: .init(units: 142, at: t - 600),
            battery: .init(percent: 68, charging: false, at: t - 600),
            basalHistory: basalHistory,
            siteChange: .init(at: t - 2 * 86400 - 5 * 3600, primeUnits: 0.3),
            cartridgeChange: .init(at: t - 2 * 86400 - 5 * 3600 - 300, units: 200))
    }
}
