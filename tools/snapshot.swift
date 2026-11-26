// Render a URL in an offscreen WKWebView, report JS errors, save a PNG snapshot.
//   swiftc -O -o /tmp/snapshot tools/snapshot.swift
//   /tmp/snapshot 'http://localhost:8765/#raf' /tmp/page.png [width] [height] [wait-seconds] [js-expression]
// With a JS expression, its value (JSON) is printed too: what a test page leaves in a global, say.
// '#raf' swaps requestAnimationFrame for setTimeout, because WebKit pauses rAF offscreen.
import AppKit
import WebKit

let args = CommandLine.arguments
let url = URL(string: args[1])!
let out = args[2]
let width = args.count > 3 ? Double(args[3])! : 1440
let height = args.count > 4 ? Double(args[4])! : 1800
let wait = args.count > 5 ? Double(args[5])! : 4
let expr = args.count > 6 ? args[6] : "null"

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let hook = """
window.__errs = []; if (location.hash === "#raf") window.requestAnimationFrame = cb => setTimeout(() => cb(performance.now()), 16);
window.addEventListener('error', e => window.__errs.push('error: ' + e.message + ' @' + (e.filename||'') + ':' + e.lineno));
window.addEventListener('unhandledrejection', e => window.__errs.push('rejection: ' + (e.reason && e.reason.stack || e.reason)));
const ce = console.error; console.error = (...a) => { window.__errs.push('console: ' + a.join(' ')); ce(...a); };
"""
let cfg = WKWebViewConfiguration()
cfg.userContentController.addUserScript(WKUserScript(source: hook, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let frame = NSRect(x: 0, y: 0, width: width, height: height)
let web = WKWebView(frame: frame, configuration: cfg)
let win = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
win.contentView = web
win.orderBack(nil)
web.load(URLRequest(url: url))

var done = false
DispatchQueue.main.asyncAfter(deadline: .now() + wait) {
    web.evaluateJavaScript("JSON.stringify({errs: window.__errs, h: document.documentElement.scrollHeight, secure: window.isSecureContext, eval: (" + expr + ")})") { res, err in
        print("page:", res ?? "nil", err?.localizedDescription ?? "")
        let sc = WKSnapshotConfiguration()
        web.takeSnapshot(with: sc) { img, err in
            if let img = img, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
               let png = rep.representation(using: .png, properties: [:]) {
                try? png.write(to: URL(fileURLWithPath: out))
                print("saved", out)
            } else {
                print("snapshot failed", err?.localizedDescription ?? "")
            }
            done = true
        }
    }
}
while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
