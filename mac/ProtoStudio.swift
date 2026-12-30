import Cocoa
import WebKit
import UniformTypeIdentifiers

let kPort = 7788
let kBase = "http://127.0.0.1:\(kPort)"

// 原生壳语言：读取 config.json 的 language（auto/zh-CN/en-US）；auto 时跟随系统首选语言。
var appLang = "zh-CN"
func T(_ zh: String, _ en: String) -> String { return appLang == "en-US" ? en : zh }
func detectAppLang() -> String {
    var cfgPath = ""
    if let forced = ProcessInfo.processInfo.environment["PROTO_DATA"], !forced.isEmpty {
        cfgPath = forced + "/config.json"
    } else {
        cfgPath = FileManager.default.homeDirectoryForCurrentUser.path + "/Library/Application Support/裁页入画/config.json"
    }
    if let data = try? Data(contentsOf: URL(fileURLWithPath: cfgPath)),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let v = obj["language"] as? String {
        if v == "en-US" { return "en-US" }
        if v == "zh-CN" { return "zh-CN" }
    }
    let pref = (Locale.preferredLanguages.first ?? "").lowercased()
    return pref.hasPrefix("en") ? "en-US" : "zh-CN"
}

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
    var serverPipe: Pipe?
    var engineLog: FileHandle?
    var restartMarks: [Date] = []
    // 前端（app.js）每次任务状态变化都会用 taskState 消息把「在跑几个」推过来。
    // 关窗前必须同步知道这个数，所以走消息回调缓存，而不是在 terminate 里等 evaluateJavaScript。
    var runningTasks = 0
    let selfTest = CommandLine.arguments.contains("--selftest")
    func diag(_ m: String) { FileHandle.standardError.write((m + "\n").data(using: .utf8)!) }

    // MARK: - lifecycle

    func applicationDidFinishLaunching(_ note: Notification) {
        appLang = detectAppLang()
        FileHandle.standardError.write("[boot] didFinishLaunching lang=\(appLang)\n".data(using: .utf8)!)
        buildMenu()
        FileHandle.standardError.write("[boot] menu ok\n".data(using: .utf8)!)
        buildWindow()
        FileHandle.standardError.write("[boot] window ok visible=\(window?.isVisible ?? false) frame=\(window?.frame.debugDescription ?? "nil")\n".data(using: .utf8)!)
        startServer()
        pollUntilReady()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // 自检模式：在真 WKWebView 里跑一遍真实点击，把结果写到 stderr 然后退出。
    // 只在带 --selftest 启动时生效，正式使用不会走到这里。
    func runSelfTest() {
        guard selfTest else { return }
        let js = Self.selfTestJS
        webView.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { r in
            switch r {
            case .success(let v):
                self.diag("[selftest] OK " + String(describing: v))
            case .failure(let e):
                self.diag("[selftest] FAIL " + e.localizedDescription)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { exit(0) }
        }
    }

    static let selfTestJS = "\n  const out=[]\n  const log=(k,v)=>out.push(k+'='+v)\n  try{\n    // 清空历史，模拟第一次打开\n    localStorage.removeItem('cyrh.tasks.v1'); localStorage.removeItem('cyrh.cur')\n    // 1. 初始空态\n    log('emptyVisible', !!document.querySelector('#empty') && document.querySelector('#empty').offsetParent!==null)\n    log('tabs', [...document.querySelectorAll('#newTabs button')].map(b=>b.textContent.trim()).join('|'))\n    // 2. 切 AI\n    document.querySelector('[data-nt=\"ai\"]').click()\n    await new Promise(r=>setTimeout(r,300))\n    log('aiVisible', !!document.querySelector('#aiPanel') && document.querySelector('#aiPanel').offsetParent!==null)\n    log('aiModelShown', !!document.querySelector('#aiModel') && document.querySelector('#aiModel').offsetParent!==null)\n    // 3. 切智能生成\n    document.querySelector('[data-nt=\"smart\"]').click()\n    await new Promise(r=>setTimeout(r,300))\n    log('smartVisible', !!document.querySelector('#smartPanel') && document.querySelector('#smartPanel').offsetParent!==null)\n    // 4. 切回网页转原型\n    document.querySelector('[data-nt=\"file\"]').click()\n    await new Promise(r=>setTimeout(r,300))\n    log('backToFile', !!document.querySelector('#empty') && document.querySelector('#empty').offsetParent!==null)\n    // 5. 真拖一个网页进来\n    const html='<!doctype html><html><head><meta charset=\"utf-8\"><title>用户中心</title><style>body{font:14px -apple-system;background:#F7F8FA;margin:0;padding:32px}.card{background:#fff;border-radius:14px;padding:24px;max-width:880px;margin:0 auto}h1{font-size:20px;margin:0 0 12px}table{width:100%;border-collapse:collapse}th{text-align:left;font-size:12px;color:#6B7A73;padding:9px;background:#F7F8FA}td{padding:10px;border-top:1px solid #EAECEF}</style></head><body><div class=\"card\"><h1>用户中心</h1><table><tr><th>姓名</th><th>角色</th><th>状态</th></tr><tr><td>张伟</td><td>管理员</td><td>正常</td></tr><tr><td>李静</td><td>编辑</td><td>正常</td></tr></table></div></body></html>'\n    const dt=new DataTransfer(); dt.items.add(new File([html],'用户中心.html',{type:'text/html'}))\n    window.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}))\n    // 等转换完成（最多 40 秒）\n    let t=null\n    for(let i=0;i<80;i++){\n      await new Promise(r=>setTimeout(r,500))\n      const ts=JSON.parse(localStorage.getItem('cyrh.tasks.v1')||'[]')\n      if(ts[0] && (ts[0].status==='done'||ts[0].status==='failed')){ t=ts[0]; break }\n    }\n    log('convertStatus', t? t.status : 'timeout')\n    if(t && t.status==='failed') log('convertErr', String(t.err).slice(0,80))\n    if(t && t.status==='done'){\n      log('tasks', JSON.parse(localStorage.getItem('cyrh.tasks.v1')).length)\n      log('previewName', t.previewName)\n      log('rpName', t.rpName)\n      await new Promise(r=>setTimeout(r,1500))\n      // 6. 结果页：右侧结构重绘有没有内容\n      const box=document.querySelector('#cmpRCanvas')\n      log('rightEls', box? box.querySelectorAll('[data-el-id]').length : -1)\n      log('leftIframe', !!document.querySelector('#cmpL') && !!document.querySelector('#cmpL').src)\n      log('meta', (document.querySelector('#pMeta')||{}).textContent)\n      log('detail', (document.querySelector('#pDetail')||{}).textContent)\n      // 7. 点「结果图」\n      const shotTab=[...document.querySelectorAll('.vtabs button')].find(b=>b.textContent.includes('结果图'))\n      if(shotTab){ shotTab.click(); await new Promise(r=>setTimeout(r,600)); log('shotVisible', !!document.querySelector('#shotWrap') && document.querySelector('#shotWrap').offsetParent!==null) }\n      // 8. 点历史上那条，看能不能重新打开\n      const cmpTab=[...document.querySelectorAll('.vtabs button')].find(b=>b.textContent.includes('对照'))\n      if(cmpTab) cmpTab.click()\n      await new Promise(r=>setTimeout(r,400))\n      const item=document.querySelector('.task')\n      if(item){ item.click(); await new Promise(r=>setTimeout(r,2500)); log('reopenRightEls', (document.querySelector('#cmpRCanvas')||{querySelectorAll:()=>[]}).querySelectorAll('[data-el-id]').length) }\n      // 9. 开设置\n      document.getElementById('btnSet').click(); await new Promise(r=>setTimeout(r,500))\n      log('setOpen', !!document.querySelector('#dlgSet') && document.querySelector('#dlgSet').open)\n      const nav=[...document.querySelectorAll('.set-nav [data-sec]')]\n      log('setSections', nav.map(b=>b.textContent.trim()).join('|'))\n      nav.find(b=>b.dataset.sec==='out')?.click(); await new Promise(r=>setTimeout(r,300))\n      const oc=document.querySelector('#cfgOut')\n      log('outEditable', oc? !oc.readOnly : false)\n      log('outValue', oc? String(oc.value).slice(-24) : '')\n      document.querySelector('#btnSetCancel')?.click()\n      await new Promise(r=>setTimeout(r,300))\n      log('setClosed', !document.querySelector('#dlgSet').open)\n    }\n  }catch(e){ log('EXCEPTION', String(e && e.message || e)) }\n  return out.join(' ; ')\n"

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
        w.title = T("还有任务在转", "Tasks are still running")
        w.isReleasedWhenClosed = false
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 430, height: 176))
        let msg = NSTextField(labelWithString: T("还有 \(runningTasks) 个任务在转", "\(runningTasks) task(s) still running"))
        msg.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        msg.frame = NSRect(x: 22, y: 126, width: 386, height: 22)
        let info = NSTextField(wrappingLabelWithString: T("关掉就没了——已经拆到一半的页面会白等。要继续关掉吗？", "Closing now will lose progress on pages that are half-converted. Close anyway?"))
        info.font = NSFont.systemFont(ofSize: 12)
        info.textColor = .secondaryLabelColor
        info.frame = NSRect(x: 22, y: 76, width: 386, height: 44)
        let stay = NSButton(title: T("先别关", "Keep Working"), target: self, action: #selector(quitStay(_:)))
        stay.bezelStyle = .rounded
        stay.keyEquivalent = "\r"
        stay.frame = NSRect(x: 232, y: 22, width: 88, height: 30)
        let go = NSButton(title: T("继续关", "Close Anyway"), target: self, action: #selector(quitGo(_:)))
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
        if let s = server, s.isRunning {
            s.terminationHandler = nil   // 退出流程里绝不触发自动重启
            s.terminate()
        }
        serverPipe?.fileHandleForReading.readabilityHandler = nil
        engineLog?.closeFile()
        engineLog = nil
    }

    // MARK: - UI

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: T("关于 裁页入画", "About Proto Studio"), action: #selector(about), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: T("隐藏", "Hide Proto Studio"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: T("退出", "Quit Proto Studio"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: T("编辑", "Edit"))
        edit.addItem(withTitle: T("撤销", "Undo"), action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: T("重做", "Redo"), action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: T("剪切", "Cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: T("复制", "Copy"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: T("粘贴", "Paste"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: T("全选", "Select All"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let viewItem = NSMenuItem()
        main.addItem(viewItem)
        let view = NSMenu(title: T("视图", "View"))
        view.addItem(withTitle: T("重新载入", "Reload"), action: #selector(reload), keyEquivalent: "r")
        view.addItem(withTitle: T("实际大小", "Actual Size"), action: #selector(zoomReset), keyEquivalent: "0")
        viewItem.submenu = view

        NSApp.mainMenu = main
    }

    @objc func about() {
        let a = NSAlert()
        a.messageText = T("原型翻模", "Proto Studio")
        a.informativeText = T("一句话生成可编辑的 Axure 原型。\n本地运行，数据不出本机。", "Turn one sentence into an editable Axure prototype.\nRuns locally; your data stays on this Mac.")
        a.runModal()
    }

    @objc func reload() { webView.reload() }

    @objc func zoomReset() { webView.pageZoom = 1.0 }

    func buildWindow() {
        let rect = NSRect(x: 0, y: 0, width: 1440, height: 940)
        window = NSWindow(contentRect: rect,
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = T("裁页入画", "Proto Studio")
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
        webView.loadHTMLString(Self.splashHTML(), baseURL: nil)
    }

    static func splashHTML() -> String {
    let tip = T("正在启动本地引擎…", "Starting the local engine…")
    return """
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
    <div class="h">\(tip)</div>
    </body></html>
    """
    }

    // MARK: - server

    func startServer() {
        let nodePath = appResource("bin/node")
            ?? findIn(paths: ["/tmp/nodebuild/node", "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"])
        guard let node = nodePath else {
            showError(T("找不到 Node.js 运行时", "Node.js runtime not found"), T("请确认安装包完整，或联系作者。", "Please check that the app bundle is complete, or contact the author."))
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
        env["PROTO_UI_LANG"] = appLang
        p.environment = env

        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        p.terminationHandler = { [weak self] proc in self?.engineExited(proc) }

        do {
            try p.run()
            server = p
            // 日志落盘（追加，不覆盖历史），便于排查
            let logURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("proto-studio.log")
            if engineLog == nil {
                if !FileManager.default.fileExists(atPath: logURL.path) {
                    FileManager.default.createFile(atPath: logURL.path, contents: nil)
                }
                engineLog = try? FileHandle(forWritingTo: logURL)
                engineLog?.seekToEndOfFile()
            }
            if let h = engineLog {
                pipe.fileHandleForReading.readabilityHandler = { fh in
                    let d = fh.availableData
                    if !d.isEmpty { h.seekToEndOfFile(); h.write(d) }
                }
            }
        } catch {
            showError(T("启动本地引擎失败", "Failed to start the local engine"), error.localizedDescription)
        }
    }

    // 引擎意外退出：限流重启并等就绪（退出流程不触发）
    func engineExited(_ proc: Process) {
        let code = proc.terminationStatus
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.server = nil
            self.serverPipe?.fileHandleForReading.readabilityHandler = nil
            self.serverPipe = nil
            if self.isShuttingDown { return }
            self.diag("engine exited code=\(code)")
            if let h = self.engineLog {
                h.seekToEndOfFile()
                h.write(("engine exited code=\(code)\n").data(using: .utf8)!)
            }
            let now = Date()
            self.restartMarks = self.restartMarks.filter { now.timeIntervalSince($0) < 60 }
            guard self.restartMarks.count < 3 else {
                self.showError(T("本地引擎反复退出", "The local engine keeps exiting"), T("1 分钟内退出 3 次，已暂停自动重启。\n日志：\(NSTemporaryDirectory())proto-studio.log", "It exited 3 times within a minute, so auto-restart is paused.\nLog: \(NSTemporaryDirectory())proto-studio.log"))
                return
            }
            self.restartMarks.append(now)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                self.startServer()
                self.waitEngineHealthy(tries: 0)
            }
        }
    }

    // 重启后等轻量 ready 探针（不用 /api/doctor，它会拉起 python）
    func waitEngineHealthy(tries: Int) {
        if isShuttingDown { return }
        var req = URLRequest(url: URL(string: "\(kBase)/api/health")!)
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { [weak self] _, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async {
                guard let self, !self.isShuttingDown else { return }
                if ok {
                    self.engineResumed()
                } else if tries < 40 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.waitEngineHealthy(tries: tries + 1) }
                } else {
                    self.showError(T("本地引擎重启失败", "Failed to restart the local engine"), T("请完全退出后重开。日志：\(NSTemporaryDirectory())proto-studio.log", "Please quit completely and reopen. Log: \(NSTemporaryDirectory())proto-studio.log"))
                }
            }
        }.resume()
    }

    // 页面本来就来自本服务时不重载，刷新/轮询会自然接上
    func engineResumed() {
        let u = webView.url?.absoluteString ?? ""
        if !u.hasPrefix(kBase) {
            webView.load(URLRequest(url: URL(string: kBase)!))
        }
        self.diag("engine resumed")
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
        var req = URLRequest(url: URL(string: "\(kBase)/api/health")!)
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { [weak self] _, resp, _ in
            guard let self else { return }
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async {
                if ok {
                    self.webView.load(URLRequest(url: URL(string: kBase)!))
                } else if self.pollCount > 40 {
                    self.showError(T("本地引擎启动超时", "Local engine start timed out"), T("请查看日志：\(NSTemporaryDirectory())proto-studio.log", "See the log: \(NSTemporaryDirectory())proto-studio.log"))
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
        a.addButton(withTitle: T("好", "OK"))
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
        if message.name == "langChanged" {
            let v = (message.body as? String) ?? ""
            if v == "en-US" || v == "zh-CN" {
                appLang = v
                buildMenu()
                window?.title = T("裁页入画", "Proto Studio")
            }
            return
        }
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
        panel.title = T("选一个文件夹存产物", "Choose a folder for outputs")
        panel.message = T("转换出来的 .rp 和预览图会放到这里，已有的产出会一起搬过来", "Converted .rp files and preview images will be saved here; existing outputs will move here too")
        panel.prompt = T("存到这里", "Save Here")
        panel.nameFieldLabel = T("文件夹名：", "Folder name:")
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
        if selfTest {
            diag("[selftest] page loaded, start in 2s")
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { self.runSelfTest() }
        }
    }

    // WKWebView 默认不能弹文件选择框，必须由 UIKit/AppKit 侧提供
    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        // 面板是「选目录」还是「选文件」只认 WKOpenPanelParameters.allowsDirectories：
        //   true  → 目录选择（input[webkitdirectory]）
        //   false → 文件选择（一律可选文件）
        // __pickKind 只用来改写标题/提示/文件类型过滤；页面残留的 html-dir / proto-dir 绝不能把文件面板锁成「只能选文件夹」。
        webView.evaluateJavaScript("window.__pickKind || ''") { result, _ in
            let kind = (result as? String) ?? ""
            // AppKit 面板必须在主线程创建并展示；不对 evaluateJavaScript 回调所在线程作假设，统一切回主线程。
            DispatchQueue.main.async {
                let wv = webView
                let canPickDirectory = parameters.allowsDirectories
                let panel = NSOpenPanel()
                panel.allowsMultipleSelection = false
                panel.canChooseDirectories = canPickDirectory
                panel.canChooseFiles = !canPickDirectory
                panel.nameFieldLabel = T("文件名：", "File name:")

                if canPickDirectory {
                    // 目录选择：__pickKind 只决定文案，面板始终只能选文件夹
                    switch kind {
                    case "proto-dir":
                        panel.title = T("选一个原型文件夹", "Choose a prototype folder")
                        panel.message = T("选择包含 .rp / .zip 或 HTML 文件的文件夹，会先打包再上传", "Choose a folder containing .rp / .zip or HTML files; it will be zipped and uploaded")
                        panel.prompt = T("选择这个文件夹", "Choose This Folder")
                    case "html-dir":
                        // 「HTML 转原型」选择文件夹（input[webkitdirectory]）：只选目录，把整包 HTML/CSS/JS/图片等交给网页上传。
                        panel.title = T("选一个网页文件夹", "Choose a webpage folder")
                        panel.message = T("选择包含 HTML 和它引用的 CSS、JS、图片等资源的文件夹", "Choose a folder containing an HTML page and the CSS, JS and images it references")
                        panel.prompt = T("选择这个文件夹", "Choose This Folder")
                    default:
                        panel.title = T("选一个文件夹", "Choose a folder")
                        panel.message = T("选择一个文件夹", "Choose a folder")
                        panel.prompt = T("选择这个文件夹", "Choose This Folder")
                    }
                } else {
                    // 文件选择：kind 只决定标题/提示/类型过滤；无论 kind 是什么（含残留的 html-dir / proto-dir），都一定可以选文件
                    switch kind {
                    case "proto":
                        panel.title = T("选一个原型文件", "Choose a prototype file")
                        panel.message = T("选 .rp / .zip / .html / .htm，检查原型问题并对规范做比对", "Pick an .rp / .zip / .html / .htm file to check prototype issues and spec compliance")
                        panel.prompt = T("选择这个文件", "Choose This File")
                        if #available(macOS 11.0, *) {
                            var types: [UTType] = [.html, .zip]
                            if let rp = UTType(filenameExtension: "rp") { types.append(rp) }
                            panel.allowedContentTypes = types
                        } else {
                            panel.allowedFileTypes = ["rp", "zip", "html", "htm"]
                        }
                    case "spec":
                        panel.title = T("选一个规范文件", "Choose a spec file")
                        panel.message = T("选 HTML / Axure（.rp / .zip）或 .docx / .pdf / .md / .txt / .json，用于提炼或对比设计规范", "Pick HTML / Axure (.rp / .zip) or a .docx / .pdf / .md / .txt / .json document to extract or compare a design spec")
                        panel.prompt = T("选择这个文件", "Choose This File")
                        if #available(macOS 11.0, *) {
                            var types: [UTType] = [.html, .zip, .pdf, .json, .plainText]
                            if let docx = UTType(filenameExtension: "docx") { types.append(docx) }
                            if let md = UTType(filenameExtension: "md") { types.append(md) }
                            if let rp = UTType(filenameExtension: "rp") { types.append(rp) }
                            panel.allowedContentTypes = types
                        } else {
                            panel.allowedFileTypes = ["html", "htm", "rp", "zip", "docx", "pdf", "md", "txt", "json"]
                        }
                    default:
                        // 普通网页文件入口（含 kind 残留的 html-dir / proto-dir）：一律按网页文件处理并给网页类型过滤
                        panel.title = T("选一个网页文件", "Choose a webpage file")
                        panel.message = T("选 .html 或 .htm，转成能改的 Axure 原型", "Pick an .html or .htm file to turn into an editable Axure prototype")
                        panel.prompt = T("转换这个文件", "Convert This File")
                        if #available(macOS 11.0, *) {
                            panel.allowedContentTypes = [.html]
                        } else {
                            panel.allowedFileTypes = ["html", "htm"]
                        }
                    }
                }

                // 一定显示到最前：有可用主窗口时挂在窗口上作 sheet；否则先激活 App 再以 modal 面板显示。
                if let win = wv.window, win.isVisible, !win.isMiniaturized, win.attachedSheet == nil {
                    NSApp.activate(ignoringOtherApps: true)
                    win.makeKeyAndOrderFront(nil)
                    // completion 闭包持有 panel，用户操作期间不会被释放；completionHandler 在主线程回调
                    panel.beginSheetModal(for: win) { resp in
                        completionHandler(resp == .OK ? panel.urls : nil)
                    }
                } else {
                    NSApp.activate(ignoringOtherApps: true)
                    panel.makeKeyAndOrderFront(nil)
                    let resp = panel.runModal()
                    completionHandler(resp == .OK ? panel.urls : nil)
                }
            }
        }
    }

    // WKWebView 默认不弹 JS alert/confirm 且直接返回 false；没有这两个代理，
    // 页面里的删除确认、模式切换确认都会「点不动」。用原生 NSAlert 接管。
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: T("好", "OK"))
        if let win = webView.window {
            alert.beginSheetModal(for: win) { _ in completionHandler() }
        } else {
            alert.runModal()
            completionHandler()
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: T("确定", "OK"))
        alert.addButton(withTitle: T("取消", "Cancel"))
        if let win = webView.window {
            alert.beginSheetModal(for: win) { resp in completionHandler(resp == .alertFirstButtonReturn) }
        } else {
            completionHandler(alert.runModal() == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if isShuttingDown { return }
        let ns = error as NSError
        if ns.code == -1009 || ns.code == -1004 { // 断网 / 连接失败
            showError(T("连不上本地引擎", "Cannot reach the local engine"), T("错误 \(ns.code)：\(ns.localizedDescription)", "Error \(ns.code): \(ns.localizedDescription)"))
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
