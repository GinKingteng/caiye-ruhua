import Cocoa
import WebKit
import UniformTypeIdentifiers

let kPort = 7788
let kBase = "http://127.0.0.1:\(kPort)"

func findIn(paths: [String]) -> String? {
    for p in paths where FileManager.default.isExecutableFile(atPath: p) { return p }
    return nil
}

func appResource(_ rel: String) -> String? {
    guard let r = Bundle.main.resourceURL else { return nil }
    let p = r.appendingPathComponent(rel).path
    return FileManager.default.fileExists(atPath: p) ? p : nil
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var server: Process?
    var pollTimer: Timer?
    var pollCount = 0
    var isShuttingDown = false
    // 前端（app.js）每次任务状态变化都会用 taskState 消息把「在跑几个」推过来。
    // 关窗前必须同步知道这个数，所以走消息回调缓存，而不是在 terminate 里等 evaluateJavaScript。
    var runningTasks = 0

    // MARK: - lifecycle

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        buildWindow()
        startServer()
        pollUntilReady()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // 关窗 / ⌘Q 之前先问一句页面里还有几个任务在跑。
    // 数字来自前端推送（taskState 消息）+ 页面加载完成时的一次兜底询问，
    // 所以这里可以同步弹窗、同步返回，不需要 .terminateLater / reply 那一套
    //（实测 .terminateLater 期间 runModal 会立刻返回第二按钮，弹窗根本看不见）。
    // 实测：在 applicationShouldTerminate 里（哪怕返回 .terminateLater）弹 NSAlert，
    // runModal 会立刻返回「第二按钮」，窗口根本看不见 —— 系统的退出流程里不给开新窗口。
    // 所以改成：先取消这次退出，回到正常事件循环里再问；用户选「继续关」再重新 terminate 一次。
    var confirmingShutdown = false
    var askingBeforeQuit = false

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if isShuttingDown || confirmingShutdown { return .terminateNow }
        if runningTasks <= 0 { return .terminateNow }
        if askingBeforeQuit { return .terminateCancel }
        askingBeforeQuit = true
        DispatchQueue.main.async { self.askBeforeQuit() }
        return .terminateCancel
    }

    // 用自建 modal 窗口 + 自己接按钮，避免 NSAlert.runModal 在退出流程里被系统立即确认
    private var quitChoice = false

    @objc private func quitStay(_ sender: Any?) {
        quitChoice = false; NSApp.stopModal()
    }
    @objc private func quitGo(_ sender: Any?) {
        quitChoice = true; NSApp.stopModal()
    }

    private func askBeforeQuit() {
        quitChoice = false
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 430, height: 176),
                         styleMask: [.titled], backing: .buffered, defer: false)
        w.title = "还有任务在转"
        w.isReleasedWhenClosed = false
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 430, height: 176))
        let msg = NSTextField(labelWithString: "还有 \(runningTasks) 个任务在转")
        msg.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        msg.frame = NSRect(x: 22, y: 126, width: 386, height: 22)
        let info = NSTextField(wrappingLabelWithString: "关掉就没了——已经拆到一半的页面会白等。要继续关掉吗？")
        info.font = NSFont.systemFont(ofSize: 12)
        info.textColor = .secondaryLabelColor
        info.frame = NSRect(x: 22, y: 76, width: 386, height: 44)
        let stay = NSButton(title: "先别关", target: self, action: #selector(quitStay(_:)))
        stay.bezelStyle = .rounded
        stay.keyEquivalent = "\r"
        stay.frame = NSRect(x: 232, y: 22, width: 88, height: 30)
        let go = NSButton(title: "继续关", target: self, action: #selector(quitGo(_:)))
        go.bezelStyle = .rounded
        go.frame = NSRect(x: 328, y: 22, width: 88, height: 30)
        content.addSubview(msg); content.addSubview(info); content.addSubview(stay); content.addSubview(go)
        w.contentView = content
        w.center()
        w.level = .modalPanel
        NSApp.activate(ignoringOtherApps: true)
        NSApp.runModal(for: w)
        w.orderOut(nil)
        NSApp.stopModal()
        askingBeforeQuit = false
        if quitChoice {
            confirmingShutdown = true
            isShuttingDown = true
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ note: Notification) {
        isShuttingDown = true
        pollTimer?.invalidate()
        if let s = server, s.isRunning { s.terminate() }
    }

    // MARK: - UI

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 裁页入画", action: #selector(about), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let viewItem = NSMenuItem()
        main.addItem(viewItem)
        let view = NSMenu(title: "视图")
        view.addItem(withTitle: "重新载入", action: #selector(reload), keyEquivalent: "r")
        view.addItem(withTitle: "实际大小", action: #selector(zoomReset), keyEquivalent: "0")
        viewItem.submenu = view

        NSApp.mainMenu = main
    }

    @objc func about() {
        let a = NSAlert()
        a.messageText = "原型翻模"
        a.informativeText = "一句话生成可编辑的 Axure 原型。\n本地运行，数据不出本机。"
        a.runModal()
    }

    @objc func reload() { webView.reload() }

    @objc func zoomReset() { webView.pageZoom = 1.0 }

    func buildWindow() {
        let rect = NSRect(x: 0, y: 0, width: 1440, height: 940)
        window = NSWindow(contentRect: rect,
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "裁页入画"
        window.minSize = NSSize(width: 1080, height: 720)
        window.center()
        window.setFrameAutosaveName("CaiYeRuHuaMain")

        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        let wv = WKWebView(frame: rect, configuration: cfg)
        cfg.userContentController.add(self, name: "pickDir")
        cfg.userContentController.add(self, name: "taskState")
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.autoresizingMask = [.width, .height]
        wv.setValue(false, forKey: "drawsBackground")

        window.contentView = wv
        webView = wv
        window.makeKeyAndOrderFront(nil)

        // 先显示一个加载页，等服务就绪
        webView.loadHTMLString(Self.splashHTML, baseURL: nil)
    }

    static let splashHTML = """
    <!doctype html><html><head><meta charset="utf-8"><style>
    html,body{height:100%;margin:0;background:#f7f8f6;color:#1f2a24;
      font:14px/1.6 -apple-system,"PingFang SC",sans-serif;
      display:flex;align-items:center;justify-content:center;flex-direction:column;gap:18px}
    .dot{width:10px;height:10px;border-radius:50%;background:#1c6b52;
      animation:p 1.1s ease-in-out infinite}
    @keyframes p{0%,100%{opacity:.25;transform:scale(.8)}50%{opacity:1;transform:scale(1)}}
    .row{display:flex;gap:8px}.h{font-size:15px;color:#6b7f75}
    </style></head><body>
    <div class="row"><span class="dot" style="animation-delay:0s"></span>
    <span class="dot" style="animation-delay:.15s"></span>
    <span class="dot" style="animation-delay:.3s"></span></div>
    <div class="h">正在启动本地引擎…</div>
    </body></html>
    """

    // MARK: - server

    func startServer() {
        let nodePath = appResource("bin/node")
            ?? findIn(paths: ["/tmp/nodebuild/node", "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"])
        guard let node = nodePath else {
            showError("找不到 Node.js 运行时", "请确认安装包完整，或联系作者。")
            return
        }
        let serverDir = appResource("server") ?? defaultServerDir()

        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = ["server.mjs"]
        p.currentDirectoryURL = URL(fileURLWithPath: serverDir)
        var env = ProcessInfo.processInfo.environment
        env["PORT"] = "\(kPort)"
        env["PROTO_LOCAL"] = "1"
        p.environment = env

        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe

        do {
            try p.run()
            server = p
            // 日志落盘，便于排查
            let logURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("proto-studio.log")
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
            if let h = try? FileHandle(forWritingTo: logURL) {
                pipe.fileHandleForReading.readabilityHandler = { fh in
                    let d = fh.availableData
                    if !d.isEmpty { h.write(d) }
                }
            }
        } catch {
            showError("启动本地引擎失败", error.localizedDescription)
        }
    }

    func defaultServerDir() -> String {
        // 开发时：可执行文件同级目录下的 server/
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let dir = exe.deletingLastPathComponent().appendingPathComponent("server").path
        if FileManager.default.fileExists(atPath: dir) { return dir }
        return FileManager.default.currentDirectoryPath
    }

    func pollUntilReady() {
        pollCount = 0
        pollTimer?.invalidate()
        pollTimer = nil
        checkOnce()
    }

    /// 异步探测，绝不阻塞主线程
    func checkOnce() {
        pollCount += 1
        var req = URLRequest(url: URL(string: "\(kBase)/api/doctor")!)
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { [weak self] _, resp, _ in
            guard let self else { return }
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async {
                if ok {
                    self.webView.load(URLRequest(url: URL(string: kBase)!))
                } else if self.pollCount > 40 {
                    self.showError("本地引擎启动超时", "请查看日志：\(NSTemporaryDirectory())proto-studio.log")
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { self.checkOnce() }
                }
            }
        }.resume()
    }

    func showError(_ title: String, _ detail: String) {
        let a = NSAlert()
        a.alertStyle = .warning
        a.messageText = title
        a.informativeText = detail
        a.addButton(withTitle: "好")
        a.runModal()
    }

    private func jsString(_ v: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [v], options: [])
        guard let d = data, let arr = String(data: d, encoding: .utf8) else { return "\"\"" }
        return String(arr.dropFirst().dropLast())
    }

    // 前端选目录（webview 不能直接唤起目录选择框）
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        if message.name == "taskState" {
            if let dict = message.body as? [String: Any], let n = dict["running"] as? NSNumber {
                runningTasks = n.intValue
            } else if let n = message.body as? NSNumber {
                runningTasks = n.intValue
            }
            return
        }
        guard message.name == "pickDir", let wv = webView else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.title = "选一个文件夹存产物"
        panel.message = "转换出来的 .rp 和预览图会放到这里，已有的产出会一起搬过来"
        panel.prompt = "存到这里"
        panel.nameFieldLabel = "文件夹名："
        panel.begin { resp in
            let path = resp == .OK ? (panel.urls.first?.path ?? "") : ""
            let js = "window.__onPickDir && window.__onPickDir(" + self.jsString(path) + ")"
            wv.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - navigation

    // 页面就绪后兜底问一次，防止前端还是旧缓存、没主动推过状态
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("window.__runningCount ? window.__runningCount() : 0") { result, _ in
            if let v = result as? NSNumber { self.runningTasks = v.intValue }
        }
    }

    // WKWebView 默认不能弹文件选择框，必须由 UIKit/AppKit 侧提供
    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.title = "选一个网页文件"
        panel.message = "选 .html 或 .htm，转成能改的 Axure 原型"
        panel.prompt = "转换这个文件"
        panel.nameFieldLabel = "文件名："
        if #available(macOS 11.0, *) {
            panel.allowedContentTypes = [.html]
        } else {
            panel.allowedFileTypes = ["html", "htm"]
        }
        panel.begin { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if isShuttingDown { return }
        let ns = error as NSError
        if ns.code == -1009 || ns.code == -1004 { // 断网 / 连接失败
            showError("连不上本地引擎", "错误 \(ns.code)：\(ns.localizedDescription)")
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
