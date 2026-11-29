import Foundation
import SwiftUI

private enum SettingsPermission: String, CaseIterable, Identifiable {
    case quotes, users, presence, settings, content, audit

    var id: String { rawValue }

    var title: String {
        switch self {
        case .quotes: "报价及采销维护"
        case .users: "用户审批及资料"
        case .presence: "近期活跃"
        case .settings: "活跃统计设置"
        case .content: "小程序内容管理"
        case .audit: "查看操作日志"
        }
    }

    static func title(for value: String) -> String {
        Self(rawValue: value)?.title ?? value
    }
}

private enum SettingsFormError: LocalizedError {
    case invalid(String)

    var errorDescription: String? {
        switch self {
        case let .invalid(message): message
        }
    }
}

private enum SettingsValidation {
    static let usernameHint = "用 3–64 个小写字母、数字、点、下划线或短横线，以字母或数字开头。"
    static let passwordHint = "密码须为 18–128 个字符。"

    static func username(_ value: String) throws -> String {
        let username = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard username.range(of: "^[a-z0-9][a-z0-9_.-]{2,63}$", options: .regularExpression) != nil else {
            throw SettingsFormError.invalid(usernameHint)
        }
        return username
    }

    static func password(_ value: String, confirmation: String, existing: String) throws -> String {
        guard value == confirmation else { throw SettingsFormError.invalid("两次输入的密码不一致。") }
        guard (18...128).contains(value.utf16.count) else { throw SettingsFormError.invalid(passwordHint) }
        guard value != existing else { throw SettingsFormError.invalid("新密码须与当前密码不同。") }
        return value
    }

    static func displayName(_ value: String) throws -> String {
        let name = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...32).contains(name.unicodeScalars.count) else {
            throw SettingsFormError.invalid("请输入 1–32 个字符的姓名。")
        }
        return name
    }

    static func currentPassword(_ value: String) throws -> String {
        guard !value.isEmpty, value.utf16.count <= 128 else {
            throw SettingsFormError.invalid("请输入当前密码。")
        }
        return value
    }
}

private struct AdminSettingsForm<Fields: View>: View {
    @Environment(\.dismiss) private var dismiss
    @State private var submitting = false
    @State private var error: String?

    let title: String
    let actionTitle: String
    let destructive: Bool
    let save: @MainActor () async throws -> Void
    @ViewBuilder let fields: () -> Fields

    init(
        title: String,
        actionTitle: String = "保存",
        destructive: Bool = false,
        save: @escaping @MainActor () async throws -> Void,
        @ViewBuilder fields: @escaping () -> Fields
    ) {
        self.title = title
        self.actionTitle = actionTitle
        self.destructive = destructive
        self.save = save
        self.fields = fields
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.circle")
                            .foregroundStyle(.red)
                    }
                }
                fields()
                    .disabled(submitting)
            }
            .navigationTitle(title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消", role: .cancel) { dismiss() }
                        .disabled(submitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if submitting {
                        ProgressView().accessibilityLabel("正在保存")
                    } else {
                        Button(actionTitle, role: destructive ? .destructive : nil, action: submit)
                            .fontWeight(.semibold)
                    }
                }
            }
        }
        .interactiveDismissDisabled(submitting)
    }

    private func submit() {
        guard !submitting else { return }
        submitting = true
        error = nil
        Task { @MainActor in
            defer { submitting = false }
            do {
                try await save()
                dismiss()
            } catch {
                guard !Task.isCancelled else { return }
                self.error = AdminPresentation.message(error)
            }
        }
    }
}

private struct QuoteActivitySettings: Decodable, Identifiable {
    struct Values: Decodable {
        let heartbeatSeconds: Int
        let presenceSeconds: Int
    }

    let settings: Values
    let version: Int
    var id: Int { version }
}

