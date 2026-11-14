import IsletKit
import SwiftUI
import WidgetKit

/// Current glucose on the Home Screen, Lock Screen and StandBy.
///
/// The app shares its readings, settings and Dexcom login through the app group (`SharedStore`,
/// `Keychain`). Each timeline reload uses the shared readings when they're current, and otherwise
/// fetches from Dexcom itself, so the widget stays fresh without the app running. iOS decides how
/// often reloads happen (typically every 15 to 30 minutes); the app also reloads the widgets
/// whenever it gets a new reading.
struct GlucoseWidget: Widget {
    static let kind = "Glucose"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: GlucoseProvider()) { entry in
            GlucoseWidgetView(entry: entry)
        }
        .configurationDisplayName("Glucose")
        .description("Your latest glucose reading and trend.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

// MARK: - Timeline

struct GlucoseEntry: TimelineEntry {
    enum Status: Equatable {
        case live, demo, signedOut
        /// Dexcom couldn't be reached; showing what was cached.
        case failed
    }

    var date: Date
    var readings: [GlucoseReading]
    var settings: IsletSettings
    var status: Status

    var latest: GlucoseReading? { readings.last }

    var isStale: Bool {
        guard let latest else { return true }
        return date.timeIntervalSince(latest.date) > AlertEngine.staleAfter
    }

    func at(_ date: Date) -> GlucoseEntry {
        var copy = self
        copy.date = date
        return copy
    }

    static func sample(at date: Date = .now) -> GlucoseEntry {
        GlucoseEntry(date: date, readings: DemoData.readings(endingAt: date, hours: 3),
                     settings: IsletSettings(), status: .demo)
    }
}

struct GlucoseProvider: TimelineProvider {
    func placeholder(in context: Context) -> GlucoseEntry {
        .sample()
    }

    func getSnapshot(in context: Context, completion: @escaping (GlucoseEntry) -> Void) {
        if context.isPreview {
            completion(.sample())
            return
        }
        let completion = Unchecked(completion)
        Task { completion.value(await GlucoseLoader.entry()) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<GlucoseEntry>) -> Void) {
        let completion = Unchecked(completion)
        Task {
            let entry = await GlucoseLoader.entry()
            var entries = [entry]
            var next = Date.now.addingTimeInterval(15 * 60)
            if let latest = entry.latest {
                // Grey out by itself once the reading is too old, even if iOS doesn't reload us in time.
                let staleAt = latest.date.addingTimeInterval(AlertEngine.staleAfter + 1)
                if staleAt > entry.date { entries.append(entry.at(staleAt)) }
                // Ask to reload just after the next reading is due (iOS may wait longer).
                next = max(latest.date.addingTimeInterval(5 * 60 + 30), .now.addingTimeInterval(5 * 60))
            }
            completion.value(Timeline(entries: entries, policy: .after(next)))
        }
    }
}

/// WidgetKit's completion handlers aren't `Sendable`, but calling them from any thread is fine.
private struct Unchecked<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}

enum GlucoseLoader {
    static func entry(now: Date = .now) async -> GlucoseEntry {
        let settings = SharedStore.settings ?? IsletSettings()
        let mode = SharedStore.mode ?? (Keychain.load() == nil ? .signedOut : .live)
        switch mode {
        case .signedOut:
            return GlucoseEntry(date: now, readings: [], settings: settings, status: .signedOut)
        case .demo:
            return GlucoseEntry(date: now, readings: DemoData.readings(endingAt: now, hours: 3),
                                settings: settings, status: .demo)
        case .live:
            break
        }

        let cached = SharedStore.readings
        // Dexcom publishes every 5 minutes: if the shared reading is newer than that, there's nothing to fetch.
        if let latest = cached.last, now.timeIntervalSince(latest.date) < 5 * 60 {
            return GlucoseEntry(date: now, readings: cached, settings: settings, status: .live)
        }
        guard let credentials = Keychain.load() else {
            return GlucoseEntry(date: now, readings: cached, settings: settings, status: .failed)
        }
        do {
            let client = DexcomShareClient(credentials: credentials, session: Keychain.session)
            let fresh = try await client.readings(minutes: Int(SharedStore.historyWindow / 60), maxCount: 40)
            let session = await client.session
            if session != Keychain.session { Keychain.session = session }
            return GlucoseEntry(date: now, readings: SharedStore.merge(fresh), settings: settings, status: .live)
        } catch {
            return GlucoseEntry(date: now, readings: cached, settings: settings, status: .failed)
        }
    }
}

