import Foundation
import Combine
import Security

private struct SavedAdminSession: Codable {
    let token: String
    let expiresAt: Date

    var valid: Bool {
        token.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil && expiresAt > Date()
    }

    static func load(origin: URL) throws -> SavedAdminSession? {
        var query = key(origin)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = result as? Data else { throw storageError() }
        guard let saved = try? JSONDecoder().decode(Self.self, from: bytes), saved.valid else {
            remove(origin: origin)
            return nil
        }
        return saved
    }

    func save(origin: URL) throws {
        let data = try JSONEncoder().encode(self)
        let query = Self.key(origin)
        let attributes = [kSecValueData: data] as CFDictionary
        let status = SecItemUpdate(query as CFDictionary, attributes)
        if status == errSecItemNotFound {
            var record = query
            record[kSecValueData] = data
            record[kSecAttrAccessible] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else { throw Self.storageError() }
        } else if status != errSecSuccess {
            throw Self.storageError()
        }
    }

    static func remove(origin: URL) { SecItemDelete(key(origin) as CFDictionary) }

    private static func key(_ origin: URL) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: "vip.longcheng.quoteadmin.session",
         kSecAttrAccount: origin.absoluteString]
    }

    private static func storageError() -> AdminAPIError {
        AdminAPIError(status: 0, code: "SESSION_STORAGE_UNAVAILABLE", message: "暂时无法读取或保存登录状态，请解锁设备后重试。")
    }
}

struct AdminIdentity: Decodable {
    let userId: String
    let username: String
    let displayName: String?
    let permissions: [String]
    var canManageAccounts = false

    private enum CodingKeys: String, CodingKey {
        case userId, username, displayName, permissions
    }

    func has(_ permission: String) -> Bool {
        permissions.contains(permission)
    }
}

struct AdminOK: Decodable {}

struct AdminAPIError: LocalizedError {
    let status: Int
    let code: String?
    let message: String

    var errorDescription: String? { message }
}

private struct AdminLogin: Decodable {
    let admin: AdminIdentity
}

private struct AdminAccount: Decodable {
    let account: AdminIdentity
    let canManageAccounts: Bool
}

private struct AdminErrorEnvelope: Decodable {
    struct Detail: Decodable {
        let code: String?
        let message: String
    }

    let error: Detail
}

private final class AdminRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

@MainActor
final class AdminSession: ObservableObject {
    @Published private(set) var identity: AdminIdentity?
    @Published private(set) var signInNotice: String?
    @Published private(set) var isRestoringSession = true
    @Published private(set) var restoreFailure: String?

    private static let productionOrigin = URL(string: "https://api.longcheng.vip")!
    private let origin: URL
    private let storesCredentials: Bool
    private var transport: URLSession
    private var generation = UUID()
    private var checkedSavedSession = false
    private var restoreInFlight = false
    private var savedExpiration: Date?

    init() {
        origin = Self.productionOrigin
        storesCredentials = true
        transport = Self.makeTransport()
    }

    #if DEBUG
    // Used by the isolated API smoke check. The iOS application always uses init().
    init(loopbackPort: UInt16) {
        origin = URL(string: "http://127.0.0.1:\(loopbackPort)")!
        storesCredentials = false
        transport = Self.makeTransport()
        checkedSavedSession = true
        isRestoringSession = false
    }
    #endif

    func login(username: String, password: String) async throws {
        let attempt = generation
        signInNotice = nil
        do {
            let response: AdminLogin = try await send(
                "/login",
                method: "POST",
                body: ["username": username.trimmingCharacters(in: .whitespacesAndNewlines), "password": password],
                key: nil
            )
            let details: AdminAccount = try await send("/account", method: "GET", body: nil, key: nil)
            guard details.account.userId == response.admin.userId else {
                throw invalidResponse()
            }
            var verified = details.account
            verified.canManageAccounts = details.canManageAccounts
            guard attempt == generation else { throw CancellationError() }
            try persistSession()
            checkedSavedSession = true
            isRestoringSession = false
            restoreFailure = nil
            identity = verified
        } catch {
            if attempt == generation { clearSession() }
            throw error
        }
    }

    func resume() async {
        if identity != nil {
            await refreshIdentity()
        } else if !checkedSavedSession {
            await restoreSavedSession()
        }
    }

    func restoreSavedSession() async {
        guard !restoreInFlight, identity == nil else { return }
        let attempt = generation
        restoreInFlight = true
        isRestoringSession = true
        restoreFailure = nil
        defer {
            restoreInFlight = false
            if attempt == generation { isRestoringSession = false }
        }
        do {
            guard storesCredentials, let saved = try SavedAdminSession.load(origin: origin) else {
                checkedSavedSession = true
                return
            }
            let properties: [HTTPCookiePropertyKey: Any] = [
                .name: "lc_quote_admin", .value: saved.token, .domain: origin.host!,
                .path: "/api/v1/admin", .secure: true, .expires: saved.expiresAt
            ]
            guard let cookie = HTTPCookie(properties: properties) else { throw invalidResponse() }
            transport.configuration.httpCookieStorage?.setCookie(cookie)
            savedExpiration = saved.expiresAt
            let details: AdminAccount = try await send("/account", method: "GET", body: nil, key: nil)
            guard generation == attempt else { throw CancellationError() }
            var verified = details.account
            verified.canManageAccounts = details.canManageAccounts
            try persistSession()
            checkedSavedSession = true
            identity = verified
        } catch {
            guard generation == attempt else { return }
            if let failure = error as? AdminAPIError, failure.status == 401 {
                clearSession(notice: "登录已失效，请重新登录。")
            } else if !(error is CancellationError) {
                restoreFailure = AdminPresentation.message(error)
            }
        }
    }

