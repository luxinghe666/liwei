import SwiftUI

private struct MiniHomeContent: Codable, Equatable {
    struct Address: Codable, Equatable {
        var address: String
        var name: String
        var phone: String
    }

    struct Service: Codable, Equatable {
        var corpId: String
        var url: String
    }

    struct Banner: Codable, Equatable, Identifiable {
        var id: String
        var image: String
        var title: String
        var lines: [String]
        var subtitle: String
        var cta: String
        var action: String
        var enabled: Bool

        static func new() -> Self {
            Self(id: UUID().uuidString, image: "/assets/hero-camera.jpg", title: "", lines: [],
                 subtitle: "", cta: "", action: "quotes", enabled: true)
        }
    }

    var version: Int
    var shippingAddress: Address
    var customerService: Service
    var banners: [Banner]

    @MainActor func save(using session: AdminSession) async throws -> Self {
        guard session.identity?.has("content") == true else { throw HomeInputError("当前账号没有小程序内容管理权限。") }
        guard (1...12).contains(banners.count) else { throw HomeInputError("首页轮播数量应为 1 至 12 张。") }
        guard banners.contains(where: \.enabled) else { throw HomeInputError("首页至少要展示一张轮播。") }
        let data = try JSONEncoder().encode(self)
        guard let body = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HomeInputError("无法读取本次修改，请重新进入编辑。")
        }
        return try await session.request("/home-content", method: "PUT", body: body)
    }
}

private struct HomeInputError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private enum HomeEditorTarget: Identifiable {
    case address, service, banner(MiniHomeContent.Banner, isNew: Bool)

    var id: String {
        switch self {
        case .address: "address"
        case .service: "service"
        case .banner(let banner, _): "banner-" + banner.id
        }
    }

    var title: String {
        switch self {
        case .address: "编辑收货地址"
        case .service: "编辑企业微信客服"
        case .banner(_, let isNew): isNew ? "新增轮播" : "编辑轮播"
        }
    }
}

