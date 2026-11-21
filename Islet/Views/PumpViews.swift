import IsletKit
import SwiftUI

// MARK: - Role

/// Chooses whether this phone only views glucose or is the one paired with the insulin pump.
/// Shown on the sign-in screen; Settings has the same choice.
struct RolePicker: View {
    @Environment(GlucoseStore.self) private var store

    var body: some View {
        let link = store.pumpLink
        VStack(alignment: .leading, spacing: 8) {
            Text("THIS PHONE")
                .font(.system(size: 11, weight: .bold, design: .rounded))
                .tracking(0.6)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                ForEach(DeviceRole.allCases) { role in
                    option(role, selected: link.role == role) { link.setRole(role) }
                }
            }
            Text(link.role.explanation)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .animation(.snappy, value: link.role)
        }
    }

    private func option(_ role: DeviceRole, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: role.symbol)
                    .font(.system(size: 20, weight: .semibold))
                Text(role.label)
                    .font(.system(.footnote, design: .rounded).weight(.semibold))
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .foregroundStyle(selected ? Palette.accent : .secondary)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Theme.field))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(selected ? Palette.accent : Theme.fieldStroke, lineWidth: selected ? 1.5 : 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

extension DeviceRole {
    var symbol: String {
        switch self {
        case .viewer: "iphone"
        case .pump: "syringe"
        }
    }

    var explanation: String {
        switch self {
        case .viewer:
            "Shows glucose from Dexcom, plus insulin on board and boluses when the phone paired with the pump shares them."
        case .pump:
            "Also listens to your t:slim X2 through the Tandem app on this phone, in the background, and shares insulin on board and boluses with your other devices. Keep the Tandem app installed and running."
        }
    }
}

extension PumpListener.State {
    var label: String {
        switch self {
        case .bluetoothOff: "Bluetooth is off"
        case .unauthorized: "Bluetooth not allowed"
        case .searching: "Looking for the pump"
        case .waiting: "Waiting for the pump"
        case .listening: "Listening"
        }
    }
}

// MARK: - Settings

struct PumpSettingsSection: View {
    @Environment(GlucoseStore.self) private var store

    var body: some View {
        let link = store.pumpLink
        Section {
            Picker("This phone", selection: Binding(get: { link.role }, set: { link.setRole($0) })) {
                ForEach(DeviceRole.allCases) { Text($0.label).tag($0) }
            }
            if link.role == .pump {
                LabeledContent("Pump", value: link.listenerState?.label ?? "Starting")
                if let date = link.lastMessageAt {
                    LabeledContent("Last heard") { Text(date, style: .relative) + Text(" ago") }
                }
                if let date = link.lastUploadAt {
                    LabeledContent("Last shared") { Text(date, style: .relative) + Text(" ago") }
                }
                if link.pendingCount > 0 {
                    LabeledContent("Waiting to share", value: "\(link.pendingCount)")
                }
                if let error = link.lastError {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Palette.low)
                }
            }
        } header: {
            Text("Insulin pump")
        } footer: {
            Text(link.role == .pump
                 ? "Islet listens while the Tandem app is connected to the pump and wakes up by itself when it reconnects. Don't force-quit Islet, or it stops until you open it again. Profiles and pump settings stay on this phone; insulin on board, boluses, basal, cartridge and battery go to your push server."
                 : "Choose “Paired with the pump” on the phone that runs the Tandem app. Every phone signed in to this Dexcom account then shows the pump's data.")
        }
    }
}

// MARK: - Dashboard

/// Insulin on board, the last bolus, basal, cartridge and battery.
struct PumpCard: View {
    let pump: PumpSnapshot

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let now = context.date
            let stale = pump.isStale(now: now)
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Label("Pump", systemImage: "syringe")
                        .font(.system(.subheadline, design: .rounded).weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    if let updated = pump.updated {
                        Text(stale ? "Last heard \(HeroView.age(of: updated, now: now).lowercased())"
                                   : HeroView.age(of: updated, now: now))
                            .font(.caption)
                            .foregroundStyle(stale ? AnyShapeStyle(Palette.high) : AnyShapeStyle(.tertiary))
                    }
                }

                ForEach(pump.alarms) { alarm in
                    notice(symbol: AlertKind.pumpAlarm.symbol, color: Palette.color(for: .pumpAlarm),
                           title: alarm.title, detail: alarm.detail, since: alarm.date, now: now)
                }
                if let stopped = pump.noDelivery, stopped.suspended || now.timeIntervalSince(stopped.date) >= 15 * 60 {
                    let length = Self.duration(now.timeIntervalSince(stopped.date))
                    notice(symbol: AlertKind.noInsulin.symbol, color: Palette.color(for: .noInsulin),
                           title: stopped.suspended ? "Suspended for \(length)" : "No insulin for \(length)",
                           detail: stopped.suspended ? "Insulin delivery is stopped." : "Basal is at zero and no bolus has run.",
                           since: nil, now: now)
                }