// MARK: - Views

struct GlucoseWidgetView: View {
    let entry: GlucoseEntry

    @Environment(\.widgetFamily) private var family

    var body: some View {
        content
            .containerBackground(for: .widget) { background }
    }

    @ViewBuilder
    private var content: some View {
        if entry.status == .signedOut {
            signedOut
        } else if let latest = entry.latest {
            let model = GlucoseWidgetModel(entry: entry, latest: latest)
            switch family {
            case .systemMedium: MediumGlucoseView(model: model)
            case .accessoryCircular: CircularGlucoseView(model: model)
            case .accessoryRectangular: RectangularGlucoseView(model: model)
            case .accessoryInline: InlineGlucoseView(model: model)
            default: SmallGlucoseView(model: model)
            }
        } else {
            noData
        }
    }

    @ViewBuilder
    private var background: some View {
        switch family {
        case .systemSmall, .systemMedium:
            let tint = entry.latest.map { entry.isStale ? Color.gray : Palette.color(for: entry.settings.level($0.value)) }
            ZStack {
                Color(uiColor: .systemBackground)
                LinearGradient(colors: [(tint ?? .gray).opacity(0.2), (tint ?? .gray).opacity(0.04)],
                               startPoint: .top, endPoint: .bottom)
            }
        default:
            Color.clear
        }
    }