struct QuoteHomeContentView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var content: MiniHomeContent?
    @State private var editor: HomeEditorTarget?
    @State private var pendingDeletion: MiniHomeContent.Banner?
    @State private var failure: String?
    @State private var busy = false
    @State private var query = UUID()

    private var allowed: Bool { session.identity?.has("content") == true }

    var body: some View {
        List {
            if !allowed {
                Text("当前账号没有小程序内容管理权限。").foregroundStyle(.secondary)
            } else {
                if let failure {
                    Section {
                        Text(failure).foregroundStyle(.red)
                        Button("重新载入") { Task { await load() } }
                    }
                }
                if let content {
                    Section("首页轮播") {
                        ForEach(content.banners) { banner in
                            Button {
                                editor = .banner(banner, isNew: false)
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(banner.title).foregroundStyle(.primary)
                                        Text(banner.subtitle).font(.subheadline).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text(banner.enabled ? "展示中" : "已停用").font(.caption).foregroundStyle(.secondary)
                                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                                }
                            }
                            .contextMenu {
                                Button("上移", systemImage: "arrow.up") { move(banner, by: -1) }
                                    .disabled(banner.id == content.banners.first?.id)
                                Button("下移", systemImage: "arrow.down") { move(banner, by: 1) }
                                    .disabled(banner.id == content.banners.last?.id)
                                Button("删除", systemImage: "trash", role: .destructive) { pendingDeletion = banner }
                            }
                            .swipeActions {
                                Button("删除", role: .destructive) { pendingDeletion = banner }
                            }
                        }
                        .onMove { offsets, index in
                            var next = content
                            next.banners.move(fromOffsets: offsets, toOffset: index)
                            Task { await saveOrderOrDeletion(next) }
                        }
                        Button("新增轮播", systemImage: "plus") { editor = .banner(.new(), isNew: true) }
                            .disabled(content.banners.count >= 12)
                    }
                    Section("收货地址") {
                        Text(content.shippingAddress.address)
                        LabeledContent("收件人", value: content.shippingAddress.name)
                        LabeledContent("联系电话", value: content.shippingAddress.phone)
                        Button("编辑收货地址") { editor = .address }
                    }
                    Section("企业微信客服") {
                        LabeledContent("企业 ID", value: content.customerService.corpId)
                        Text(verbatim: content.customerService.url).font(.subheadline)
                        Button("编辑企业微信客服") { editor = .service }
                    }
                } else if failure == nil {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
        }
        .navigationTitle("小程序内容")
        .disabled(busy)
        .toolbar {
            #if os(iOS)
            if allowed, (content?.banners.count ?? 0) > 1 {
                EditButton().disabled(busy)
            }
            #endif
        }
        .task(id: allowed) { await load() }
        .refreshable { await load() }
        .sheet(item: $editor) { target in
            if let content, allowed {
                HomeContentEditor(target: target, snapshot: content) { saved in
                    query = UUID()
                    self.content = saved
                    failure = nil
                }
            }
        }
        .confirmationDialog("删除这张轮播？", isPresented: Binding(
            get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } }
        ), presenting: pendingDeletion) { banner in
            Button("删除轮播", role: .destructive) {
                guard var next = content else { return }
                next.banners.removeAll { $0.id == banner.id }
                Task { await saveOrderOrDeletion(next) }
            }
            Button("取消", role: .cancel) {}
        } message: { banner in Text(banner.title) }
    }

    private func move(_ banner: MiniHomeContent.Banner, by step: Int) {
        guard var next = content, let from = next.banners.firstIndex(where: { $0.id == banner.id }),
              next.banners.indices.contains(from + step) else { return }
        next.banners.swapAt(from, from + step)
        Task { await saveOrderOrDeletion(next) }
    }

    @MainActor private func load() async {
        guard allowed, !busy, editor == nil else { return }
        let token = UUID()
        query = token
        do {
            let value: MiniHomeContent = try await session.request("/home-content")
            guard !Task.isCancelled, token == query, allowed, editor == nil else { return }
            content = value
            failure = nil
        } catch {
            if !Task.isCancelled && token == query { failure = AdminPresentation.message(error) }
        }
    }

    @MainActor private func saveOrderOrDeletion(_ next: MiniHomeContent) async {
        guard allowed, !busy else { return }
        busy = true
        query = UUID()
        defer { busy = false }
        do {
            content = try await next.save(using: session)
            failure = nil
        } catch {
            let message = AdminPresentation.message(error)
            if (error as? AdminAPIError)?.status == 409, allowed {
                // Another administrator may have reordered or deleted other rows.
                do { content = try await session.request("/home-content") }
                catch { failure = message + " " + AdminPresentation.message(error); return }
            }
            failure = message
        }
    }
}

private let homeArt = [
    ("/assets/hero-walnut-dragon.jpg", "金龙木雕"), ("/assets/hero-camera.jpg", "相机"),
    ("/assets/hero-motion.jpg", "运动相机"), ("/assets/hero-bulk-trade.jpg", "贸易仓储")
]
private let homeDestinations = [("quotes", "行情报价"), ("contacts", "采销信息"), ("rules", "合作规则")]

private struct HomeContentEditor: View {
    @EnvironmentObject private var session: AdminSession
    @Environment(\.dismiss) private var dismiss
    let target: HomeEditorTarget
    let didSave: (MiniHomeContent) -> Void
    @State private var base: MiniHomeContent
    @State private var address: MiniHomeContent.Address
    @State private var service: MiniHomeContent.Service
    @State private var banner: MiniHomeContent.Banner
    @State private var line1: String
    @State private var line2: String
    @State private var saving = false
    @State private var failure: String?
    @State private var conflict: MiniHomeContent?

