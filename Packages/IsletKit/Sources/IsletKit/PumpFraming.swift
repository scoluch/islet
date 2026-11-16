import Foundation

// Tandem t:slim X2 / Mobi Bluetooth framing, after jwoglom/pumpX2 (`Packetize`, `PacketArrayList`).
// Islet only listens: it reassembles and checks what the pump sends to the official Tandem app,
// and the push server decodes the contents.

/// The pump's service and the characteristics Islet listens to (pumpX2 `ServiceUUID` / `CharacteristicUUID`).
public enum TandemUUID {
    public static let pumpService = "FDFB"
    public static let currentStatus = "7B83FFF6-9F77-4E5C-8064-AAE2C24838B9"
    public static let qualifyingEvents = "7B83FFF7-9F77-4E5C-8064-AAE2C24838B9"
    public static let historyLog = "7B83FFF8-9F77-4E5C-8064-AAE2C24838B9"
}

/// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), emitted little-endian, as the pump uses.
public func tandemCRC16(_ data: some Sequence<UInt8>) -> [UInt8] {
    var crc: UInt16 = 0xFFFF
    for b in data {
        crc ^= UInt16(b) << 8
        for _ in 0..<8 {
            crc = (crc & 0x8000) != 0 ? (crc << 1) ^ 0x1021 : crc << 1
        }
    }
    return [UInt8(crc & 0xFF), UInt8(crc >> 8)]
}

/// A complete message reassembled from one or more notifications.
public struct PumpMessage: Equatable, Sendable {
    public let opcode: Int8
    public let txId: UInt8
    /// The declared cargo, without header and CRC.
    public let cargo: [UInt8]

    public init(opcode: Int8, txId: UInt8, cargo: [UInt8]) {
        self.opcode = opcode
        self.txId = txId
        self.cargo = cargo
    }
}

public enum PumpFramingError: Error, Equatable {
    case shortChunk, badCRC, truncated
}

/// Reassembles messages from the notifications of one characteristic.
///
/// Chunk:   `[remaining (low nibble), txId, payload...]`
/// Message: `[opcode, txId, cargoLen, cargo..., crc16 LE]`
public struct PumpPacketAssembler: Sendable {
    private var buffer: [UInt8] = []
    private var txId: UInt8?

    public init() {}

    /// Feed one notification value. Returns a message when its last chunk arrives.
    public mutating func feed(_ chunk: [UInt8]) throws -> PumpMessage? {
        guard chunk.count >= 2 else { throw PumpFramingError.shortChunk }
        let remaining = chunk[0] & 0x0F
        let tx = chunk[1]
        if let current = txId, current != tx {
            buffer.removeAll() // A new transaction started before the last finished; drop the partial.
        }
        txId = tx
        buffer.append(contentsOf: chunk[2...])
        guard remaining == 0 else { return nil }

        defer {
            buffer.removeAll()
            txId = nil
        }
        guard buffer.count >= 5 else { throw PumpFramingError.truncated }
        let body = Array(buffer.dropLast(2))
        guard tandemCRC16(body) == Array(buffer.suffix(2)) else { throw PumpFramingError.badCRC }
        guard body.count == 3 + Int(body[2]) else { throw PumpFramingError.truncated }
        return PumpMessage(opcode: Int8(bitPattern: body[0]), txId: body[1], cargo: Array(body[3...]))
    }
}

extension Array where Element == UInt8 {
    var hexString: String { map { String(format: "%02x", $0) }.joined() }
}

extension PumpMessage {
    public var cargoHex: String { cargo.hexString }
}