struct QuoteSettingsView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var activity: QuoteActivitySettings?
    @State private var activityError: String?
    @State private var loading = false
    @State private var activityRead = 0
    @State private var editLogin = false
    @State private var editActivity: QuoteActivitySettings?

    var body: some View {
        Form {
            if let identity = session.identity {
                Section("登录账号") {
                    LabeledContent("账号", value: identity.username)
                    if let name = identity.displayName, !name.isEmpty {
                        LabeledContent("姓名", value: name)
                    }
                    Button {
                        editLogin = true
                    } label: {
                        Label("修改登录账号和密码", systemImage: "key")
                    }
                }

                Section("后台权限") {
                    ForEach(identity.permissions, id: \.self) { permission in
                        Label(SettingsPermission.title(for: permission), systemImage: "checkmark.shield")
                    }
                    if identity.canManageAccounts {
                        NavigationLink {
                            QuoteAdminAccountsView()
                        } label: {
                            Label("管理员管理", systemImage: "person.badge.key")
                        }
                    }
                }

                if identity.has("settings") {
                    Section {
                        if let activity {
                            LabeledContent("前台心跳", value: "\(activity.settings.heartbeatSeconds) 秒")
                            LabeledContent("活跃超时", value: "\(activity.settings.presenceSeconds) 秒")
                            Button("编辑统计设置") { editActivity = activity }
                        } else if loading {
                            ProgressView("正在读取统计设置…")
                        }
                        if let activityError {
                            Label(activityError, systemImage: "exclamationmark.circle")
                                .foregroundStyle(.red)
                            Button("重新读取") { Task { await loadActivity() } }
                        }
                    } header: {
                        Text("活跃统计")
                    } footer: {
                        Text("超时的小程序会话将从近期活跃名单移除。")
                    }
                }
            }
        }
        .navigationTitle("管理设置")
        .task { await loadActivity() }
        .refreshable { await loadActivity() }
        .sheet(isPresented: $editLogin) {
            if let identity = session.identity {
                QuoteLoginEditor(username: identity.username)
            }
        }
        .sheet(item: $editActivity) { selected in
            QuoteActivityEditor(original: selected) { saved in
                activityRead += 1
                loading = false
                activity = saved
                activityError = nil
            }
        }
    }

    private func loadActivity() async {
        guard session.identity?.has("settings") == true, !loading else { return }
        activityRead += 1
        let read = activityRead
        loading = true
        activityError = nil
        defer { if read == activityRead { loading = false } }
        do {
            let result: QuoteActivitySettings = try await session.request("/settings")
            if read == activityRead { activity = result }
        } catch {
            guard !Task.isCancelled, read == activityRead else { return }
            activityError = AdminPresentation.message(error)
        }
    }
}

private struct QuoteLoginEditor: View {
    @EnvironmentObject private var session: AdminSession
    @State private var username: String
    @State private var currentPassword = ""
    @State private var password = ""
    @State private var confirmation = ""

    let previousUsername: String

    init(username: String) {
        previousUsername = username
        _username = State(initialValue: username)
    }

    var body: some View {
        AdminSettingsForm(title: "修改登录账号和密码", save: save) {
            Section {
                TextField("登录账号", text: $username)
                    .settingsIdentifierField()
            } footer: {
                Text(SettingsValidation.usernameHint)
            }
            Section("验证身份") {
                SecureField("当前密码", text: $currentPassword)
                    .settingsPasswordField()
            }
            Section {
                SecureField("新密码", text: $password)
                    .settingsPasswordField(isNew: true)
                SecureField("确认新密码", text: $confirmation)
                    .settingsPasswordField(isNew: true)
            } header: {
                Text("新密码")
            } footer: {
                Text("\(SettingsValidation.passwordHint) 只改账号时可留空。保存后需重新登录。")
            }
        }
    }

