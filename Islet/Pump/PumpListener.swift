import CoreBluetooth
import Foundation
import IsletKit
import os

/// Passively listens to the insulin pump through the official Tandem app's Bluetooth link.
///
/// iOS shares one physical link between apps: we attach to the pump the Tandem app is
/// connected to, subscribe to its status, change-event and history characteristics, and
/// receive the pump's replies to the Tandem app. The pump authenticates the link, not the app,
/// so nothing here needs credentials. **It never writes to the pump.**
///
/// Background design: no timers. After the pump has been found once, a pending `connect` is
/// always outstanding on it, so iOS relaunches the app (CoreBluetooth state restoration) when
/// the link comes up or a notification arrives, as long as the user hasn't force-quit Islet.
/// Must be created at launch, so a background relaunch can restore it.
final class PumpListener: NSObject, @unchecked Sendable {
    enum State: String, Sendable {
        case bluetoothOff, unauthorized
        /// Never found a pump: waiting for the Tandem app to connect while Islet is open.
        case searching
        /// Pump known; waiting for the link to come up.
        case waiting
        case listening
    }

    enum Channel: String, Sendable {
        case status, history
    }

    struct Handlers: Sendable {
        var message: @Sendable (Channel, PumpMessage, Date) -> Void
        var events: @Sendable (UInt32, Date) -> Void
        var state: @Sendable (State) -> Void
    }

    private static let restoreIdentifier = "Islet.pump"
    private static let savedPumpKey = "pump.peripheral"
    nonisolated(unsafe) private static let service = CBUUID(string: TandemUUID.pumpService)
    nonisolated(unsafe) private static let currentStatus = CBUUID(string: TandemUUID.currentStatus)
    nonisolated(unsafe) private static let qualifyingEvents = CBUUID(string: TandemUUID.qualifyingEvents)
    nonisolated(unsafe) private static let historyLog = CBUUID(string: TandemUUID.historyLog)
    nonisolated(unsafe) private static let watched = [currentStatus, qualifyingEvents, historyLog]

    private let handlers: Handlers
    private let queue = DispatchQueue(label: "Islet.pump")
    private let log = Logger(subsystem: "Islet", category: "pump")
    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var assemblers: [CBUUID: PumpPacketAssembler] = [:]
    private var searchTimer: DispatchSourceTimer?
    private var stopped = false

    private(set) var state: State = .waiting {
        didSet { if state != oldValue { handlers.state(state) } }
    }

    /// Handlers are called on the listener's private queue. They're passed in up front because a
    /// background relaunch can deliver data as soon as CoreBluetooth starts.
    init(handlers: Handlers) {
        self.handlers = handlers
        super.init()
        central = CBCentralManager(delegate: self, queue: queue, options: [
            CBCentralManagerOptionRestoreIdentifierKey: Self.restoreIdentifier,
            CBCentralManagerOptionShowPowerAlertKey: false,
        ])
    }

    /// Stop listening and drop the pending connection (the role changed away from pump).
    func stop() {
        queue.async { [self] in
            stopped = true
            searchTimer?.cancel()
            searchTimer = nil
            if let p = peripheral { central.cancelPeripheralConnection(p) }
            peripheral = nil
        }
    }

    /// Forget the saved pump, e.g. after pairing a new one.
    static func forgetPump() {
        UserDefaults.standard.removeObject(forKey: savedPumpKey)
    }

    // MARK: - Attaching

    private func attach() {
        guard !stopped, central.state == .poweredOn else { return }
        if let p = peripheral {
            if p.state == .connected { subscribe(p); return }
            if p.state == .connecting { state = .waiting; return }
        }

        // The Tandem app's live connection, if it has one right now.
        let connected = central.retrieveConnectedPeripherals(withServices: [Self.service])
        if let p = connected.first(where: Self.looksLikePump) ?? connected.first {
            use(p)
            central.connect(p) // Joins the existing link; completes at once.
            return
        }
        // The pump we found before: wait for its link to come up, however long that takes.
        if let p = savedPump() {
            use(p)
            state = .waiting
            central.connect(p)
            return
        }
        state = .searching
        startSearching()
    }

