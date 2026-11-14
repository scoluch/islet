import Foundation
import Security

/// Stores Dexcom credentials and other secrets in the Keychain, in the app group's access group so the
/// widget extension can read them too. Accessible after first unlock, so background refresh and widget
/// reloads work while the phone is locked.
public enum Keychain {
    private static let service = "Islet.DexcomShare"
    private static let account = "credentials"
    private static let sessionAccount = "dexcom.session"

    public struct Failure: Error, LocalizedError {
        public let status: OSStatus
        public var errorDescription: String? { "Couldn't save to the Keychain (\(status))." }
    }

    public static func save(_ credentials: DexcomCredentials) throws {
        try saveData(try JSONEncoder().encode(credentials), account: account)
    }

    public static func load() -> DexcomCredentials? {
        loadData(account: account).flatMap { try? JSONDecoder().decode(DexcomCredentials.self, from: $0) }
    }

    /// Removes the credentials and the Dexcom session that goes with them.
    public static func delete() {
        delete(account: account)
        delete(account: sessionAccount)
    }

    /// The last Dexcom session, so a widget reload doesn't have to sign in again.
    public static var session: DexcomSession? {
        get { loadData(account: sessionAccount).flatMap { try? JSONDecoder().decode(DexcomSession.self, from: $0) } }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) {
                try? saveData(data, account: sessionAccount)
            } else {
                delete(account: sessionAccount)
            }
        }
    }

    public static func saveString(_ value: String, account: String) {
        if value.isEmpty { delete(account: account) } else { try? saveData(Data(value.utf8), account: account) }
    }

    public static func loadString(account: String) -> String? {
        loadData(account: account).map { String(decoding: $0, as: UTF8.self) }
    }

    private static func baseQuery(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private static func saveData(_ data: Data, account: String) throws {
        delete(account: account)
        var query = baseQuery(account)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        query[kSecAttrAccessGroup as String] = SharedStore.appGroup
        var status = SecItemAdd(query as CFDictionary, nil)
        if status == errSecMissingEntitlement {
            // Built without the app group: keep working, just without sharing.
            query.removeValue(forKey: kSecAttrAccessGroup as String)
            status = SecItemAdd(query as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Failure(status: status) }
    }

    private static func loadData(account: String) -> Data? {
        if let data = copy(account, group: SharedStore.appGroup) { return data }
        // Items saved before the widget existed live in the app's private access group; move them over.
        guard let data = copy(account, group: nil) else { return nil }
        try? saveData(data, account: account)
        return data
    }

    private static func copy(_ account: String, group: String?) -> Data? {
        var query = baseQuery(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        if let group { query[kSecAttrAccessGroup as String] = group }
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    /// Deletes the item from every access group this process can reach.
    private static func delete(account: String) {
        SecItemDelete(baseQuery(account) as CFDictionary)
    }
}
