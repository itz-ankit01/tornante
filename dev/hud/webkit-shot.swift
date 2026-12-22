// Renders a page in the system WebKit — the engine Safari uses — without opening Safari, and
// saves a screenshot. The HUD dev page is checked with it, since the automated captures are
// otherwise all taken in Chrome.
//
//   swiftc -swift-version 5 -O dev/hud/webkit-shot.swift -o /tmp/webkit-shot
//   /tmp/webkit-shot <url> <out.png> [--size 1600x900] [--settle 800] [--eval script.js] [--key KeyP ...]
//                    [--composited] [--compact]
//
// It waits for `window.__hudDev.ready`, presses the given keys (synthetic key-downs on the page),
// waits `--settle` milliseconds, runs the optional script (its JSON result is printed under
// "eval") and prints console errors and warnings under "log". The window is kept off screen and
// the page's data store is in memory only, so a run leaves nothing behind but the files it is asked
// to write.
//
// The screenshot is WebKit's own page snapshot. It paints the page in software, which leaves out
// the compositor's backdrop blur: panels come out un-blurred. Everything else — layout, type, SVG,
// canvases, masks — is what Safari shows.
//
// `--composited` asks the window server for the window as actually composited (blur included)
// instead. macOS only allows that to a terminal that already has screen-recording permission; the
// tool checks without prompting and falls back to the page snapshot, saying so under "capture".
import Cocoa
import WebKit

struct Options {
    var url: URL
    var out: String
    var width: CGFloat = 1600
    var height: CGFloat = 900
    var settleMs = 800
    var evalPath: String?
    var keys: [String] = []
    var composited = false
    var compact = false
}

func parseOptions() -> Options? {
    let args = Array(CommandLine.arguments.dropFirst())
    guard args.count >= 2, let url = URL(string: args[0]) else { return nil }
    var options = Options(url: url, out: args[1])
    var i = 2
    while i < args.count {
        let name = args[i]
        let value = i + 1 < args.count ? args[i + 1] : ""
        switch name {
        case "--size":
            let parts = value.split(separator: "x").compactMap { Double($0) }
            if parts.count == 2 {
                options.width = CGFloat(parts[0])
                options.height = CGFloat(parts[1])
            }
            i += 2
        case "--settle":
            options.settleMs = Int(value) ?? options.settleMs
            i += 2
        case "--eval":
            options.evalPath = value
            i += 2
        case "--key":
            options.keys.append(value)
            i += 2
        case "--composited":
            options.composited = true
            i += 1
        case "--compact":
            options.compact = true
            i += 1
        default:
            i += 1
        }
    }
    return options
}