    private func use(_ p: CBPeripheral) {
        stopSearching()
        peripheral = p
        p.delegate = self
        UserDefaults.standard.set(p.identifier.uuidString, forKey: Self.savedPumpKey)
    }

    private func savedPump() -> CBPeripheral? {
        guard let s = UserDefaults.standard.string(forKey: Self.savedPumpKey),
              let id = UUID(uuidString: s) else { return nil }
        return central.retrievePeripherals(withIdentifiers: [id]).first
    }

    private static func looksLikePump(_ p: CBPeripheral) -> Bool {
        let name = p.name ?? ""
        return name.hasPrefix("tslim") || name.hasPrefix("Tandem")
    }

    /// Only until the pump is found the first time, and only while the app runs.
    private func startSearching() {
        guard searchTimer == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 10, repeating: 10)
        t.setEventHandler { [weak self] in self?.attach() }
        t.resume()
        searchTimer = t
    }

    private func stopSearching() {
        searchTimer?.cancel()
        searchTimer = nil
    }

    private func subscribe(_ p: CBPeripheral) {
        if let svc = p.services?.first(where: { $0.uuid == Self.service }) {
            p.discoverCharacteristics(Self.watched, for: svc)
        } else {
            p.discoverServices([Self.service])
        }
    }

    // MARK: - Messages

    private func handle(_ value: [UInt8], from uuid: CBUUID) {
        let now = Date()
        if uuid == Self.qualifyingEvents {
            guard value.count >= 4 else { return }
            let bits = UInt32(value[0]) | UInt32(value[1]) << 8 | UInt32(value[2]) << 16 | UInt32(value[3]) << 24
            if bits != 0 { handlers.events(bits, now) }
            return
        }
        let channel: Channel = uuid == Self.historyLog ? .history : .status
        var assembler = assemblers[uuid] ?? PumpPacketAssembler()
        defer { assemblers[uuid] = assembler }
        do {
            if let message = try assembler.feed(value) { handlers.message(channel, message, now) }
        } catch {
            log.error("dropped \(channel.rawValue, privacy: .public) chunk: \(String(describing: error), privacy: .public)")
        }
    }
}

// MARK: - CBCentralManagerDelegate

extension PumpListener: CBCentralManagerDelegate {
    func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        if let p = (dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral])?.first {
            peripheral = p
            p.delegate = self
        }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            attach()
        case .unauthorized:
            state = .unauthorized
        default:
            state = .bluetoothOff
            assemblers.removeAll()
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect p: CBPeripheral) {
        subscribe(p)
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        attach()
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        assemblers.removeAll()
        guard !stopped else { return }
        // Keep a pending connection so iOS wakes us when the link comes back.
        state = .waiting
        central.connect(p)
    }
}

// MARK: - CBPeripheralDelegate

extension PumpListener: CBPeripheralDelegate {
    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        guard let svc = p.services?.first(where: { $0.uuid == Self.service }) else { return }
        p.discoverCharacteristics(Self.watched, for: svc)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor svc: CBService, error: Error?) {
        for c in svc.characteristics ?? [] where Self.watched.contains(c.uuid) && !c.isNotifying {
            p.setNotifyValue(true, for: c)
        }
        if svc.characteristics?.contains(where: { $0.uuid == Self.currentStatus && $0.isNotifying }) == true {
            state = .listening
        }
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor c: CBCharacteristic, error: Error?) {
        if c.isNotifying, c.uuid == Self.currentStatus { state = .listening }
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor c: CBCharacteristic, error: Error?) {
        guard error == nil, let v = c.value else { return }
        handle([UInt8](v), from: c.uuid)
    }
}
