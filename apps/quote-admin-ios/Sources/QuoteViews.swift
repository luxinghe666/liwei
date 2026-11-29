import SwiftUI

private let mainReceivingCondition = "主收型号"

private enum ReceivingStatus: String, Codable, CaseIterable, Identifiable {
    case receiving
    case full

    var id: Self { self }
    var title: String { self == .receiving ? "收货中" : "已收满" }
}

private struct AdminQuote: Decodable, Identifiable {
    let id: String
    let brand: String
    let model: String
    let specification: String
    let conditions: [String]
    let priceCents: Int
    let status: ReceivingStatus
    let version: Int
    let updatedAt: String?

    var specificationTitle: String { specification.isEmpty ? "默认规格" : specification }
}

private struct ModelKey: Hashable {
    let brand: String
    let model: String
}

private struct CatalogModel: Identifiable {
    let id: ModelKey
    let quotes: [AdminQuote]
}

private struct QuoteBoardReply: Decodable {
    let brands: [QuoteBrandRecord]
    let quotes: [AdminQuote]

    func catalog(usage: QuoteBrandUsage = QuoteBrandUsage()) -> QuoteBrandCatalog {
        QuoteBrandCatalog(records: brands, published: quotes.map { (brand: $0.brand, model: $0.model) }, usage: usage)
    }

    func groups(in catalog: QuoteBrandCatalog) -> [CatalogModel] {
        var keys: [ModelKey] = []
        var grouped: [ModelKey: [AdminQuote]] = [:]
        for quote in quotes {
            let key = ModelKey(brand: catalog.groupID(quote.brand), model: quote.model)
            if grouped[key] == nil { keys.append(key) }
            grouped[key, default: []].append(quote)
        }
        return keys.map { CatalogModel(id: $0, quotes: grouped[$0, default: []]) }
    }
}

private struct DraftModel: Decodable, Identifiable {
    let id: String
    let brand: String
    let model: String
    let archivedAt: String?
    let quotes: [AdminQuote]
}

private struct DraftPageReply: Decodable {
    let count: Int
    let drafts: [DraftModel]
}

private struct QuoteHistoryReply: Decodable {
    struct Event: Decodable, Identifiable {
        let id: Int
        let priceCents: Int
        let publishedAt: String
    }

    let quote: AdminQuote
    let archived: Bool
    let count: Int
    let events: [Event]
}

private struct QuoteSaveReply: Decodable {
    let quote: AdminQuote
}

private struct PublicationReply: Decodable {
    let archived: Bool?
    let published: Bool?
}

private struct QuoteEditorTarget: Identifiable {
    let id = UUID()
    let quote: AdminQuote?
    let brand: String
    let model: String

    init(quote: AdminQuote? = nil, brand: String = "", model: String = "") {
        self.quote = quote
        self.brand = quote?.brand ?? brand
        self.model = quote?.model ?? model
    }
}

private struct HistoryTarget: Identifiable {
    let id: String
}

struct QuoteBoardView: View {
    @EnvironmentObject private var session: AdminSession
    @AppStorage("longcheng.quote-admin.brand-usage.v1") private var brandUsageData = Data()
    @State private var snapshot: QuoteBoardReply?
    @State private var selectedBrand: String?
    @State private var isLoading = false
    @State private var refreshGeneration = 0
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var editor: QuoteEditorTarget?
    @State private var history: HistoryTarget?
    @State private var pendingArchive: CatalogModel?
    @State private var archiving: ModelKey?
    @State private var archiveKeys: [String: String] = [:]