final class Driver: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    let options: Options
    var webView: WKWebView!
    var window: NSWindow!
    var log: [String] = []
    var evalResult: Any = NSNull()
    var capture = "page snapshot"
    var deadline = Date().addingTimeInterval(45)

    init(options: Options) {
        self.options = options
    }

    func start() {
        let configuration = WKWebViewConfiguration()
        // nothing on disk: no cache, cookies or site data left in ~/Library by a run
        configuration.websiteDataStore = WKWebsiteDataStore.nonPersistent()
        let controller = WKUserContentController()
        controller.add(self, name: "log")
        let hook = """
        (function () {
          const send = (kind, args) => {
            try {
              window.webkit.messageHandlers.log.postMessage(kind + ': ' + Array.from(args).map((a) => (a && a.stack ? a.stack : String(a))).join(' '));
            } catch (error) {}
          };
          for (const kind of ['error', 'warn']) {
            const original = console[kind];
            console[kind] = function () {
              send(kind, arguments);
              return original.apply(console, arguments);
            };
          }
          window.addEventListener('error', (event) => send('pageerror', [event.message + ' @' + event.filename + ':' + event.lineno]));
          window.addEventListener('unhandledrejection', (event) => send('rejection', [event.reason]));
        })();
        """
        controller.addUserScript(WKUserScript(source: hook, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        configuration.userContentController = controller

        let frame = NSRect(x: 0, y: 0, width: options.width, height: options.height)
        webView = WKWebView(frame: frame, configuration: configuration)
        webView.navigationDelegate = self
        // An off-screen window counts as hidden, and a hidden page gets no animation frames: tell
        // WebKit not to look (a private switch, present on macOS; skipped where it is missing).
        if webView.responds(to: Selector(("_setWindowOcclusionDetectionEnabled:"))) {
            webView.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        }
        window = NSWindow(contentRect: NSRect(x: -30000, y: -30000, width: options.width, height: options.height), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.contentView = webView
        window.orderFrontRegardless()
        webView.load(URLRequest(url: options.url))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        log.append(String(describing: message.body))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        waitUntilReady()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(error: "navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(error: "navigation failed: \(error.localizedDescription)")
    }

    func waitUntilReady() {
        webView.evaluateJavaScript("!!(window.__hudDev && window.__hudDev.ready === true) || (!('__hudDev' in window) && document.readyState === 'complete' && performance.now() > 3000)") { result, _ in
            if (result as? Bool) == true {
                self.pressKeys(Array(self.options.keys))
            } else if Date() > self.deadline {
                self.finish(error: "the page never became ready (no animation frames?)")
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.waitUntilReady() }
            }
        }
    }

    func pressKeys(_ keys: [String]) {
        guard let code = keys.first else {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(options.settleMs)) { self.runEval() }
            return
        }
        // a key-down as the page sees one, aimed at the element in focus
        let key: String
        if code.hasPrefix("Key") {
            key = String(code.dropFirst(3)).lowercased()
        } else if code == "Space" {
            key = " "
        } else {
            key = code
        }
        let script = "(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { code: '\(code)', key: '\(key)', bubbles: true, cancelable: true }));"
        webView.evaluateJavaScript(script) { _, _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.pressKeys(Array(keys.dropFirst())) }
        }
    }

    func runEval() {
        guard let path = options.evalPath, let source = try? String(contentsOfFile: path, encoding: .utf8) else {
            snapshot()
            return
        }
        // the script is a function body; its return value comes back as JSON
        webView.evaluateJavaScript("JSON.stringify((function () { \(source) })())") { result, error in
            if let text = result as? String, let data = text.data(using: .utf8), let json = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
                self.evalResult = json
            } else if let error = error {
                self.log.append("eval failed: \(error.localizedDescription)")
            }
            self.snapshot()
        }
    }

    /// The window as the window server composites it, backdrop blur included. Nil when macOS will
    /// not allow it (never prompts: the permission is only checked) or the capture comes back empty.
    func compositedCapture() -> Data? {
        guard CGPreflightScreenCaptureAccess() else {
            capture = "page snapshot (no screen-recording permission for a composited capture)"
            return nil
        }
        // CGWindowListCreateImage is no longer in the SDK headers, but it is still in the library
        typealias CaptureFunction = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        guard let symbol = dlsym(dlopen(nil, RTLD_NOW), "CGWindowListCreateImage") else {
            capture = "page snapshot (the window server capture is not available)"
            return nil
        }
        let function = unsafeBitCast(symbol, to: CaptureFunction.self)
        // including-window (1 << 3), bounds-ignore-framing (1 << 0)
        guard let image = function(.null, 1 << 3, UInt32(window.windowNumber), 1 << 0)?.takeRetainedValue(), image.width > 8 else {
            capture = "page snapshot (the window server returned nothing)"
            return nil
        }
        let bitmap = NSBitmapImageRep(cgImage: image)
        capture = "composited \(image.width)x\(image.height)"
        return bitmap.representation(using: .png, properties: [:])
    }

    func snapshot() {
        if options.composited, let png = compositedCapture() {
            do {
                try png.write(to: URL(fileURLWithPath: options.out))
                finish(error: nil, pixels: capture)
            } catch {
                finish(error: "could not write \(options.out): \(error.localizedDescription)")
            }
            return
        }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = NSRect(x: 0, y: 0, width: options.width, height: options.height)
        configuration.afterScreenUpdates = true
        webView.takeSnapshot(with: configuration) { image, error in
            guard let image = image, let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff), let png = bitmap.representation(using: .png, properties: [:]) else {
                self.finish(error: "snapshot failed: \(error?.localizedDescription ?? "no image")")
                return
            }
            do {
                try png.write(to: URL(fileURLWithPath: self.options.out))
                self.finish(error: nil, pixels: "\(bitmap.pixelsWide)x\(bitmap.pixelsHigh)")
            } catch {
                self.finish(error: "could not write \(self.options.out): \(error.localizedDescription)")
            }
        }
    }

    func finish(error: String?, pixels: String = "") {
        var report: [String: Any] = ["url": options.url.absoluteString, "out": options.out, "pixels": pixels, "capture": capture, "log": log, "eval": evalResult]
        if let error = error { report["error"] = error }
        // --compact: one line with no spaces, easy to test with grep
        let style: JSONSerialization.WritingOptions = options.compact ? [.sortedKeys, .withoutEscapingSlashes] : [.prettyPrinted, .sortedKeys]
        if let data = try? JSONSerialization.data(withJSONObject: report, options: style), let text = String(data: data, encoding: .utf8) {
            print(text)
        }
        exit(error == nil ? 0 : 1)
    }
}

guard let options = parseOptions() else {
    FileHandle.standardError.write("usage: webkit-shot <url> <out.png> [--size 1600x900] [--settle 800] [--eval script.js] [--key KeyP ...]\n".data(using: .utf8)!)
    exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory) // no Dock icon, no menu bar, never comes to the front
let driver = Driver(options: options)
driver.start()
app.run()