    init(target: HomeEditorTarget, snapshot: MiniHomeContent, didSave: @escaping (MiniHomeContent) -> Void) {
        self.target = target
        self.didSave = didSave
        _base = State(initialValue: snapshot)
        _address = State(initialValue: snapshot.shippingAddress)
        _service = State(initialValue: snapshot.customerService)
        let initial: MiniHomeContent.Banner
        if case .banner(let row, _) = target { initial = row } else { initial = .new() }
        _banner = State(initialValue: initial)
        _line1 = State(initialValue: initial.lines.first ?? "")
        _line2 = State(initialValue: initial.lines.dropFirst().first ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                switch target {
                case .address:
                    Section("收货地址") {
                        TextField("详细地址", text: $address.address, axis: .vertical)
                        TextField("收件人", text: $address.name)
                        TextField("联系电话", text: $address.phone)
                            #if os(iOS)
                            .keyboardType(.phonePad)
                            #endif
                    }
                case .service:
                    Section("企业微信客服") {
                        TextField("企业 ID", text: $service.corpId)
                        TextField("微信客服链接", text: $service.url, axis: .vertical)
                            #if os(iOS)
                            .keyboardType(.URL)
                            #endif
                    }
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .autocorrectionDisabled()
                case .banner:
                    Section("轮播内容") {
                        Picker("配图", selection: $banner.image) {
                            ForEach(homeArt, id: \.0) { image in Text(image.1).tag(image.0) }
                        }
                        TextField("标题第一行", text: $line1)
                        TextField("标题第二行（选填）", text: $line2)
                        TextField("副标题", text: $banner.subtitle, axis: .vertical)
                    }
                    Section("按钮") {
                        TextField("按钮文字", text: $banner.cta)
                        Picker("点击后前往", selection: $banner.action) {
                            ForEach(homeDestinations, id: \.0) { destination in Text(destination.1).tag(destination.0) }
                        }
                    }
                    Toggle("在首页展示", isOn: $banner.enabled)
                }
                if let failure { Section { Text(failure).foregroundStyle(.red) } }
                if let latest = conflict {
                    Section("服务器当前内容") {
                        Text(latestDescription(latest))
                        Button("用我的修改保存到最新版") { Task { await save(over: latest) } }
                    }
                }
            }
            .disabled(saving)
            .navigationTitle(target.title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save(over: base) } }.disabled(saving || conflict != nil)
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    private func latestDescription(_ content: MiniHomeContent) -> String {
        switch target {
        case .address:
            let value = content.shippingAddress
            return [value.address, value.name, value.phone].joined(separator: "\n")
        case .service:
            return [content.customerService.corpId, content.customerService.url].joined(separator: "\n")
        case .banner(let original, _):
            guard let current = content.banners.first(where: { $0.id == original.id }) else {
                return "这张轮播当前不在列表中，再次保存会将它添加到末尾。"
            }
            let art = homeArt.first(where: { $0.0 == current.image })?.1 ?? current.image
            let action = homeDestinations.first(where: { $0.0 == current.action })?.1 ?? current.action
            return [current.lines.joined(separator: "\n"), current.subtitle, art,
                    current.cta + " → " + action, current.enabled ? "展示中" : "已停用"].joined(separator: "\n")
        }
    }

    @MainActor private func save(over snapshot: MiniHomeContent) async {
        guard !saving, session.identity?.has("content") == true else { return }
        saving = true
        defer { saving = false }
        do {
            var next = snapshot
            switch target {
            case .address:
                next.shippingAddress = address
            case .service:
                next.customerService = service
            case .banner:
                var row = banner
                let first = line1.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !first.isEmpty else { throw HomeInputError("请填写标题第一行。") }
                let second = line2.trimmingCharacters(in: .whitespacesAndNewlines)
                row.lines = second.isEmpty ? [first] : [first, second]
                row.title = row.lines.joined()
                if let index = next.banners.firstIndex(where: { $0.id == row.id }) {
                    next.banners[index] = row
                } else {
                    next.banners.append(row)
                }
            }
            let saved = try await next.save(using: session)
            didSave(saved)
            dismiss()
        } catch {
            failure = AdminPresentation.message(error)
            if (error as? AdminAPIError)?.status == 409, session.identity?.has("content") == true {
                do {
                    conflict = try await session.request("/home-content")
                    failure = "其他管理员刚更新了内容。你的输入已保留，请核对服务器当前内容后再保存。"
                } catch {
                    conflict = nil
                    failure = "暂时无法读取最新内容。你的输入已保留，可重试保存。"
                }
            }
        }
    }
}