    private func save() async throws {
        let username = try SettingsValidation.username(username)
        let current = try SettingsValidation.currentPassword(currentPassword)
        var body = ["currentPassword": current]
        if username != previousUsername { body["username"] = username }
        if !password.isEmpty || !confirmation.isEmpty {
            body["newPassword"] = try SettingsValidation.password(password, confirmation: confirmation, existing: current)
        }
        guard body.count > 1 else { throw SettingsFormError.invalid("请修改登录账号或填写新密码。") }
        let _: AdminOK = try await session.request("/account", method: "PATCH", body: body)
        currentPassword = ""
        password = ""
        confirmation = ""
        session.clearSession()
    }
}

private struct QuoteActivityEditor: View {
    @EnvironmentObject private var session: AdminSession
    @State private var heartbeat: Int
    @State private var timeout: Int

    let original: QuoteActivitySettings
    let saved: (QuoteActivitySettings) -> Void

    init(original: QuoteActivitySettings, saved: @escaping (QuoteActivitySettings) -> Void) {
        self.original = original
        self.saved = saved
        _heartbeat = State(initialValue: original.settings.heartbeatSeconds)
        _timeout = State(initialValue: original.settings.presenceSeconds)
    }

    var body: some View {
        AdminSettingsForm(title: "编辑统计设置", save: save) {
            Section {
                Stepper("前台心跳 \(heartbeat) 秒", value: $heartbeat, in: 15...60)
                Stepper("活跃超时 \(timeout) 秒", value: $timeout, in: 30...300)
            } footer: {
                Text("活跃超时须至少为心跳间隔的两倍。")
            }
        }
    }

    private func save() async throws {
        guard timeout >= heartbeat * 2 else {
            throw SettingsFormError.invalid("活跃超时须至少为心跳间隔的两倍。")
        }
        let result: QuoteActivitySettings = try await session.request("/settings", method: "PATCH", body: [
            "settings": ["heartbeatSeconds": heartbeat, "presenceSeconds": timeout],
            "version": original.version
        ])
        saved(result)
    }
}

private struct QuoteRosterAccount: Decodable, Identifiable {
    let userId: String
    let username: String
    let displayName: String?
    let permissions: [String]
    let revision: Int
    let enabled: Bool
    let canManageAccounts: Bool

    var id: String { userId }
    var name: String { displayName.flatMap { $0.isEmpty ? nil : $0 } ?? "姓名待设置" }
}

private struct QuoteRosterResponse: Decodable {
    let accounts: [QuoteRosterAccount]
}

private enum QuoteRosterEdit: Identifiable {
    case create
    case name(QuoteRosterAccount)
    case permissions(QuoteRosterAccount)
    case status(QuoteRosterAccount)

    var account: QuoteRosterAccount? {
        switch self {
        case .create: nil
        case let .name(account), let .permissions(account), let .status(account): account
        }
    }

    var id: String { title + (account?.id ?? "") }

    var title: String {
        switch self {
        case .create: "新增管理员"
        case .name: "编辑管理员姓名"
        case .permissions: "编辑管理员权限"
        case let .status(account): account.enabled ? "停用管理员" : "恢复管理员"
        }
    }

    var actionTitle: String {
        switch self {
        case .create: "创建"
        case let .status(account): account.enabled ? "确认停用" : "确认恢复"
        default: "保存"
        }
    }

    var destructive: Bool {
        if case let .status(account) = self { return account.enabled }
        return false
    }
}