    @ViewBuilder
    private var signedOut: some View {
        switch family {
        case .accessoryInline:
            Text("Sign in to Islet")
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "drop.fill").font(.title3)
            }
        default:
            VStack(alignment: .leading, spacing: 6) {
                Image(systemName: "drop.fill")
                    .font(.title3)
                    .foregroundStyle(Palette.inRange)
                Text("Open Islet to sign in to Dexcom.")
                    .font(.system(.subheadline, design: .rounded).weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private var noData: some View {
        switch family {
        case .accessoryInline:
            Text("No glucose data")
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Text("––").font(.system(.title3, design: .rounded).weight(.semibold))
            }
        default:
            VStack(alignment: .leading, spacing: 6) {
                Image(systemName: "antenna.radiowaves.left.and.right.slash")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                Text("No glucose data yet.")
                    .font(.system(.subheadline, design: .rounded).weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }
}

/// What every widget size shows, derived once from the entry.
struct GlucoseWidgetModel {
    let entry: GlucoseEntry
    let latest: GlucoseReading

    var settings: IsletSettings { entry.settings }
    var unit: GlucoseUnit { settings.unit }
    var isStale: Bool { entry.isStale }
    var value: String { unit.format(latest.value) }
    var delta: String? { GlucoseMath.delta(entry.readings).map { unit.formatDelta(Double($0)) } }
    var color: Color { isStale ? .gray : Palette.color(for: settings.level(latest.value)) }
    var alerts: [AlertKind] { AlertEngine.evaluate(entry.readings, settings: settings.alerts, now: entry.date) }

    var points: [SparkPoint] {
        entry.readings.map { SparkPoint(m: Int(latest.date.timeIntervalSince($0.date) / 60), v: $0.value) }
    }

    func sparkline(lineWidth: CGFloat, showsBand: Bool = true) -> SparklineView {
        SparklineView(points: points, low: settings.targetLow, high: settings.targetHigh,
                      urgentLow: settings.alerts.urgentLow, span: Int(SharedStore.historyWindow / 60),
                      lineWidth: lineWidth, showsBand: showsBand)
    }

    /// The label above the value: an alert, a warning, or the app's name.
    @ViewBuilder
    var header: some View {
        if isStale {
            Label("NO RECENT DATA", systemImage: "antenna.radiowaves.left.and.right.slash")
                .foregroundStyle(.secondary)
        } else if let alert = alerts.first {
            Label(alert.title.uppercased(), systemImage: alert.symbol)
                .foregroundStyle(Palette.color(for: alert))
        } else if entry.status == .demo {
            Label("DEMO", systemImage: "drop.fill")
                .foregroundStyle(.secondary)
        } else {
            Label("ISLET", systemImage: "drop.fill")
                .foregroundStyle(.secondary)
        }
    }
}

private struct SmallGlucoseView: View {
    let model: GlucoseWidgetModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            model.header
                .font(.system(size: 11, weight: .bold, design: .rounded))
                .labelStyle(.titleAndIcon)
                .lineLimit(1)
                .minimumScaleFactor(0.8)

            HStack(alignment: .center, spacing: 3) {
                Text(model.value)
                    .font(.system(size: 46, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
                TrendArrowView(trend: model.latest.trend, size: 20)
            }
            .foregroundStyle(model.color)
            .widgetAccentable()
            .padding(.top, 2)

            HStack(spacing: 4) {
                if let delta = model.delta { Text(delta).monospacedDigit() }
                Text(model.latest.date, style: .time)
            }
            .font(.system(size: 12, weight: .medium, design: .rounded))
            .foregroundStyle(.secondary)

            model.sparkline(lineWidth: 2)
                .frame(maxHeight: .infinity)
                .padding(.top, 6)
                .opacity(model.isStale ? 0.5 : 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

private struct MediumGlucoseView: View {
    let model: GlucoseWidgetModel

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                model.header
                    .font(.system(size: 11, weight: .bold, design: .rounded))
                    .lineLimit(1)
                HStack(alignment: .center, spacing: 4) {
                    Text(model.value)
                        .font(.system(size: 50, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .minimumScaleFactor(0.6)
                        .lineLimit(1)
                    TrendArrowView(trend: model.latest.trend, size: 22)
                }
                .foregroundStyle(model.color)
                .widgetAccentable()
                HStack(spacing: 5) {
                    Text(model.unit.label)
                    if let delta = model.delta {
                        Text("·")
                        Text(delta).monospacedDigit()
                    }
                    Text("·")
                    Text(model.latest.date, style: .time)
                }
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: true, vertical: false)

            model.sparkline(lineWidth: 2.5)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .opacity(model.isStale ? 0.5 : 1)
        }
    }
}

private struct CircularGlucoseView: View {
    let model: GlucoseWidgetModel

    var body: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: -1) {
                Text(model.value)
                    .font(.system(size: 20, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .minimumScaleFactor(0.5)
                    .lineLimit(1)
                    .widgetAccentable()
                if model.isStale {
                    Image(systemName: "antenna.radiowaves.left.and.right.slash")
                        .font(.system(size: 10, weight: .semibold))
                } else {
                    TrendArrowView(trend: model.latest.trend, size: 11)
                }
            }
            .padding(.horizontal, 4)
            .opacity(model.isStale ? 0.6 : 1)
        }
    }
}

private struct RectangularGlucoseView: View {
    let model: GlucoseWidgetModel

    var body: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .center, spacing: 2) {
                    Text(model.value)
                        .font(.system(size: 28, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .minimumScaleFactor(0.6)
                        .lineLimit(1)
                    TrendArrowView(trend: model.latest.trend, size: 13)
                }
                .widgetAccentable()
                HStack(spacing: 3) {
                    if model.isStale {
                        Image(systemName: "antenna.radiowaves.left.and.right.slash")
                    } else if let delta = model.delta {
                        Text(delta).monospacedDigit()
                    }
                    Text(model.latest.date, style: .time)
                }
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: true, vertical: false)

            model.sparkline(lineWidth: 1.8, showsBand: false)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .opacity(model.isStale ? 0.6 : 1)
    }
}

private struct InlineGlucoseView: View {
    let model: GlucoseWidgetModel

    var body: some View {
        if model.isStale {
            Text("\(model.value) · no recent data")
        } else {
            Text("\(model.value) \(model.latest.trend.arrow)\(model.delta.map { "  \($0)" } ?? "")")
        }
    }
}

// MARK: - Previews

#Preview("Small", as: .systemSmall) {
    GlucoseWidget()
} timeline: {
    GlucoseEntry.sample(at: Date(timeIntervalSince1970: 1_700_000_000))
    GlucoseEntry.sample(at: Date(timeIntervalSince1970: 1_700_010_000))
}

#Preview("Medium", as: .systemMedium) {
    GlucoseWidget()
} timeline: {
    GlucoseEntry.sample(at: Date(timeIntervalSince1970: 1_700_000_000))
}

#Preview("Lock Screen", as: .accessoryRectangular) {
    GlucoseWidget()
} timeline: {
    GlucoseEntry.sample(at: Date(timeIntervalSince1970: 1_700_000_000))
}
