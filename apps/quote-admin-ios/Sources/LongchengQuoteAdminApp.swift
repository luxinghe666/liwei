import SwiftUI

@main
struct LongchengQuoteAdminApp: App {
    @StateObject private var session = AdminSession()

    var body: some Scene {
        WindowGroup {
            AdminRootView()
                .environmentObject(session)
                .tint(Color.accentColor)
        }
    }
}

private struct AdminRootView: View {
    @EnvironmentObject private var session: AdminSession
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if let identity = session.identity {
                AdminTabs(identity: identity)
                    .id(identity.userId)
            } else if session.isRestoringSession || session.restoreFailure != nil {
                AdminSessionRestoreView()
            } else {
                AdminSignInView()
            }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await session.resume() }
        }
    }
}

private struct AdminSessionRestoreView: View {
    @EnvironmentObject private var session: AdminSession

    var body: some View {
        VStack(spacing: 16) {
            if let failure = session.restoreFailure {
                Text("暂时无法恢复登录").font(.headline)
                Text(failure).font(.subheadline).foregroundStyle(.secondary)
                Button("重试") { Task { await session.restoreSavedSession() } }
                    .buttonStyle(.borderedProminent)
                Button("使用账号重新登录") { session.clearSession() }
            } else {
                ProgressView("正在恢复登录…")
            }
        }
        .multilineTextAlignment(.center)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct AdminSignInView: View {
    private enum Field: Hashable { case account, password }

    @EnvironmentObject private var session: AdminSession
    @FocusState private var focused: Field?
    @State private var username = ""
    @State private var password = ""
    @State private var failure: String?
    @State private var signingIn = false

    private var canSignIn: Bool {
        !signingIn && !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !password.isEmpty
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 32) {
                VStack(alignment: .leading, spacing: 12) {
                    Image("DragonLogo")
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(width: 70, height: 70)
                        .clipShape(.rect(cornerRadius: 17))
                        .accessibilityHidden(true)
                    Text("龍成明仓")
                        .font(.largeTitle.bold())
                        .accessibilityAddTraits(.isHeader)
                    Text("报价管理")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 24)

                VStack(alignment: .leading, spacing: 16) {
                    Text("使用网页后台管理员账号登录。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    VStack(spacing: 0) {
                        TextField("管理员账号", text: $username)
                            .textContentType(.username)
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            .keyboardType(.asciiCapable)
                            #endif
                            .autocorrectionDisabled()
                            .focused($focused, equals: .account)
                            .submitLabel(.next)
                            .onSubmit { focused = .password }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                        Divider().padding(.leading, 16)
                        SecureField("密码", text: $password)
                            .textContentType(.password)
                            .focused($focused, equals: .password)
                            .submitLabel(.go)
                            .onSubmit(signIn)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                    }
                    .background(.regularMaterial, in: .rect(cornerRadius: 16))
                    .overlay {
                        RoundedRectangle(cornerRadius: 16).strokeBorder(.primary.opacity(0.09))
                    }

                    if let message = failure ?? session.signInNotice {
                        Label(message, systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(Color.accentColor)
                    }
                    Button(action: signIn) {
                        Group {
                            if signingIn {
                                ProgressView().tint(.white)
                            } else {
                                Text("登录").fontWeight(.semibold)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 42)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(!canSignIn)
                }
            }
            .frame(maxWidth: 420)
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .scrollDismissesKeyboard(.interactively)
        .background {
            LinearGradient(colors: [Color.accentColor.opacity(0.12), .clear], startPoint: .topLeading, endPoint: .center)
                .ignoresSafeArea()
        }
    }

    private func signIn() {
        guard canSignIn else { return }
        let user = username
        let credential = password
        password = ""
        focused = nil
        failure = nil
        signingIn = true
        Task {
            defer { signingIn = false }
            do {
                try await session.login(username: user, password: credential)
            } catch {
                failure = AdminPresentation.message(error)
            }
        }
    }
}

private struct AdminTabs: View {
    private enum Tab: CaseIterable, Hashable {
        case quotes, drafts, users, more

        func isAvailable(to identity: AdminIdentity) -> Bool {
            switch self {
            case .quotes, .drafts: identity.has("quotes")
            case .users: identity.has("users") || identity.has("presence")
            case .more: true
            }
        }

        static func initial(for identity: AdminIdentity) -> Tab {
            allCases.first { $0.isAvailable(to: identity) } ?? .more
        }
    }

    let identity: AdminIdentity
    @State private var tab: Tab

    init(identity: AdminIdentity) {
        self.identity = identity
        _tab = State(initialValue: Tab.initial(for: identity))
    }

    var body: some View {
        TabView(selection: $tab) {
            if identity.has("quotes") {
                NavigationStack { QuoteBoardView() }
                    .tabItem { Label("报价", systemImage: "list.bullet.rectangle") }
                    .tag(Tab.quotes)
                NavigationStack { QuoteDraftsView() }
                    .tabItem { Label("草稿箱", systemImage: "tray") }
                    .tag(Tab.drafts)
            }
            if Tab.users.isAvailable(to: identity) {
                NavigationStack { AdminUserManagementView(identity: identity) }
                    .tabItem { Label("用户管理", systemImage: "person.2") }
                    .tag(Tab.users)
            }
            NavigationStack { AdminMoreView(identity: identity) }
                .tabItem { Label("管理", systemImage: "gearshape") }
                .tag(Tab.more)
        }
        .onChange(of: identity.permissions) {
            if !tab.isAvailable(to: identity) {
                tab = Tab.initial(for: identity)
            }
        }
    }
}

private struct AdminUserManagementView: View {
    let identity: AdminIdentity

    var body: some View {
        List {
            if identity.has("users") {
                NavigationLink {
                    QuoteUsersView()
                } label: {
                    Label("用户审核", systemImage: "person.crop.circle.badge.checkmark")
                }
            }
            if identity.has("presence") {
                NavigationLink {
                    QuotePresenceView()
                } label: {
                    Label("近期活跃", systemImage: "waveform.path")
                }
            }
        }
        .navigationTitle("用户管理")
    }
}

private struct AdminMoreView: View {
    @EnvironmentObject private var session: AdminSession
    let identity: AdminIdentity
    @State private var loggingOut = false

    var body: some View {
        List {
            Section {
                HStack(spacing: 14) {
                    Image("DragonLogo")
                        .resizable()
                        .frame(width: 42, height: 42)
                        .clipShape(.rect(cornerRadius: 10))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(identity.displayName.flatMap { $0.isEmpty ? nil : $0 } ?? identity.username)
                            .font(.headline)
                        Text(identity.canManageAccounts ? "主管理员" : "管理员")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 4)
            }

            if identity.has("quotes") || identity.has("content") || identity.has("audit") {
                Section("运营") {
                    if identity.has("quotes") {
                        NavigationLink { QuoteContactsView() } label: { Label("采销信息", systemImage: "person.text.rectangle") }
                    }
                    if identity.has("content") {
                        NavigationLink { QuoteHomeContentView() } label: { Label("小程序内容", systemImage: "iphone") }
                    }
                    if identity.has("audit") {
                        NavigationLink { QuoteAuditView() } label: { Label("操作日志", systemImage: "clock.arrow.circlepath") }
                    }
                }
            }

            Section("账号") {
                NavigationLink { QuoteSettingsView() } label: { Label("管理设置", systemImage: "gearshape") }
                if identity.canManageAccounts {
                    NavigationLink { QuoteAdminAccountsView() } label: { Label("管理员管理", systemImage: "person.badge.key") }
                }
                Button(role: .destructive) {
                    loggingOut = true
                    Task {
                        await session.logout()
                        loggingOut = false
                    }
                } label: {
                    if loggingOut { ProgressView() } else { Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right") }
                }
                .disabled(loggingOut)
            }
        }
        .navigationTitle("管理")
    }
}