    func refreshIdentity() async {
        guard let previous = identity else { return }
        do {
            let details: AdminAccount = try await request("/account")
            guard identity?.userId == previous.userId, details.account.userId == previous.userId else { return }
            var updated = details.account
            updated.canManageAccounts = details.canManageAccounts
            identity = updated
        } catch {
            // request() clears expired sessions. A transient network failure can be retried in the current view.
        }
    }

    func logout() async {
        let current = generation
        defer { if current == generation { clearSession() } }
        let _: AdminOK? = try? await request("/logout", method: "POST")
    }

    func clearSession() {
        clearSession(notice: nil)
    }

    func request<T: Decodable>(
        _ path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        key: String? = nil
    ) async throws -> T {
        guard identity != nil else {
            throw AdminAPIError(status: 401, code: "ADMIN_UNAUTHORIZED", message: "请先登录。")
        }
        let current = generation
        do {
            return try await send(path, method: method, body: body, key: key)
        } catch let error as AdminAPIError {
            if error.status == 401, current == generation {
                clearSession(notice: "登录已失效，请重新登录。")
            }
            throw error
        }
    }

    private func clearSession(notice: String?) {
        generation = UUID()
        transport.invalidateAndCancel()
        transport = Self.makeTransport()
        identity = nil
        signInNotice = notice
        checkedSavedSession = true
        isRestoringSession = false
        restoreFailure = nil
        savedExpiration = nil
        if storesCredentials { SavedAdminSession.remove(origin: origin) }
    }

    private func send<T: Decodable>(
        _ path: String,
        method: String,
        body: [String: Any]?,
        key: String?
    ) async throws -> T {
        guard path.hasPrefix("/"), !path.hasPrefix("//"),
              !path.contains("\\"),
              let endpoint = URL(string: origin.absoluteString + "/api/v1/admin" + path),
              endpoint.fragment == nil, endpoint.host == origin.host,
              endpoint.path.hasPrefix("/api/v1/admin/"),
              !endpoint.path.split(separator: "/").contains(where: { $0 == ".." || $0 == "." }) else {
            throw AdminAPIError(status: 0, code: nil, message: "后台请求路径有误。")
        }

        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if method != "GET" {
            request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body ?? [:])
        }
        if let key { request.setValue(key, forHTTPHeaderField: "Idempotency-Key") }

        let current = generation
        let (data, response) = try await transport.data(for: request)
        guard current == generation else { throw CancellationError() }
        guard let response = response as? HTTPURLResponse else { throw invalidResponse() }
        if !(200..<300).contains(response.statusCode) {
            let detail = try? JSONDecoder().decode(AdminErrorEnvelope.self, from: data).error
            throw AdminAPIError(
                status: response.statusCode,
                code: detail?.code,
                message: detail?.message ?? "报价后台暂时无法处理这次请求（\(response.statusCode)）。"
            )
        }
        if identity != nil, response.value(forHTTPHeaderField: "Set-Cookie") != nil {
            // A completed business operation remains successful if local storage is temporarily locked.
            try? persistSession()
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw invalidResponse()
        }
    }

    private func persistSession() throws {
        guard storesCredentials else { return }
        let target = origin.appendingPathComponent("api/v1/admin/account")
        let cookies = transport.configuration.httpCookieStorage?.cookies(for: target) ?? []
        guard let cookie = cookies.first(where: { $0.name == "lc_quote_admin" }),
              let expiration = cookie.expiresDate else {
            SavedAdminSession.remove(origin: origin)
            savedExpiration = nil
            return
        }
        let saved = SavedAdminSession(token: cookie.value, expiresAt: expiration)
        guard saved.valid else {
            SavedAdminSession.remove(origin: origin)
            savedExpiration = nil
            return
        }
        if let previous = savedExpiration, abs(previous.timeIntervalSince(expiration)) < 300 { return }
        try saved.save(origin: origin)
        savedExpiration = expiration
    }

    private func invalidResponse() -> AdminAPIError {
        AdminAPIError(status: 0, code: nil, message: "后台返回的数据格式有误，请刷新重试。")
    }

    private static func makeTransport() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.httpShouldSetCookies = true
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 35
        return URLSession(configuration: configuration, delegate: AdminRedirectPolicy(), delegateQueue: nil)
    }
}

enum AdminPresentation {
    private static let fractionalUTC: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let utc = ISO8601DateFormatter()

    private static let localTime: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
        formatter.dateFormat = "yyyy/MM/dd HH:mm:ss"
        return formatter
    }()

    static func money(_ cents: Int) -> String {
        (Decimal(cents) / 100).formatted(.currency(code: "CNY")
            .precision(.fractionLength(0...2))
            .locale(Locale(identifier: "zh_CN")))
    }

    static func stamp(_ value: String?) -> String {
        guard let value, let date = fractionalUTC.date(from: value) ?? utc.date(from: value) else { return "—" }
        return localTime.string(from: date)
    }

    static func path(_ raw: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }

    static func brand(_ id: String) -> String {
        QuoteBrandPreset.find(id)?.name ?? id
    }

    static func message(_ error: Error) -> String {
        if let network = error as? URLError {
            switch network.code {
            case .notConnectedToInternet, .networkConnectionLost:
                return "网络连接不可用，请连接网络后重试。"
            case .timedOut:
                return "连接报价后台超时，请重试。"
            case .cancelled:
                return "操作已取消。"
            default:
                return "暂时无法连接报价后台，请稍后重试。"
            }
        }
        return error.localizedDescription
    }
}
