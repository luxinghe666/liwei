import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

private enum ApplicationStatus: String, CaseIterable, Identifiable {
    case unapplied, pending, approved, rejected, revoked

    var id: String { rawValue }

    var title: String {
        switch self {
        case .unapplied: "未申请"
        case .pending: "待审核"
        case .approved: "已通过"
        case .rejected: "已拒绝"
        case .revoked: "已撤销"
        }
    }

    var color: Color {
        switch self {
        case .unapplied: .secondary
        case .pending: .orange
        case .approved: .green
        case .rejected, .revoked: .red
        }
    }

    var decisions: [UserDecision] {
        switch self {
        case .unapplied: []
        case .pending: [.approve, .reject]
        case .approved: [.revoke]
        case .rejected, .revoked: [.restore]
        }
    }
}

private enum UserDecision: String, Identifiable {
    case approve, reject, revoke, restore

    var id: String { rawValue }
    var needsReason: Bool { self == .reject || self == .revoke }

    var title: String {
        switch self {
        case .approve: "通过申请"
        case .reject: "拒绝申请"
        case .revoke: "撤销权限"
        case .restore: "恢复权限"
        }
    }
}

private struct ReviewUser: Decodable, Identifiable {
    let id: String
    let nickname: String
    let avatarDataUrl: String?
    let phoneMasked: String
    let phone: String?
    let status: String
    let reason: String
    let version: Int
    let updatedAt: String?

    var name: String { nickname.isEmpty ? "微信用户" : nickname }
}

private struct ReviewPage: Decodable {
    let users: [ReviewUser]
    let count: Int
}

private struct ReviewDetails: Decodable {
    struct Event: Decodable {
        let action: String
        let createdAt: String
        let reason: String
    }

    let user: ReviewUser
    let history: [Event]
}

private struct DecisionResponse: Decodable {
    let user: ReviewUser
}