    var body: some View {
        let catalog = snapshot?.catalog(usage: QuoteBrandUsage(stored: brandUsageData)) ?? QuoteBrandCatalog(records: [], published: [])
        let brands = catalog.options
        let filtered = visibleModels(snapshot?.groups(in: catalog) ?? [], brands: brands)

        VStack(spacing: 0) {
            if snapshot != nil {
                brandBar(brands)
                    .overlay(alignment: .bottom) { Divider() }
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let loadError {
                        CatalogLoadError(message: loadError) { await reload() }
                    }
                    if snapshot == nil && isLoading {
                        ProgressView("正在读取报价")
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 38)
                    } else if snapshot != nil && filtered.isEmpty {
                        ContentUnavailableView("暂无已发布报价", systemImage: "tray")
                    }

                    ForEach(filtered) { model in
                        publishedCard(model)
                    }
                }
                .padding(16)
            }
        }
        .background(catalogBackground)
        .navigationTitle("报价管理")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    Task { await reload() }
                } label: {
                    Label("刷新报价", systemImage: "arrow.clockwise")
                }
                .disabled(isLoading)

                Button {
                    editor = QuoteEditorTarget(brand: brands.first { $0.id == selectedBrand }?.writeID ?? "")
                } label: {
                    Label("新增型号或规格", systemImage: "plus")
                }
                .disabled(archiving != nil)
            }
        }
        .task { await reload() }
        .sheet(item: $editor) { target in
            NavigationStack {
                QuoteEditorView(target: target, catalog: catalog) { quote in
                    if selectedBrand != nil { selectedBrand = catalog.groupID(quote.brand) }
                    await reload()
                }
            }
        }
        .sheet(item: $history) { target in
            QuoteHistorySheet(target: target)
        }
        .alert("移入草稿箱", isPresented: archiveConfirmation, presenting: pendingArchive) { model in
            Button("取消", role: .cancel) {}
            Button("移入草稿箱", role: .destructive) {
                Task { await archive(model) }
            }
        } message: { model in
            Text("「\(model.id.brand) · \(model.id.model)」的全部规格会从行情报价下架，可在草稿箱重新发布。")
        }
        .alert("操作未完成", isPresented: Binding(
            get: { actionError != nil },
            set: { if !$0 { actionError = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: {
            Text(actionError ?? "")
        }
    }

    private var archiveConfirmation: Binding<Bool> {
        Binding(get: { pendingArchive != nil }, set: { if !$0 { pendingArchive = nil } })
    }

    private func visibleModels(_ models: [CatalogModel], brands: [QuoteBrandOption]) -> [CatalogModel] {
        if let selectedBrand { return models.filter { $0.id.brand == selectedBrand } }
        let byBrand = Dictionary(grouping: models) { $0.id.brand }
        return brands.flatMap { byBrand[$0.id] ?? [] }
    }

    private func brandBar(_ brands: [QuoteBrandOption]) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                brandButton(title: "全部品牌", id: nil)
                ForEach(brands.filter { $0.modelCount > 0 }) { brand in
                    brandButton(title: brand.title, id: brand.id)
                }
                let empty = brands.filter { $0.modelCount == 0 }
                if !empty.isEmpty {
                    Menu {
                        ForEach(empty) { brand in
                            Button { selectBrand(brand.id) } label: {
                                if selectedBrand == brand.id { Label(brand.title, systemImage: "checkmark") }
                                else { Text(brand.title) }
                            }
                        }
                    } label: {
                        let selected = empty.first { $0.id == selectedBrand }
                        Label(selected?.title ?? "暂无报价", systemImage: "chevron.down")
                            .font(.subheadline)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 38)
                            .background(selected != nil ? Color.accentColor : Color.secondary.opacity(0.10), in: Capsule())
                            .foregroundStyle(selected != nil ? Color.white : Color.primary)
                    }
                    .accessibilityHint("查看暂无报价的品牌")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .fixedSize(horizontal: false, vertical: true)
        .scrollIndicators(.hidden)
        .background(.regularMaterial)
    }

    private func brandButton(title: String, id: String?) -> some View {
        let selected = selectedBrand == id
        return Button {
            selectBrand(id)
        } label: {
            Text(title)
                .font(.subheadline.weight(selected ? .semibold : .regular))
                .padding(.horizontal, 12)
                .frame(minHeight: 38)
                .background(selected ? Color.accentColor : Color.secondary.opacity(0.10), in: Capsule())
                .foregroundStyle(selected ? Color.white : Color.primary)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func selectBrand(_ id: String?) {
        selectedBrand = id
        guard let id else { return }
        var usage = QuoteBrandUsage(stored: brandUsageData)
        usage.record(id)
        if let stored = usage.stored { brandUsageData = stored }
    }

    private func publishedCard(_ model: CatalogModel) -> some View {
        let isSingle = model.quotes.count == 1
        return VStack(alignment: .leading, spacing: 8) {
            if !isSingle {
                modelTitle(model.id)
            }
            ForEach(model.quotes) { quote in
                if quote.id != model.quotes.first?.id { Divider() }
                QuoteSummary(quote: quote, heading: isSingle ? model.id : nil, showsConditions: false)

                HStack(spacing: 14) {
                    Button {
                        history = HistoryTarget(id: quote.id)
                    } label: {
                        Label("历史", systemImage: "clock.arrow.circlepath")
                    }
                    Button {
                        editor = QuoteEditorTarget(quote: quote)
                    } label: {
                        Label("编辑", systemImage: "pencil")
                    }
                    .disabled(archiving != nil)
                    if quote.id == model.quotes.last?.id {
                        Spacer()
                        modelActions(model)
                    }
                }
                .font(.footnote.weight(.semibold))
                .buttonStyle(.borderless)
            }
        }
        .padding(12)
        .background(cardBackground, in: RoundedRectangle(cornerRadius: 14))
    }

    @ViewBuilder
    private func modelActions(_ model: CatalogModel) -> some View {
        if let archiving, archiving.model == model.id.model, model.quotes.contains(where: { $0.brand == archiving.brand }) {
            ProgressView().accessibilityLabel("正在移入草稿箱")
        } else {
            Menu {
                Button {
                    editor = QuoteEditorTarget(brand: model.quotes.first?.brand ?? model.id.brand, model: model.id.model)
                } label: {
                    Label("新增同型规格", systemImage: "plus")
                }
                let sources = Dictionary(grouping: model.quotes, by: \.brand)
                ForEach(sources.keys.sorted(), id: \.self) { rawBrand in
                    Button(role: .destructive) {
                        let key = ModelKey(brand: rawBrand, model: model.id.model)
                        pendingArchive = CatalogModel(id: key, quotes: sources[rawBrand] ?? [])
                    } label: {
                        Label(sources.count > 1 ? "归档 " + rawBrand : "移入草稿箱", systemImage: "tray.and.arrow.down")
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.body.weight(.semibold))
                    .frame(minWidth: 36, minHeight: 28)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("型号操作")
            .disabled(archiving != nil)
        }
    }

    private func reload() async {
        refreshGeneration += 1
        let generation = refreshGeneration
        isLoading = true
        loadError = nil
        defer { if generation == refreshGeneration { isLoading = false } }
        do {
            let reply: QuoteBoardReply = try await session.request("/board")
            guard generation == refreshGeneration, !Task.isCancelled else { return }
            snapshot = reply
            if let selectedBrand, !reply.catalog().options.contains(where: { $0.id == selectedBrand }) {
                self.selectedBrand = nil
            }
        } catch {
            guard generation == refreshGeneration, !Task.isCancelled else { return }
            loadError = AdminPresentation.message(error)
        }
    }

    private func archive(_ model: CatalogModel) async {
        guard archiving == nil, let id = model.quotes.first?.id else { return }
        archiving = model.id
        let key = archiveKeys[id] ?? UUID().uuidString
        archiveKeys[id] = key
        defer { archiving = nil }
        do {
            let reply: PublicationReply = try await session.request(
                "/quotes/\(AdminPresentation.path(id))/model",
                method: "DELETE",
                body: [:],
                key: key
            )
            guard reply.archived == true else { throw CatalogOperationError.unconfirmed }
            archiveKeys[id] = nil
            if let current = snapshot {
                let remaining = current.quotes.filter { $0.brand != model.id.brand || $0.model != model.id.model }
                snapshot = QuoteBoardReply(brands: current.brands, quotes: remaining)
            }
            await reload()
        } catch {
            actionError = AdminPresentation.message(error)
        }
    }
}

struct QuoteDraftsView: View {
    @EnvironmentObject private var session: AdminSession
    @State private var page: DraftPageReply?
    @State private var offset = 0
    @State private var isLoading = false
    @State private var refreshGeneration = 0
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var pendingPublish: DraftModel?
    @State private var publishing: String?
    @State private var history: HistoryTarget?

    private let pageSize = 30

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let loadError {
                    CatalogLoadError(message: loadError) { await loadPage(offset) }
                }
                if page == nil && isLoading {
                    ProgressView("正在读取草稿")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 38)
                } else if page?.drafts.isEmpty == true {
                    ContentUnavailableView("草稿箱暂无型号", systemImage: "tray")
                }
                ForEach(page?.drafts ?? []) { draft in
                    draftCard(draft)
                }
                if let page, page.count > pageSize {
                    CatalogPagination(
                        offset: offset,
                        pageSize: pageSize,
                        count: page.count,
                        disabled: isLoading || publishing != nil,
                        select: loadPage
                    )
                }
            }
            .padding(16)
        }
        .background(catalogBackground)
        .navigationTitle("型号草稿箱")
        .task { await loadPage(offset) }
        .refreshable { await loadPage(offset) }
        .sheet(item: $history) { QuoteHistorySheet(target: $0) }
        .alert("发布型号", isPresented: Binding(
            get: { pendingPublish != nil },
            set: { if !$0 { pendingPublish = nil } }
        ), presenting: pendingPublish) { draft in
            Button("取消", role: .cancel) {}
            Button("发布") { Task { await publish(draft) } }
        } message: { draft in
            Text("「\(draft.model)」的全部规格将按原报价和收货状态恢复展示。")
        }
        .alert("操作未完成", isPresented: Binding(
            get: { actionError != nil },
            set: { if !$0 { actionError = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: {
            Text(actionError ?? "")
        }
    }

    private func draftCard(_ draft: DraftModel) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                modelTitle(ModelKey(brand: draft.brand, model: draft.model))
                Spacer(minLength: 4)
                if publishing == draft.id {
                    ProgressView().accessibilityLabel("正在发布")
                } else {
                    Button("发布") { pendingPublish = draft }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(publishing != nil)
                }
            }
            if let archivedAt = draft.archivedAt {
                Text("移入时间 \(AdminPresentation.stamp(archivedAt))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            ForEach(draft.quotes) { quote in
                Divider()
                QuoteSummary(quote: quote, heading: nil, showsConditions: true)
                Button {
                    history = HistoryTarget(id: quote.id)
                } label: {
                    Label("历史", systemImage: "clock.arrow.circlepath")
                }
                .buttonStyle(.borderless)
                .font(.footnote.weight(.semibold))
            }
        }
        .padding(12)
        .background(cardBackground, in: RoundedRectangle(cornerRadius: 14))
    }

    private func loadPage(_ index: Int) async {
        refreshGeneration += 1
        let generation = refreshGeneration
        isLoading = true
        loadError = nil
        defer { if generation == refreshGeneration { isLoading = false } }
        do {
            let reply: DraftPageReply = try await session.request("/drafts?offset=\(index)")
            guard generation == refreshGeneration, !Task.isCancelled else { return }
            if index > 0 && reply.drafts.isEmpty {
                let lastOffset = max(0, reply.count - 1) / pageSize * pageSize
                await loadPage(min(index - pageSize, lastOffset))
            } else {
                page = reply
                offset = index
            }
        } catch {
            guard generation == refreshGeneration, !Task.isCancelled else { return }
            loadError = AdminPresentation.message(error)
        }
    }

    private func publish(_ draft: DraftModel) async {
        guard publishing == nil else { return }
        publishing = draft.id
        defer { publishing = nil }
        do {
            let reply: PublicationReply = try await session.request(
                "/drafts/\(AdminPresentation.path(draft.id))/publish",
                method: "POST",
                body: [:]
            )
            guard reply.published == true else { throw CatalogOperationError.unconfirmed }
            if let page {
                self.page = DraftPageReply(count: max(0, page.count - 1), drafts: page.drafts.filter { $0.id != draft.id })
            }
            await loadPage(offset)
        } catch {
            actionError = AdminPresentation.message(error)
        }
    }
}

private struct QuoteEditorView: View {
    @EnvironmentObject private var session: AdminSession
    @Environment(\.dismiss) private var dismiss
    let target: QuoteEditorTarget
    let catalog: QuoteBrandCatalog
    let onSaved: (AdminQuote) async -> Void

    @State private var brand: String
    @State private var model: String
    @State private var specification: String
    @State private var conditions: String
    @State private var mainReceiving: Bool
    @State private var price: String
    @State private var status: ReceivingStatus
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var lastValues: QuoteFormValues?
    @State private var requestKey = UUID().uuidString

    init(target: QuoteEditorTarget, catalog: QuoteBrandCatalog, onSaved: @escaping (AdminQuote) async -> Void) {
        self.target = target
        self.catalog = catalog
        self.onSaved = onSaved
        _brand = State(initialValue: target.brand)
        _model = State(initialValue: target.model)
        _specification = State(initialValue: target.quote?.specification ?? "")
        let terms = target.quote?.conditions ?? []
        _conditions = State(initialValue: terms.filter { $0 != mainReceivingCondition }.joined(separator: "\n"))
        _mainReceiving = State(initialValue: terms.contains(mainReceivingCondition))
        _price = State(initialValue: target.quote.map { formatCentsForEditing($0.priceCents) } ?? "")
        _status = State(initialValue: target.quote?.status ?? .receiving)
    }

    var body: some View {
        Form {
            if let quote = target.quote {
                Section {
                    modelTitle(ModelKey(brand: quote.brand, model: quote.model))
                    Text(quote.specificationTitle).foregroundStyle(.secondary)
                }
            }
            Section("报价") {
                #if os(iOS)
                TextField("价格（元）", text: $price)
                    .keyboardType(.decimalPad)
                #else
                TextField("价格（元）", text: $price)
                #endif
                Picker("收货状态", selection: $status) {
                    ForEach(ReceivingStatus.allCases) { Text($0.title).tag($0) }
                }
                Toggle("主收型号", isOn: $mainReceiving)
                    .accessibilityHint("此规格收货中时，小程序将突出显示所属型号。")
            }
            if target.quote == nil {
                Section("型号资料") { productFields }
            } else {
                Section {
                    DisclosureGroup("编辑型号资料与收货条件") { productFields }
                }
            }
            if let errorMessage {
                Section { Label(errorMessage, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
            }
        }
        .disabled(saving)
        .interactiveDismissDisabled(saving)
        .navigationTitle(target.quote == nil ? "新增报价" : "编辑报价")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("取消") { dismiss() }
                    .disabled(saving)
            }
            ToolbarItem(placement: .confirmationAction) {
                if saving {
                    ProgressView().accessibilityLabel("正在保存")
                } else {
                    Button("保存") { Task { await save() } }
                }
            }
        }
    }

    private var productFields: some View {
        Group {
            TextField("品牌", text: $brand)
            Menu("选择品牌") {
                ForEach(catalog.options) { item in
                    Button(item.title) { brand = item.title }
                }
            }
            TextField("型号", text: $model)
            TextField("规格", text: $specification)
            TextField("收货条件，每行一项", text: $conditions, axis: .vertical)
                .lineLimit(3...7)
        }
    }

    private func save() async {
        guard !saving else { return }
        errorMessage = nil
        do {
            let savedBrand = catalog.storageID(for: brand, original: target.brand)
            let values = try QuoteFormValues(brand: savedBrand, model: model, specification: specification,
                                             conditions: conditions, marked: mainReceiving, original: target.quote?.conditions ?? [],
                                             price: price, status: status, version: target.quote?.version)
            if values != lastValues {
                lastValues = values
                requestKey = UUID().uuidString
            }
            saving = true
            defer { saving = false }
            let path = target.quote.map { "/quotes/\(AdminPresentation.path($0.id))" } ?? "/quotes"
            let reply: QuoteSaveReply = try await session.request(path, method: target.quote == nil ? "POST" : "PATCH",
                                                                 body: values.body, key: requestKey)
            await onSaved(reply.quote)
            dismiss()
        } catch {
            errorMessage = AdminPresentation.message(error)
        }
    }
}

private struct QuoteFormValues: Equatable {
    let brand: String
    let model: String
    let specification: String
    let conditions: [String]
    let priceCents: Int
    let status: ReceivingStatus
    let version: Int?

    init(brand: String, model: String, specification: String, conditions: String, marked: Bool, original: [String],
         price: String, status: ReceivingStatus, version: Int?) throws {
        self.brand = brand.trimmingCharacters(in: .whitespacesAndNewlines)
        self.model = model.trimmingCharacters(in: .whitespacesAndNewlines)
        self.specification = specification.trimmingCharacters(in: .whitespacesAndNewlines)
        let entered = conditions.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        var seen = Set<String>()
        var terms = entered.filter { !$0.isEmpty && $0 != mainReceivingCondition && seen.insert($0).inserted }
        if marked || entered.contains(mainReceivingCondition) {
            let index = min(original.firstIndex(of: mainReceivingCondition) ?? terms.count, terms.count)
            terms.insert(mainReceivingCondition, at: index)
        }
        self.conditions = terms
        self.status = status
        self.version = version
        if self.brand.isEmpty || self.model.isEmpty { throw CatalogOperationError.missingModel }
        if self.brand.utf16.count > 80 || self.model.utf16.count > 120 || self.specification.utf16.count > 200
            || self.conditions.count > 20 || self.conditions.contains(where: { $0.utf16.count > 200 }) {
            throw CatalogOperationError.productLength
        }
        let cleaned = price.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.range(of: #"^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$"#, options: .regularExpression) != nil else {
            throw CatalogOperationError.price
        }
        let parts = cleaned.split(separator: ".")
        guard let integral = Int(parts[0]) else { throw CatalogOperationError.price }
        let fraction = parts.count == 2 ? String(parts[1]) : ""
        let decimals = Int(fraction.padding(toLength: 2, withPad: "0", startingAt: 0)) ?? 0
        let cents = integral * 100 + decimals
        guard (1...100_000_000).contains(cents) else { throw CatalogOperationError.price }
        priceCents = cents
    }

    var body: [String: Any] {
        var fields: [String: Any] = [
            "brand": brand, "model": model, "specification": specification, "conditions": conditions,
            "priceCents": priceCents, "status": status.rawValue
        ]
        if let version { fields["version"] = version }
        return fields
    }
}

private enum CatalogOperationError: LocalizedError {
    case unconfirmed, missingModel, productLength, price

    var errorDescription: String? {
        switch self {
        case .unconfirmed: "服务器暂未确认操作，请刷新后重试。"
        case .missingModel: "请填写品牌和型号。"
        case .productLength: "品牌最多 80 字，型号最多 120 字，规格最多 200 字。收货条件最多 20 项、每项最多 200 字。"
        case .price: "请填写大于 0 且不超过 100 万元的价格，最多两位小数。"
        }
    }
}

private func formatCentsForEditing(_ cents: Int) -> String {
    let remainder = cents % 100
    return "\(cents / 100).\(remainder < 10 ? "0" : "")\(remainder)"
}

struct QuoteHistoryView: View {
    @EnvironmentObject private var session: AdminSession
    let quoteID: String
    @State private var page: QuoteHistoryReply?
    @State private var offset = 0
    @State private var loading = false
    @State private var loadError: String?

    private let pageSize = 300

    var body: some View {
        List {
            if let loadError {
                CatalogLoadError(message: loadError) { await loadPage(offset) }
            }
            if let page {
                Section {
                    modelTitle(ModelKey(brand: page.quote.brand, model: page.quote.model))
                    Text(page.quote.specificationTitle)
                    if page.archived { Text("草稿").foregroundStyle(.secondary) }
                }
                Section("调价记录 · 北京时间") {
                    if page.events.isEmpty { Text("暂无调价记录。").foregroundStyle(.secondary) }
                    ForEach(page.events) { entry in
                        LabeledContent(AdminPresentation.stamp(entry.publishedAt), value: AdminPresentation.money(entry.priceCents))
                            .monospacedDigit()
                    }
                }
                if page.count > pageSize {
                    CatalogPagination(offset: offset, pageSize: pageSize, count: page.count, disabled: loading, select: loadPage)
                }
            } else if loading {
                ProgressView("正在读取价格历史")
            }
        }
        .navigationTitle("价格历史")
        .task(id: quoteID) { await loadPage(0) }
        .refreshable { await loadPage(offset) }
    }

    private func loadPage(_ index: Int) async {
        guard !loading else { return }
        loading = true
        loadError = nil
        defer { loading = false }
        do {
            let reply: QuoteHistoryReply = try await session.request("/quotes/\(AdminPresentation.path(quoteID))/history?offset=\(index)")
            guard !Task.isCancelled else { return }
            page = reply
            offset = index
        } catch {
            guard !Task.isCancelled else { return }
            loadError = AdminPresentation.message(error)
        }
    }
}

private struct QuoteHistorySheet: View {
    @Environment(\.dismiss) private var dismiss
    let target: HistoryTarget

    var body: some View {
        NavigationStack {
            QuoteHistoryView(quoteID: target.id)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
                }
        }
    }
}

private struct QuoteSummary: View {
    let quote: AdminQuote
    let heading: ModelKey?
    let showsConditions: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    title
                    Spacer(minLength: 4)
                    price
                }
                VStack(alignment: .leading, spacing: 4) {
                    title
                    price
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    if heading != nil { Text(quote.specificationTitle) }
                    statusBadge
                    Spacer(minLength: 4)
                    date
                }
                VStack(alignment: .leading, spacing: 4) {
                    if heading != nil { Text(quote.specificationTitle) }
                    statusBadge
                    date
                }
            }
            .font(.caption)
            if showsConditions && !quote.conditions.isEmpty {
                Text(quote.conditions.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private var title: some View {
        if let heading {
            modelTitle(heading)
        } else {
            Text(quote.specificationTitle).font(.subheadline.weight(.semibold))
        }
    }

    private var price: some View {
        VStack(alignment: .trailing, spacing: 1) {
            if quote.status == .full {
                Text("上次报价").font(.caption2).foregroundStyle(.secondary)
            }
            Text(AdminPresentation.money(quote.priceCents))
                .font(.title3.weight(.bold))
                .monospacedDigit()
                .foregroundStyle(quote.status == .full ? Color.secondary : Color.accentColor)
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    private var statusBadge: some View {
        let color = quote.status == .full ? Color.secondary : .green
        let label = quote.status == .receiving && quote.conditions.contains(mainReceivingCondition) ? "收货中 · 主收" : quote.status.title
        return Text(label)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(quote.status == .full ? Color.secondary : Color.primary)
            .fixedSize(horizontal: true, vertical: false)
    }

    private var date: some View {
        Text("更新于 \(AdminPresentation.stamp(quote.updatedAt))")
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: true, vertical: false)
    }
}

private func modelTitle(_ key: ModelKey) -> some View {
    VStack(alignment: .leading, spacing: 2) {
        Text(AdminPresentation.brand(key.brand))
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
        Text(key.model)
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
    }
}

private struct CatalogLoadError: View {
    let message: String
    let retry: () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(message, systemImage: "exclamationmark.circle")
                .font(.subheadline)
            Button("重试") { Task { await retry() } }
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(cardBackground, in: RoundedRectangle(cornerRadius: 14))
    }
}

private struct CatalogPagination: View {
    let offset: Int
    let pageSize: Int
    let count: Int
    let disabled: Bool
    let select: (Int) async -> Void

    var body: some View {
        HStack {
            Button("上一页") { Task { await select(offset - pageSize) } }
                .disabled(disabled || offset == 0)
            Spacer()
            Text("\(offset + 1)–\(min(offset + pageSize, count)) / \(count)")
                .font(.caption)
                .foregroundStyle(.secondary)
            Spacer()
            Button("下一页") { Task { await select(offset + pageSize) } }
                .disabled(disabled || offset + pageSize >= count)
        }
        .buttonStyle(.bordered)
    }
}

private var catalogBackground: Color {
    #if os(iOS)
    Color(uiColor: .systemGroupedBackground)
    #else
    Color(nsColor: .windowBackgroundColor)
    #endif
}

private var cardBackground: Color {
    #if os(iOS)
    Color(uiColor: .secondarySystemGroupedBackground)
    #else
    Color(nsColor: .controlBackgroundColor)
    #endif
}
