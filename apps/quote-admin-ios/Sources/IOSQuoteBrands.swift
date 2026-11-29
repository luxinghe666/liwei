import Foundation

struct QuoteBrandPreset: Identifiable {
    let id: String
    let name: String
    private let aliases: [String]

    private init(_ id: String, _ name: String, _ aliases: String...) {
        self.id = id
        self.name = name
        self.aliases = aliases
    }

    static let all: [Self] = [
        .init("dji", "大疆"), .init("insta360", "影石"), .init("canon", "佳能"), .init("nikon", "尼康"),
        .init("sony", "索尼"), .init("sigma", "适马"), .init("huawei", "华为"), .init("apple", "苹果"),
        .init("oppo", "OPPO"), .init("vivo", "vivo"), .init("xiaomi", "小米", "mi"), .init("oneplus", "一加", "1+"),
        .init("honor", "荣耀"), .init("dyson", "戴森"),
        .init("redmi", "红米"), .init("logitech", "罗技"), .init("gigabyte", "技嘉"), .init("msi", "微星"),
        .init("colorful", "七彩虹"), .init("intel", "英特尔"), .init("amd", "AMD", "超威"), .init("zhitai", "致钛"),
        .init("acer", "宏碁", "宏基"), .init("samsung", "三星"), .init("wd", "西数", "西部数据", "Western Digital"),
        .init("galax", "影驰", "Galaxy Microsystems"), .init("nintendo", "任天堂"), .init("steamdeck", "Steam Deck", "Steam掌机"),
        .init("instax", "拍立得", "富士拍立得", "富士instax", "Fujifilm instax"), .init("lenovo", "联想"), .init("asus", "华硕"),
        .init("mechrevo", "机械革命"), .init("hp", "惠普", "Hewlett-Packard", "Hewlett Packard"),
        .init("thinkpad", "ThinkPad", "联想ThinkPad", "Lenovo ThinkPad", "ThinkPad联想")
    ]

    private static func key(_ value: String) -> String {
        value.lowercased().filter { !$0.isWhitespace && !"（）()".contains($0) }
    }

    private static let aliasesByName: [String: Self] = {
        var names: [String: Self] = [:]
        for brand in all {
            for alias in [brand.id, brand.name, brand.name + brand.id, brand.id + brand.name] + brand.aliases {
                names[key(alias)] = brand
            }
        }
        return names
    }()

    static func find(_ value: String) -> Self? { aliasesByName[key(value)] }

    static func contactBrands(original: [String], selected: Set<String>, other: String) -> [String] {
        var picked = selected
        var custom: [String] = []
        let originalCustom = original.filter { find($0) == nil }
        let fields = other == originalCustom.joined(separator: "、")
            ? originalCustom
            : other.split(whereSeparator: { "、，,".contains($0) }).map(String.init)
        for field in fields {
            let name = field.trimmingCharacters(in: .whitespacesAndNewlines)
            if let preset = find(name) { picked.insert(preset.id) }
            else if !name.isEmpty { custom.append(name) }
        }
        let retained = original.filter { brand in
            if let preset = find(brand) { return picked.contains(preset.id) }
            return custom.contains(brand)
        }
        let originalPresets = Set(original.compactMap { find($0)?.id })
        let added = all.filter { picked.contains($0.id) && !originalPresets.contains($0.id) }.map(\.name)
        var seen = Set<String>()
        return (retained + added + custom).filter { seen.insert($0).inserted }
    }
}

struct QuoteBrandRecord: Decodable {
    let id: String
    let name: String
}

struct QuoteBrandOption: Identifiable {
    let id: String
    let title: String
    let writeID: String
    let modelCount: Int
}

struct QuoteBrandUsage {
    private var counts: [String: Int]

    init(stored: Data = Data()) {
        counts = (try? JSONDecoder().decode([String: Int].self, from: stored)) ?? [:]
    }

    func count(for id: String) -> Int { max(0, counts[id] ?? 0) }

    mutating func record(_ id: String) {
        let count = count(for: id)
        if count < Int.max { counts[id] = count + 1 }
    }

    var stored: Data? { try? JSONEncoder().encode(counts) }
}

struct QuoteBrandCatalog {
    let options: [QuoteBrandOption]
    private let groupIDs: [String: String]

    init(records: [QuoteBrandRecord], published: [(brand: String, model: String)], usage: QuoteBrandUsage = QuoteBrandUsage()) {
        var ids: [String: String] = [:]
        var primaryIDs: [String: String] = [:]
        var titles: [String: String] = [:]
        var models: [String: Set<String>] = [:]
        let ranks = Dictionary(uniqueKeysWithValues: QuoteBrandPreset.all.enumerated().map { ($1.id, $0) })
        for preset in QuoteBrandPreset.all { titles[preset.id] = preset.name }
        func register(_ raw: String, _ name: String) {
            guard ids[raw] == nil else { return }
            let preset = QuoteBrandPreset.find(name) ?? QuoteBrandPreset.find(raw)
            let group = preset?.id ?? raw
            ids[raw] = group
            titles[group] = preset?.name ?? name
            if let primary = primaryIDs[group] { primaryIDs[group] = min(primary, raw) }
            else { primaryIDs[group] = raw }
        }
        for record in records { register(record.id, record.name) }
        for quote in published {
            register(quote.brand, quote.brand)
            models[ids[quote.brand] ?? quote.brand, default: []].insert(quote.model)
        }
        self.groupIDs = ids
        options = titles.map { id, title in
            QuoteBrandOption(id: id, title: title, writeID: primaryIDs[id] ?? title, modelCount: models[id]?.count ?? 0)
        }.sorted { left, right in
            if left.modelCount != right.modelCount { return left.modelCount > right.modelCount }
            if left.modelCount == 0 {
                let leftUses = usage.count(for: left.id), rightUses = usage.count(for: right.id)
                if leftUses != rightUses { return leftUses > rightUses }
            }
            let a = ranks[left.id] ?? Int.max, b = ranks[right.id] ?? Int.max
            if a != b { return a < b }
            if left.title != right.title { return left.title.localizedStandardCompare(right.title) == .orderedAscending }
            return left.id < right.id
        }
    }

    func groupID(_ raw: String) -> String { groupIDs[raw] ?? QuoteBrandPreset.find(raw)?.id ?? raw }

    func storageID(for input: String, original: String?) -> String {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let group = groupID(text)
        if let original, groupID(original) == group { return original }
        return options.first(where: { $0.id == group || $0.title == text })?.writeID ?? text
    }
}