struct QuoteUsersView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var filter = ApplicationStatus.pending.rawValue
    @State private var offset = 0
    @State private var page: ReviewPage?
    @State private var error: String?
    @State private var activeRequest = UUID()

    var body: some View {
        List {
            Section {
                Picker("审核状态", selection: $filter) {
                    Text("全部用户").tag("")
                    ForEach(ApplicationStatus.allCases) { status in
                        Text(status.title).tag(status.rawValue)
                    }
                }
            }

            if let error {
                OperationsError(message: error) { await load() }
            } else if let page {
                if page.users.isEmpty {
                    ContentUnavailableView("暂无用户", systemImage: "person.crop.circle.badge.questionmark")
                } else {
                    Section("用户") {
                        ForEach(page.users) { user in
                            NavigationLink {
                                QuoteUserDetail(reference: user) { await load() }
                            } label: {
                                HStack(alignment: .top, spacing: 11) {
                                    OperationsAvatar(name: user.name, dataURL: user.avatarDataUrl)
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack {
                                            Text(user.name).font(.headline)
                                            OperationsStatus(status: user.status)
                                        }
                                        Text(user.phoneMasked.isEmpty ? "手机号未核验" : user.phoneMasked)
                                            .font(.subheadline).foregroundStyle(.secondary)
                                        Text(user.id).font(.caption.monospaced()).foregroundStyle(.secondary)
                                        if let time = user.updatedAt, !time.isEmpty {
                                            Text(AdminPresentation.stamp(time)).font(.caption).foregroundStyle(.secondary)
                                        }
                                        if !user.reason.isEmpty {
                                            Text(user.reason).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                                        }
                                    }
                                }
                                .privacySensitive()
                            }
                        }
                    }

                    OperationsPaging(offset: $offset, count: page.count, pageSize: 30)
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("用户审核")
        .onChange(of: filter) {
            page = nil
            error = nil
            offset = 0
        }
        .onChange(of: offset) {
            page = nil
            error = nil
        }
        .task(id: ReviewQuery(status: filter, offset: offset)) { await load() }
        .refreshable { await load() }
    }

    private struct ReviewQuery: Equatable {
        let status: String
        let offset: Int
    }

    @MainActor private func load() async {
        let request = UUID()
        activeRequest = request
        let selection = ReviewQuery(status: filter, offset: offset)
        let statusQuery = selection.status.isEmpty ? "" : "&status=" + selection.status
        do {
            let result: ReviewPage = try await session.request("/users?offset=\(selection.offset)\(statusQuery)")
            guard !Task.isCancelled, activeRequest == request, filter == selection.status, offset == selection.offset else { return }
            if selection.offset > 0 && result.count <= selection.offset {
                offset = max(0, (result.count - 1) / 30 * 30)
                return
            }
            page = result
            error = nil
        } catch {
            guard !Task.isCancelled, activeRequest == request, filter == selection.status, offset == selection.offset else { return }
            page = nil
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct QuoteUserDetail: View {
    let reference: ReviewUser
    let didChange: () async -> Void

    @EnvironmentObject private var session: AdminSession
    @State private var details: ReviewDetails?
    @State private var error: String?
    @State private var decision: UserDecision?

    var body: some View {
        List {
            if let error {
                OperationsError(message: error) { await load() }
            } else if let details {
                let user = details.user

                Section {
                    HStack(spacing: 12) {
                        OperationsAvatar(name: user.name, dataURL: user.avatarDataUrl)
                        Text(user.name).font(.title3.bold())
                    }
                    LabeledContent("用户编号", value: user.id).textSelection(.enabled)
                    LabeledContent("手机号", value: phoneLabel(user))
                    LabeledContent("审核状态") { OperationsStatus(status: user.status) }
                    if let time = user.updatedAt, !time.isEmpty {
                        LabeledContent("最近变更", value: AdminPresentation.stamp(time))
                    }
                    if !user.reason.isEmpty {
                        LabeledContent("处理原因", value: user.reason)
                    }
                }
                .privacySensitive()

                if let status = ApplicationStatus(rawValue: user.status), !status.decisions.isEmpty {
                    Section("审核操作") {
                        ForEach(status.decisions) { choice in
                            Button(choice.title, role: choice.needsReason ? .destructive : nil) {
                                decision = choice
                            }
                        }
                    }
                }

                if !details.history.isEmpty {
                    Section("审核记录") {
                        ForEach(Array(details.history.enumerated()), id: \.offset) { _, event in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(decisionTitle(event.action)).font(.headline)
                                Text(AdminPresentation.stamp(event.createdAt)).font(.caption).foregroundStyle(.secondary)
                                if !event.reason.isEmpty { Text(event.reason) }
                            }
                        }
                    }
                    .privacySensitive()
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("用户详情")
        .task { await load() }
        .refreshable { await load() }
        .sheet(item: $decision) { choice in
            if let user = details?.user {
                DecisionEditor(user: user, decision: choice) {
                    await load()
                    await didChange()
                }
            }
        }
    }

    private func phoneLabel(_ user: ReviewUser) -> String {
        if let phone = user.phone, !phone.isEmpty { return phone }
        return user.phoneMasked.isEmpty ? "未核验" : user.phoneMasked
    }

    private func decisionTitle(_ action: String) -> String {
        action == "apply" ? "提交申请" : UserDecision(rawValue: action)?.title ?? action
    }

    @MainActor private func load() async {
        do {
            let result: ReviewDetails = try await session.request("/users/" + AdminPresentation.path(reference.id))
            guard !Task.isCancelled else { return }
            details = result
            error = nil
        } catch {
            guard !Task.isCancelled else { return }
            details = nil
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct DecisionEditor: View {
    let user: ReviewUser
    let decision: UserDecision
    let onSaved: () async -> Void

    @EnvironmentObject private var session: AdminSession
    @Environment(\.dismiss) private var dismiss
    @State private var reason = ""
    @State private var saving = false
    @State private var error: String?

    private var reasonText: String { reason.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSave: Bool { !saving && reasonText.utf16.count <= 200 && (!decision.needsReason || !reasonText.isEmpty) }

    var body: some View {
        NavigationStack {
            Form {
                LabeledContent("用户", value: user.name).privacySensitive()
                Section(decision.needsReason ? "处理原因" : "处理原因（可选）") {
                    TextField("填写原因", text: $reason)
                }

                if reasonText.utf16.count > 200 {
                    Text("原因最多 200 个字符。").font(.footnote).foregroundStyle(.red)
                }
                if let error {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
                if saving {
                    ProgressView()
                }
            }
            .navigationTitle(decision.title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确认") { Task { await submit() } }
                        .disabled(!canSave)
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    @MainActor private func submit() async {
        guard canSave else { return }
        saving = true
        error = nil
        defer { saving = false }
        do {
            let _: DecisionResponse = try await session.request(
                "/users/" + AdminPresentation.path(user.id),
                method: "PATCH",
                body: ["action": decision.rawValue, "reason": reasonText, "version": user.version]
            )
            dismiss()
            await onSaved()
        } catch {
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct ActiveUser: Decodable, Identifiable {
    let id: String
    let nickname: String
    let avatarDataUrl: String?
    let status: String
    let tab: String
    let brand: String
    let model: String
    let lastSeenAt: String

    var name: String { nickname.isEmpty ? "微信用户" : nickname }

    var lastPage: String {
        let tabTitle = ["home": "首页", "quote": "行情报价", "profile": "我的", "approval": "申请状态"][tab] ?? ""
        return [tabTitle, AdminPresentation.brand(brand), model].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

private struct PresencePage: Decodable {
    let count: Int
    let users: [ActiveUser]
}

struct QuotePresenceView: View {
    @EnvironmentObject private var session: AdminSession
    @Environment(\.scenePhase) private var scenePhase
    @State private var offset = 0
    @State private var page: PresencePage?
    @State private var error: String?
    @State private var activeRequest = UUID()

    var body: some View {
        List {
            if let error {
                OperationsError(message: error) { await load() }
            } else if let page {
                Section("活跃名单") {
                    LabeledContent("近期活跃", value: "\(page.count) 人")

                    if page.users.isEmpty {
                        ContentUnavailableView("暂无近期活跃用户", systemImage: "person.2")
                    }

                    ForEach(page.users) { user in
                        HStack(alignment: .top, spacing: 11) {
                            OperationsAvatar(name: user.name, dataURL: user.avatarDataUrl)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(user.name).font(.headline)
                                    OperationsStatus(status: user.status)
                                }
                                if !user.lastPage.isEmpty {
                                    Text(user.lastPage).font(.subheadline)
                                }
                                Text(user.id).font(.caption.monospaced()).foregroundStyle(.secondary)
                                Text(AdminPresentation.stamp(user.lastSeenAt))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .privacySensitive()
                    }
                }

                OperationsPaging(offset: $offset, count: page.count, pageSize: 30)
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("近期活跃")
        .onChange(of: offset) {
            page = nil
            error = nil
        }
        .task(id: PresenceRequest(offset: offset, phase: scenePhase)) {
            guard scenePhase == .active else { return }
            await load()
            while offset == 0 && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(15)) }
                catch { return }
                guard offset == 0 else { return }
                await load()
            }
        }
        .refreshable { await load() }
    }

    private struct PresenceRequest: Equatable {
        let offset: Int
        let phase: ScenePhase
    }

    @MainActor private func load() async {
        let request = UUID()
        activeRequest = request
        let position = offset
        do {
            let result: PresencePage = try await session.request("/presence?offset=\(position)")
            guard !Task.isCancelled, activeRequest == request, offset == position else { return }
            if position > 0 && result.count <= position {
                offset = max(0, (result.count - 1) / 30 * 30)
                return
            }
            page = result
            error = nil
        } catch {
            guard !Task.isCancelled, activeRequest == request, offset == position else { return }
            page = nil
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct QuoteContact: Decodable, Identifiable {
    let id: String
    let name: String
    let brands: [String]
    let wechat: String

    var brandLabel: String {
        brands.isEmpty ? "全部品牌" : brands.map(AdminPresentation.brand).joined(separator: " · ")
    }

    var payload: [String: Any] {
        ["id": id, "name": name, "brands": brands, "wechat": wechat]
    }
}

private struct ContactsPage: Decodable {
    let contacts: [QuoteContact]
    let version: Int

    func payload(with contacts: [QuoteContact]) -> [String: Any] {
        ["contacts": contacts.map(\.payload), "version": version]
    }
}

private struct ContactSelection: Identifiable {
    let id = UUID()
    let existing: QuoteContact?
    let base: ContactsPage
}

struct QuoteContactsView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var page: ContactsPage?
    @State private var error: String?
    @State private var selection: ContactSelection?
    @State private var removal: ContactSelection?
    @State private var removalError: String?
    @State private var removing = false
    @State private var activeRequest = UUID()

    var body: some View {
        List {
            if let error {
                OperationsError(message: error) { await load() }
            } else if let page {
                if page.contacts.isEmpty {
                    ContentUnavailableView("暂无采销联系方式", systemImage: "person.crop.rectangle")
                }
                ForEach(page.contacts) { contact in
                    Button {
                        selection = ContactSelection(existing: contact, base: page)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(contact.name).font(.headline)
                                Text(contact.brandLabel).font(.subheadline).foregroundStyle(.secondary)
                                Text("微信 \(contact.wechat)")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .foregroundStyle(.primary)
                    }
                    .accessibilityHint("编辑采销")
                    .accessibilityAction(named: Text("移除采销")) {
                        removal = ContactSelection(existing: contact, base: page)
                    }
                    .swipeActions(allowsFullSwipe: false) {
                        Button("移除", systemImage: "trash", role: .destructive) {
                            removal = ContactSelection(existing: contact, base: page)
                        }
                    }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("采销信息")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("新增采销", systemImage: "plus") {
                    if let page {
                        selection = ContactSelection(existing: nil, base: page)
                    }
                }
                .disabled(page == nil || removing)
            }
        }
        .disabled(removing)
        .task { await load() }
        .refreshable { await load() }
        .sheet(item: $selection) { selected in
            ContactEditor(selection: selected) { result in
                activeRequest = UUID()
                page = result
                error = nil
            }
        }
        .confirmationDialog(
            "移除采销",
            isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
            titleVisibility: .visible,
            presenting: removal
        ) { pending in
            Button("确认移除", role: .destructive) { Task { await remove(pending) } }
        } message: { pending in
            Text("从小程序首页移除\(pending.existing?.name ?? "")的采销联系方式？")
        }
        .alert("移除失败", isPresented: Binding(get: { removalError != nil }, set: { if !$0 { removalError = nil } })) {
            Button("好", role: .cancel) { removalError = nil }
        } message: {
            Text(removalError ?? "")
        }
    }

    @MainActor private func load() async {
        let request = UUID()
        activeRequest = request
        do {
            let result: ContactsPage = try await session.request("/contacts")
            guard !Task.isCancelled, activeRequest == request else { return }
            page = result
            error = nil
        } catch {
            guard !Task.isCancelled, activeRequest == request else { return }
            page = nil
            self.error = AdminPresentation.message(error)
        }
    }

    @MainActor private func remove(_ selection: ContactSelection) async {
        guard !removing, let contact = selection.existing else { return }
        removing = true
        defer { removing = false }
        do {
            let contacts = selection.base.contacts.filter { $0.id != contact.id }
            let result: ContactsPage = try await session.request("/contacts", method: "PUT", body: selection.base.payload(with: contacts))
            activeRequest = UUID()
            page = result
            error = nil
        } catch {
            removalError = AdminPresentation.message(error)
        }
    }
}

private struct ContactEditor: View {
    let selection: ContactSelection
    let onSaved: (ContactsPage) -> Void

    @EnvironmentObject private var session: AdminSession
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var brandText: String
    @State private var selectedBrands: Set<String>
    @State private var wechat: String
    @State private var saving = false
    @State private var error: String?
    private let contactID: String

    init(selection: ContactSelection, onSaved: @escaping (ContactsPage) -> Void) {
        self.selection = selection
        self.onSaved = onSaved
        self.contactID = selection.existing?.id ?? "c_" + UUID().uuidString.lowercased()
        _name = State(initialValue: selection.existing?.name ?? "")
        let brands = selection.existing?.brands ?? []
        _selectedBrands = State(initialValue: Set(brands.compactMap { QuoteBrandPreset.find($0)?.id }))
        _brandText = State(initialValue: brands.filter { QuoteBrandPreset.find($0) == nil }.joined(separator: "、"))
        _wechat = State(initialValue: selection.existing?.wechat ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                TextField("姓名", text: $name)
                NavigationLink {
                    List(QuoteBrandPreset.all) { brand in
                        Toggle(brand.name, isOn: Binding(
                            get: { selectedBrands.contains(brand.id) },
                            set: { selected in
                                if selected { selectedBrands.insert(brand.id) }
                                else { selectedBrands.remove(brand.id) }
                            }
                        ))
                    }
                    .navigationTitle("负责品牌")
                } label: {
                    LabeledContent("负责品牌", value: selectedBrands.isEmpty ? "选择品牌" : "已选 \(selectedBrands.count) 个")
                }
                TextField("其他品牌（用顿号分隔）", text: $brandText)
                TextField("微信号", text: $wechat)
                    .autocorrectionDisabled()
                if let error {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
                if saving {
                    ProgressView()
                }
            }
            .navigationTitle(selection.existing == nil ? "新增采销" : "编辑采销")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }
                        .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || wechat.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    @MainActor private func save() async {
        guard !saving else { return }
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let wechat = wechat.trimmingCharacters(in: .whitespacesAndNewlines)
        let brands = QuoteBrandPreset.contactBrands(original: selection.existing?.brands ?? [], selected: selectedBrands, other: brandText)

        guard !name.isEmpty, !wechat.isEmpty, name.utf16.count <= 100, wechat.utf16.count <= 100,
              brands.count <= 60, brands.allSatisfy({ $0.utf16.count <= 80 }) else {
            error = "请核对姓名、微信号和负责品牌的长度。"
            return
        }

        var contacts = selection.base.contacts
        let contact = QuoteContact(id: contactID, name: name, brands: brands, wechat: wechat)
        if let index = contacts.firstIndex(where: { $0.id == contactID }) {
            contacts[index] = contact
        } else {
            guard contacts.count < 100 else { error = "最多可添加 100 条采销联系方式。"; return }
            contacts.append(contact)
        }

        saving = true
        error = nil
        defer { saving = false }
        do {
            let result: ContactsPage = try await session.request("/contacts", method: "PUT", body: selection.base.payload(with: contacts))
            onSaved(result)
            dismiss()
        } catch {
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct QuoteAuditEvent: Decodable, Identifiable {
    struct Snapshot: Decodable {
        let model: String?
        let status: String?
        let priceCents: Int?
        let fields: [String]?
    }

    let id: String
    let createdAt: String
    let actorId: String
    let actorName: String?
    let action: String
    let targetId: String
    let reason: String
    let changedFields: [String]?
    let before: Snapshot?
    let after: Snapshot?

    private static let fieldTitles = [
        "brand": "品牌", "model": "型号", "specification": "规格", "conditions": "收货条件",
        "priceCents": "价格", "status": "状态", "created": "新增报价", "archived": "移入草稿箱", "published": "发布草稿型号",
        "shippingAddress": "收货地址", "customerService": "企业微信客服", "banners": "首页轮播"
    ]

    private static let actionTitles = [
        "apply": "提交申请", "approve": "通过申请", "reject": "拒绝申请", "revoke": "撤销权限", "restore": "恢复权限",
        "quote": "修改报价", "contacts": "更新采销信息", "settings": "修改后台设置", "quote.patch": "修改报价",
        "quote.create": "新增报价", "quote.archive": "归档型号", "contacts.update": "更新采销信息", "settings.update": "修改后台设置",
        "admin.account.update": "修改登录凭据", "admin.account.create": "新增管理员", "admin.account.manage": "调整管理员",
        "admin.account.name": "修改管理员姓名", "home-content.update": "更新小程序内容"
    ]

    var changes: [String] {
        if action == "home-content.update" { return after?.fields ?? [] }
        if let changedFields { return changedFields }
        return action == "quote" ? reason.components(separatedBy: ", ").filter { !$0.isEmpty } : []
    }

    var title: String {
        if let publication = ["created", "archived", "published"].first(where: { changes.contains($0) }),
           let title = Self.fieldTitles[publication] { return title }
        return Self.actionTitles[action] ?? (action.isEmpty ? "管理员操作" : action)
    }

    var subject: String { action == "home-content.update" ? "小程序内容" : after?.model ?? before?.model ?? targetId }
    var changedFieldLabels: String { changes.map { Self.fieldTitles[$0] ?? $0 }.joined(separator: " · ") }

    var operatorLabel: String {
        if action == "apply" { return "申请人 " + actorId }
        let name = actorName ?? ""
        return "操作人 " + (name.isEmpty ? "姓名待设置" : name)
    }

    var priceChange: String? {
        guard let newPrice = after?.priceCents, before?.priceCents != newPrice else { return nil }
        return "价格 \(before?.priceCents.map(AdminPresentation.money) ?? "—") → \(AdminPresentation.money(newPrice))"
    }

    var statusChange: String? {
        guard before?.status != after?.status else { return nil }
        let labels = [before?.status, after?.status].compactMap { $0.map(Self.statusLabel) }
        return labels.isEmpty ? nil : labels.joined(separator: " → ")
    }

    private static func statusLabel(_ value: String) -> String {
        switch value {
        case "full": "已收满"
        case "receiving": "收货中"
        default: ApplicationStatus(rawValue: value)?.title ?? value
        }
    }
}

private struct AuditPage: Decodable {
    let count: Int
    let events: [QuoteAuditEvent]
}

struct QuoteAuditView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var offset = 0
    @State private var page: AuditPage?
    @State private var error: String?
    @State private var activeRequest = UUID()

    var body: some View {
        List {
            if let error {
                OperationsError(message: error) { await load() }
            } else if let page {
                if page.events.isEmpty {
                    ContentUnavailableView("暂无操作日志", systemImage: "list.bullet.rectangle")
                }
                ForEach(page.events) { event in
                    VStack(alignment: .leading, spacing: 5) {
                        Text(event.title).font(.headline)
                        if !event.subject.isEmpty { Text(event.subject).font(.subheadline) }
                        if !event.changedFieldLabels.isEmpty { Text(event.changedFieldLabels).font(.subheadline) }
                        if let price = event.priceChange { Text(price).font(.subheadline) }
                        if let status = event.statusChange { Text(status).font(.subheadline) }
                        if event.action != "quote" && !event.reason.isEmpty { Text(event.reason).font(.subheadline) }
                        Text(AdminPresentation.stamp(event.createdAt))
                            .font(.caption).foregroundStyle(.secondary)
                        Text(event.operatorLabel)
                            .font(.caption).foregroundStyle(.secondary)
                        if event.action == "quote" && !event.targetId.isEmpty && session.identity?.has("quotes") == true {
                            NavigationLink("查看价格历史") { QuoteHistoryView(quoteID: event.targetId) }
                                .font(.subheadline)
                        }
                    }
                    .privacySensitive()
                }

                OperationsPaging(offset: $offset, count: page.count, pageSize: 100)
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("操作日志")
        .onChange(of: offset) {
            page = nil
            error = nil
        }
        .task(id: offset) { await load() }
        .refreshable { await load() }
    }

    @MainActor private func load() async {
        let request = UUID()
        activeRequest = request
        let position = offset
        do {
            let result: AuditPage = try await session.request("/audit?offset=\(position)")
            guard !Task.isCancelled, activeRequest == request, offset == position else { return }
            if position > 0 && result.count <= position {
                offset = max(0, (result.count - 1) / 100 * 100)
                return
            }
            page = result
            error = nil
        } catch {
            guard !Task.isCancelled, activeRequest == request, offset == position else { return }
            page = nil
            self.error = AdminPresentation.message(error)
        }
    }
}

private struct OperationsPaging: View {
    @Binding var offset: Int
    let count: Int
    let pageSize: Int

    var body: some View {
        if count > pageSize || offset > 0 {
            Section {
                HStack {
                    Button("上一页") { offset = max(0, offset - pageSize) }.disabled(offset == 0)
                    Spacer()
                    Button("下一页") { offset += pageSize }.disabled(offset + pageSize >= count)
                }
                .buttonStyle(.borderless)
            } footer: {
                Text("第 \(offset + 1)–\(min(offset + pageSize, count)) 条，共 \(count) 条")
                    .monospacedDigit()
            }
        }
    }
}

private struct OperationsError: View {
    let message: String
    let retry: () async -> Void

    var body: some View {
        ContentUnavailableView {
            Label("读取失败", systemImage: "exclamationmark.circle")
        } description: {
            Text(message)
        } actions: {
            Button("重试") { Task { await retry() } }.buttonStyle(.bordered)
        }
    }
}

private struct OperationsStatus: View {
    let status: String

    var body: some View {
        if let application = ApplicationStatus(rawValue: status) {
            Text(application.title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(application.color)
        }
    }
}

private struct OperationsAvatar: View {
    let name: String
    let dataURL: String?

    var body: some View {
        Group {
            if let image = decodedImage {
                image.resizable().scaledToFill()
            } else {
                Circle().fill(.quaternary)
                    .overlay {
                        Text(name.prefix(1)).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    }
            }
        }
        .frame(width: 38, height: 38)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }

    private var decodedImage: Image? {
        guard let dataURL, let comma = dataURL.firstIndex(of: ","), dataURL.utf8.count <= 350_000 else { return nil }
        let prefix = dataURL[..<comma]
        guard prefix == "data:image/png;base64" || prefix == "data:image/jpeg;base64",
              let data = Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])) else { return nil }
        #if canImport(UIKit)
        return UIImage(data: data).map(Image.init(uiImage:))
        #elseif canImport(AppKit)
        return NSImage(data: data).map(Image.init(nsImage:))
        #else
        return nil
        #endif
    }
}