                HStack(alignment: .top, spacing: 0) {
                    metric("On board", pump.iob.map { Self.units($0.units) } ?? "–", "U")
                    lastBolus(now: now)
                    basal
                }
                .opacity(stale ? 0.55 : 1)

                if pump.cartridge != nil || pump.battery != nil || pump.siteChange != nil {
                    Divider().overlay(Theme.hairline)
                    HStack(spacing: 16) {
                        if let site = pump.siteChange {
                            let age = now.timeIntervalSince(site.date)
                            Label("Site \(Self.duration(age))", systemImage: "bandage")
                                .foregroundStyle(age > PumpSnapshot.siteLifetime ? AnyShapeStyle(Palette.high) : AnyShapeStyle(.secondary))
                                .accessibilityLabel("Infusion set changed \(Self.duration(age)) ago")
                        }
                        if let cartridge = pump.cartridge {
                            Label("\(Int(cartridge.units.rounded())) U left", systemImage: "cylinder.split.1x2")
                        }
                        if let battery = pump.battery {
                            if battery.charging == true {
                                Label("\(battery.percent)%", systemImage: "battery.100percent.bolt")
                                    .foregroundStyle(Palette.inRange)
                                    .accessibilityLabel("Battery \(battery.percent)%, charging")
                            } else {
                                Label("\(battery.percent)%", systemImage: Self.batterySymbol(battery.percent))
                            }
                        }
                        Spacer()
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
            }
        }
        .card()
    }

    /// A pump alarm, or delivery being stopped: tinted, above the numbers.
    private func notice(symbol: String, color: Color, title: String, detail: String, since: Date?, now: Date) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(color)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(.subheadline, design: .rounded).weight(.semibold))
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            if let since {
                Text(HeroView.age(of: since, now: now))
                    .font(.caption)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func lastBolus(now: Date) -> some View {
        if let bolus = pump.lastBolus {
            VStack(alignment: .leading, spacing: 4) {
                Text("Last bolus")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                    Text(Self.units(bolus.units))
                        .font(.system(.title3, design: .rounded).weight(.semibold))
                        .monospacedDigit()
                    Text("U").font(.caption).foregroundStyle(.secondary)
                }
                Text(Self.bolusDetail(bolus, now: now))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            metric("Last bolus", "–", "")
        }
    }

    private var basal: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Basal")
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(pump.basal.map { Self.units($0.unitsPerHour) } ?? "–")
                    .font(.system(.title3, design: .rounded).weight(.semibold))
                    .monospacedDigit()
                Text("U/h").font(.caption).foregroundStyle(.secondary)
            }
            if let detail = pump.basal.flatMap(Self.basalDetail) {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// What set the rate, and the profile rate when Control-IQ or a temp rate changed it.
    static func basalDetail(_ basal: PumpSnapshot.Basal) -> String? {
        guard let label = basal.sourceLabel else { return nil }
        if let profile = basal.profileUnitsPerHour, basal.source != "profile", basal.source != "suspended",
           abs(profile - basal.unitsPerHour) >= 0.005 {
            return "\(label) · profile \(units(profile))"
        }
        return label
    }

    /// "Auto", or the carbs the user entered, then how long ago.
    static func bolusDetail(_ bolus: PumpSnapshot.Bolus, now: Date) -> String {
        let age = HeroView.age(of: bolus.date, now: now)
        if bolus.auto { return "Auto · \(age)" }
        if let carbs = bolus.carbs, carbs > 0 { return "\(carbs) g · \(age)" }
        return age
    }

    private func metric(_ title: String, _ value: String, _ unit: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(value)
                    .font(.system(.title3, design: .rounded).weight(.semibold))
                    .monospacedDigit()
                if !unit.isEmpty {
                    Text(unit).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static func units(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0...2)))
    }

    /// "2 d 5 h", "5 h", "40 min".
    static func duration(_ seconds: TimeInterval) -> String {
        let minutes = max(Int(seconds / 60), 0)
        let days = minutes / 1440, hours = minutes % 1440 / 60
        if days > 0 { return hours > 0 ? "\(days) d \(hours) h" : "\(days) d" }
        if hours > 0 { return "\(hours) h" }
        return "\(minutes) min"
    }

    private static func batterySymbol(_ percent: Int) -> String {
        switch percent {
        case ..<13: "battery.0percent"
        case ..<38: "battery.25percent"
        case ..<63: "battery.50percent"
        case ..<88: "battery.75percent"
        default: "battery.100percent"
        }
    }
}
