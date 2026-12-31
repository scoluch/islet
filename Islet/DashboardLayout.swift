import Foundation

/// Device-local presentation preferences, independent of server alert settings.
struct DashboardLayout: RawRepresentable, Equatable {
    enum Module: String, CaseIterable {
        case history, pump, timeInRange, liveActivity
    }

    private(set) var order = Module.allCases
    private var hidden: Set<Module> = []

    init() {}

    // Keep unknown or duplicated entries from hiding newly added modules.
    init?(rawValue: String) {
        var saved: [Module] = []
        for entry in rawValue.split(separator: ",") {
            let disabled = entry.first == "-"
            guard let module = Module(rawValue: String(entry.dropFirst(disabled ? 1 : 0))),
                  !saved.contains(module) else { continue }
            saved.append(module)
            if disabled { hidden.insert(module) }
        }
        order = saved + Module.allCases.filter { !saved.contains($0) }
    }

    var rawValue: String {
        order.map { (hidden.contains($0) ? "-" : "") + $0.rawValue }.joined(separator: ",")
    }

    subscript(visible module: Module) -> Bool {
        get { !hidden.contains(module) }
        set {
            if newValue { hidden.remove(module) } else { hidden.insert(module) }
        }
    }

    func available(hasPump: Bool) -> [Module] {
        order.filter { $0 != .pump || hasPump }
    }

    mutating func reorder(_ modules: [Module]) {
        // Preserve the slot of a temporarily unavailable pump.
        let slots = order.indices.filter { modules.contains(order[$0]) }
        guard slots.count == modules.count, Set(modules).count == modules.count else { return }
        for (index, module) in zip(slots, modules) { order[index] = module }
    }
}