struct QuoteAdminAccountsView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var accounts: [QuoteRosterAccount]?
    @State private var loading = false
    @State private var rosterRead = 0
    @State private var error: String?
    @State private var edit: QuoteRosterEdit?

    var body: some View {
        Group {
            if session.identity?.canManageAccounts == true {
                List {
                    if let error {
                        Section {
                            Label(error, systemImage: "exclamationmark.circle")
                                .foregroundStyle(.red)
                            Button("重新读取") { Task { await load() } }
                        }
                    }
                    if let accounts {
                        if accounts.isEmpty {
                            ContentUnavailableView("暂无管理员", systemImage: "person.2")
                        } else {
                            ForEach(accounts, content: accountRow)
                        }
                    } else if loading || error == nil {
                        ProgressView("正在读取管理员…")
                    }
                }
                .toolbar {
                    ToolbarItem(placement: .primaryAction) {
                        Button { edit = .create } label: {
                            Label("新增管理员", systemImage: "person.badge.plus")
                        }
                    }
                }
                .refreshable { await load() }
                .sheet(item: $edit) { action in
                    QuoteRosterEditor(action: action) { await load() }
                }
            } else {
                ContentUnavailableView("仅主账号可管理管理员", systemImage: "lock")
            }
        }
        .navigationTitle("管理员管理")
        .task { await load() }
    }

    private func accountRow(_ account: QuoteRosterAccount) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(account.name).font(.headline)
                Text(account.username).font(.subheadline)
                Text(account.userId)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
                Text(account.permissions.map { SettingsPermission.title(for: $0) }.joined(separator: " · "))
                    .font(.caption)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .trailing, spacing: 5) {
                Text(account.canManageAccounts ? "主账号" : (account.enabled ? "已启用" : "已停用"))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(account.enabled ? Color.accentColor : Color.secondary)
                Menu {
                    Button("编辑姓名", systemImage: "person.text.rectangle") { edit = .name(account) }
                    if !account.canManageAccounts {
                        Button("编辑权限", systemImage: "checkmark.shield") { edit = .permissions(account) }
                        if account.enabled {
                            Button("停用", systemImage: "person.slash", role: .destructive) { edit = .status(account) }
                        } else {
                            Button("恢复启用", systemImage: "person.badge.plus") { edit = .status(account) }
                        }
                    }
                } label: {
                    Label("管理\(account.username)", systemImage: "ellipsis.circle")
                        .labelStyle(.iconOnly)
                        .font(.title3)
                        .frame(minWidth: 44, minHeight: 34, alignment: .trailing)
                }
            }
        }
        .padding(.vertical, 4)
    }

    private func load() async {
        guard session.identity?.canManageAccounts == true else { return }
        rosterRead += 1
        let read = rosterRead
        loading = true
        error = nil
        defer { if read == rosterRead { loading = false } }
        do {
            let result: QuoteRosterResponse = try await session.request("/accounts")
            if read == rosterRead { accounts = result.accounts }
        } catch {
            guard !Task.isCancelled, read == rosterRead else { return }
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct QuoteRosterEditor: View {
    @EnvironmentObject private var session: AdminSession
    @State private var displayName: String
    @State private var userId = ""
    @State private var username = ""
    @State private var currentPassword = ""
    @State private var initialPassword = ""
    @State private var confirmation = ""
    @State private var permissions: Set<String>

    let action: QuoteRosterEdit
    let saved: @MainActor () async -> Void

    init(action: QuoteRosterEdit, saved: @escaping @MainActor () async -> Void) {
        self.action = action
        self.saved = saved
        _displayName = State(initialValue: action.account?.displayName ?? "")
        _permissions = State(initialValue: Set(action.account?.permissions ?? []))
    }

    var body: some View {
        AdminSettingsForm(title: action.title, actionTitle: action.actionTitle, destructive: action.destructive, save: save) {
            if let account = action.account {
                Section("目标管理员") {
                    LabeledContent("登录账号", value: account.username)
                }
            }
            switch action {
            case .create:
                Section {
                    TextField("姓名", text: $displayName)
                    TextField("内部用户 ID", text: $userId)
                        .settingsIdentifierField()
                } footer: {
                    Text("请让对方先登录小程序，再到「用户审核」的全部用户中核对内部用户 ID。操作日志按填写的姓名显示。")
                }
                Section {
                    TextField("登录账号", text: $username)
                        .settingsIdentifierField()
                    SecureField("初始密码", text: $initialPassword)
                        .settingsPasswordField(isNew: true)
                    SecureField("确认初始密码", text: $confirmation)
                        .settingsPasswordField(isNew: true)
                } footer: {
                    Text("\(SettingsValidation.usernameHint) \(SettingsValidation.passwordHint)")
                }
                permissionChoices
            case .name:
                Section {
                    TextField("姓名", text: $displayName)
                } footer: {
                    Text("操作日志按此姓名显示。")
                }
            case .permissions:
                permissionChoices
            case let .status(account):
                Section {
                    Text(account.enabled ? "停用后，该账号当前的后台会话会立即失效。" : "恢复后，对方可使用原账号和密码重新登录。")
                }
            }
            Section("验证身份") {
                SecureField("主账号当前密码", text: $currentPassword)
                    .settingsPasswordField()
            }
        }
    }

    private var permissionChoices: some View {
        Section("后台权限") {
            ForEach(SettingsPermission.allCases) { permission in
                Toggle(permission.title, isOn: Binding(
                    get: { permissions.contains(permission.rawValue) },
                    set: { enabled in
                        if enabled { permissions.insert(permission.rawValue) }
                        else { permissions.remove(permission.rawValue) }
                    }
                ))
            }
        }
    }

    private func save() async throws {
        let current = try SettingsValidation.currentPassword(currentPassword)
        let selected = SettingsPermission.allCases.map(\.rawValue).filter { permissions.contains($0) }
        switch action {
        case .create:
            let name = try SettingsValidation.displayName(displayName)
            let login = try SettingsValidation.username(username)
            let id = userId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard id.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else {
                throw SettingsFormError.invalid("请输入有效的内部用户 ID。")
            }
            guard !selected.isEmpty else { throw SettingsFormError.invalid("请至少选择一项后台权限。") }
            let password = try SettingsValidation.password(initialPassword, confirmation: confirmation, existing: current)
            let _: AdminOK = try await session.request("/accounts", method: "POST", body: [
                "currentPassword": current, "userId": id, "username": login,
                "displayName": name, "password": password, "permissions": selected
            ])
        case let .name(account):
            let name = try SettingsValidation.displayName(displayName)
            let previous = account.displayName ?? ""
            guard name != previous else { throw SettingsFormError.invalid("请先修改姓名。") }
            let _: AdminOK = try await session.request("/accounts/\(AdminPresentation.path(account.id))/name", method: "PATCH", body: [
                "currentPassword": current, "displayName": name, "previousDisplayName": previous
            ])
        case let .permissions(account):
            guard !selected.isEmpty else { throw SettingsFormError.invalid("请至少选择一项后台权限。") }
            guard Set(selected) != Set(account.permissions) else { throw SettingsFormError.invalid("请先调整权限。") }
            try await update(account, current: current, permissions: selected, enabled: account.enabled)
        case let .status(account):
            try await update(account, current: current, permissions: account.permissions, enabled: !account.enabled)
        }
        currentPassword = ""
        initialPassword = ""
        confirmation = ""
        await saved()
    }

    private func update(_ account: QuoteRosterAccount, current: String, permissions: [String], enabled: Bool) async throws {
        let _: AdminOK = try await session.request("/accounts/\(AdminPresentation.path(account.id))", method: "PATCH", body: [
            "currentPassword": current, "revision": account.revision, "permissions": permissions, "enabled": enabled,
            "permissionSchema": 2
        ])
    }
}

private extension View {
    @ViewBuilder func settingsIdentifierField() -> some View {
        #if os(iOS)
        self.autocorrectionDisabled().textInputAutocapitalization(.never)
        #else
        self.autocorrectionDisabled()
        #endif
    }

    @ViewBuilder func settingsPasswordField(isNew: Bool = false) -> some View {
        #if os(iOS)
        self.textContentType(isNew ? .newPassword : .password)
        #else
        self
        #endif
    }
}
