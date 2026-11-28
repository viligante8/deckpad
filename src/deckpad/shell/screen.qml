// DeckPad's screen app: a full-screen web view on the daemon's screen page.
// Run by `deckpad screen` with SteamOS's own qml6 runtime (Qt 6 + QtWebEngine ship with
// the OS), so nothing gets installed. The page URL is the last command-line argument.
import QtQuick
import QtQuick.Window
import QtWebEngine

Window {
    id: win
    title: "DeckPad"
    color: "#101114"
    visible: true
    visibility: Window.FullScreen
    width: 1280
    height: 800

    readonly property string target: {
        const args = Qt.application.arguments
        const last = args[args.length - 1]
        return last.startsWith("http") ? last : "http://127.0.0.1:8765/screen.html"
    }
    // The browser view's Sites page (deckhost's, on the Mac): `deckpad screen` passes --sites=URL.
    readonly property string sites: {
        const a = Qt.application.arguments.find((x) => x.startsWith("--sites="))
        return a ? a.slice(8) : ""
    }

    readonly property string hub: sites.replace(/\/sites$/, "")

    // Whether this window is in front (Steam's menu over it, another game, or quitting puts it behind):
    // the page tells the daemon, which only sends input to the host while it is (unless set to always).
    function reportActive() { web.runJavaScript("window.deckpadActive && window.deckpadActive(" + win.active + ")") }
    onActiveChanged: reportActive()

    // One profile kept on disk for both views, so a sign-in in the browser view (the trade site,
    // a forum) is still there next time. Qt's default profile forgets everything on exit.
    // (Qt 6.9+ prefers WebEngineProfilePrototype, but its instance() bound straight into a view
    // gives an off-the-record profile on SteamOS's Qt 6.11; this one keeps cookies, checked twice.)
    WebEngineProfile {
        id: deckProfile
        storageName: "deckpad"
        offTheRecord: false
        persistentCookiesPolicy: WebEngineProfile.ForcePersistentCookies
        httpCacheType: WebEngineProfile.DiskHttpCache
    }

    WebEngineView {
        id: web
        anchors.fill: parent
        profile: deckProfile
        url: win.target
        backgroundColor: "#101114"
        settings.showScrollBars: false
        settings.focusOnNavigationEnabled: false
        onContextMenuRequested: (request) => { request.accepted = true }
        onLoadingChanged: (info) => {
            if (info.status === WebEngineLoadingInfo.LoadFailedStatus) {
                waiting.visible = true
                retry.start()
            } else if (info.status === WebEngineLoadingInfo.LoadSucceededStatus) {
                waiting.visible = false
                win.reportActive()
            }
        }
        // A crashed renderer would otherwise leave a blank screen.
        onRenderProcessTerminated: retry.start()
        // A page (a game pack's link: a wiki, the trade site) opens in the browser view below: inside the
        // pack's own layout when the pack docks it (its Web tab), else full screen.
        onNewWindowRequested: (request) => {
            request.openIn(browser)
            if (win.dockable) web.runJavaScript("window.deckpadBrowserOpened && window.deckpadBrowserOpened()")
            else browserPane.full = true
        }
        // The screen page (and only it, from its own script) says where a pack docks the browser, where
        // a page sits inside one of its tabs (a panel), and what the trade agent should do.
        onJavaScriptConsoleMessage: (level, message, line, source) => {
            if (!source.startsWith(win.origin + "/")) return
            if (message.startsWith("deckpad:trade ")) { win.tradeCommand(message.slice(14)); return }
            if (message.startsWith("deckpad:lab ")) { win.labCommand(message.slice(12)); return }
            if (!message.startsWith("deckpad:browser ")) return
            let m = {}
            try { m = JSON.parse(message.slice(16)) } catch (e) { return }
            if (m.reset) { win.dockable = false; win.dock = null; win.panel = null; browserPane.full = false; browser.url = "about:blank"; panelView.url = "about:blank"; win.tradeCommand('{"op":"stopAll"}'); return }
            if (m.panel) {
                win.panel = m.show ? { x: m.x, y: m.y, w: m.w, h: m.h } : null
                // Only a new address loads: where you went inside the panel stays while it's hidden.
                if (m.show && /^https:\/\//.test(m.url || "") && m.url !== win.panelUrl) { win.panelUrl = m.url; panelView.url = m.url }
                return
            }
            win.dockable = true
            win.dock = m.show ? { x: m.x, y: m.y, w: m.w, h: m.h } : null
            if (win.dock && browserPane.full) browserPane.full = false
            if (win.dock && (browser.url.toString() === "" || browser.url.toString() === "about:blank") && win.sites) browser.url = win.sites
        }
    }

    readonly property string origin: target.replace(/^(https?:\/\/[^\/]+).*$/, "$1")
    property bool dockable: false  // the page on screen docks the browser (it said where, at least once)
    property var dock: null        // where, while its Web tab shows: {x, y, w, h}
    property var panel: null       // a page inside one of the pack's tabs (poelab in Tools → Lab): {x, y, w, h}
    property string panelUrl: ""   // the address the pack asked the panel for

    // Pages inside a pack's tab: a second view on the same profile, with a slim bar, over the area the
    // pack gives it. It keeps its page while its tab is hidden, like the Web tab's.
    Rectangle {
        id: panelPane
        x: win.panel ? win.panel.x : 0
        y: win.panel ? win.panel.y : 0
        width: win.panel ? win.panel.w : 0
        height: win.panel ? win.panel.h : 0
        visible: win.panel !== null
        radius: 14
        clip: true
        color: "#101114"
        Rectangle {
            id: panelBar
            anchors { left: parent.left; right: parent.right; top: parent.top }
            height: 56
            color: "#1b1c20"
            Row {
                id: panelButtons
                anchors { left: parent.left; verticalCenter: parent.verticalCenter; leftMargin: 8 }
                spacing: 8
                BarButton { label: "‹  Back"; height: 44; active: panelView.canGoBack; onTapped: panelView.goBack() }
                BarButton { label: "↻"; height: 44; onTapped: panelView.reload() }
                BarButton { label: "⌂"; height: 44; onTapped: panelView.url = win.panelUrl }
                BarButton { label: "📋  Paste"; height: 44; onTapped: win.pasteFromHub(panelView) }
            }
            Text {
                anchors { verticalCenter: parent.verticalCenter; left: panelButtons.right; right: parent.right; leftMargin: 14; rightMargin: 14 }
                text: pasteNote.text !== "" ? pasteNote.text : panelView.loading ? "Loading…  " + panelView.url : panelView.title
                color: "#c9c9c9"; font.pixelSize: 18; elide: Text.ElideRight
            }
        }
        WebEngineView {
            id: panelView
            anchors { left: parent.left; right: parent.right; top: panelBar.bottom; bottom: parent.bottom }
            profile: deckProfile
            backgroundColor: "#ffffff"
            settings.focusOnNavigationEnabled: false
            onContextMenuRequested: (request) => { request.accepted = true }
            onNewWindowRequested: (request) => request.openIn(panelView)
            Component.onCompleted: win.touchScripts(panelView)
        }
    }

    // The trade agent (tradeagent.js): live searches run inside a hidden page of the trade site, on the
    // browser view's profile, so they're signed in as you are there. The screen page sends commands
    // (deckpad:trade lines), and its events go back to the page every second or so.
    property bool tradeLoaded: false
    property var tradeQueue: []
    property bool tradeActive: false
    function tradeCommand(json) {
        let c = null
        try { c = JSON.parse(json) } catch (e) { return }
        if (!c || typeof c !== "object") return
        if (c.op === "live") tradeActive = true
        if (!tradeLoaded) {
            if (c.op !== "live") return
            tradeQueue.push(json)
            if (tradeView.url.toString() === "" || tradeView.url.toString() === "about:blank")
                tradeView.url = "https://www.pathofexile.com/" + (c.api === "trade2" ? "trade2" : "trade")
            return
        }
        tradeView.runJavaScript("window.dpTrade && window.dpTrade.cmd(" + json + ")")
    }
    WebEngineView {
        id: tradeView
        x: win.width; y: 0; width: 640; height: 400   // off screen: it only runs the agent
        profile: deckProfile
        settings.focusOnNavigationEnabled: false
        // The agent is in the page from DocumentReady on (main world: the site's own origin and cookies).
        Component.onCompleted: {
            const a = WebEngine.script()
            a.name = "deckpad-trade-agent"
            a.injectionPoint = WebEngineScript.DocumentReady
            a.worldId = WebEngineScript.MainWorld
            a.sourceUrl = Qt.resolvedUrl("tradeagent.js")
            tradeView.userScripts.insert(a)
        }
        onLoadingChanged: (info) => {
            if (info.status !== WebEngineLoadingInfo.LoadSucceededStatus) return
            win.tradeLoaded = true
            const q = win.tradeQueue
            win.tradeQueue = []
            for (const j of q) tradeView.runJavaScript("window.dpTrade && window.dpTrade.cmd(" + j + ")")
        }
        onRenderProcessTerminated: { win.tradeLoaded = false; tradeView.reload() }
    }
    Timer {
        interval: 800; repeat: true; running: win.tradeActive && win.tradeLoaded
        onTriggered: tradeView.runJavaScript("window.dpTrade ? window.dpTrade.drain() : null", (r) => {
            if (r) web.runJavaScript("window.deckpadTrade && window.deckpadTrade(" + r + ")")
        })
    }

    // The lab agent (labagent.js): the day's labyrinth layouts from poelab.com, read in an off-screen page
    // on the browser profile (poelab is behind a browser check that a page out of view doesn't pass, and a
    // program never does). poelab's menu gives each lab's notes page; each one gives its image. Results go
    // back to the screen page one lab at a time (window.deckpadLab), then {done: true}.
    property var labQueue: []
    property var labNotes: ({})
    property string labStep: ""    // "", "menu" (poelab's front page), "page" (a lab's notes)
    property bool labLoaded: false
    property int labWait: 0
    function labCommand(json) {
        let c = null
        try { c = JSON.parse(json) } catch (e) { return }
        if (!c || c.op !== "fetch" || !Array.isArray(c.labs) || labStep !== "") return
        labQueue = c.labs.filter((l) => ["normal", "cruel", "merciless", "uber"].indexOf(l) >= 0)
        if (!labQueue.length) return
        labNotes = {}
        labGo("menu", "https://www.poelab.com/")
    }
    function labGo(step, url) { labStep = step; labWait = 0; labLoaded = false; labView.url = url }
    function labSend(json) { web.runJavaScript("window.deckpadLab && window.deckpadLab(" + json + ")") }
    function labNext() {
        if (!labQueue.length) { labStep = ""; labView.url = "about:blank"; labSend('{"done":true}'); return }
        const lab = labQueue[0]
        if (!labNotes[lab]) { labSend(JSON.stringify({ lab: lab, error: "poelab's menu has no " + lab + " notes" })); labQueue = labQueue.slice(1); labNext(); return }
        labGo("page", labNotes[lab])
    }
    function labFail(error) {
        labSend(JSON.stringify({ lab: labQueue[0] || null, error: error }))
        labQueue = []
        labNext()
    }
    WebEngineView {
        id: labView
        x: win.width; y: 0; width: 1280; height: 800   // off screen, but rendering (in a hidden view poelab's check stalled)
        profile: deckProfile
        settings.focusOnNavigationEnabled: false
        Component.onCompleted: {
            const a = WebEngine.script()
            a.name = "deckpad-lab-agent"
            a.injectionPoint = WebEngineScript.DocumentReady
            a.worldId = WebEngineScript.MainWorld
            a.sourceUrl = Qt.resolvedUrl("labagent.js")
            labView.userScripts.insert(a)
        }
        onLoadingChanged: (info) => {
            if (info.status === WebEngineLoadingInfo.LoadStartedStatus) win.labLoaded = false
            else if (info.status === WebEngineLoadingInfo.LoadSucceededStatus) win.labLoaded = true
            else if (info.status === WebEngineLoadingInfo.LoadFailedStatus && win.labStep !== "" && info.url.toString() !== "about:blank")
                win.labFail("poelab didn't load (" + info.errorString + ")")
        }
    }
    Timer {
        interval: 1000; repeat: true; running: win.labStep !== ""
        onTriggered: {
            win.labWait += 1
            if (win.labWait > 45) { win.labFail(win.labStep === "menu" ? "check" : "timeout"); return }
            if (!win.labLoaded) return
            labView.runJavaScript("window.dpLab ? [dpLab.state(), dpLab.result()] : null", (r) => {
                if (!r || win.labStep === "") return
                let s = {}
                try { s = JSON.parse(r[0]) } catch (e) { return }
                if (win.labStep === "menu") {
                    if (Object.keys(s.notes).length) { win.labNotes = s.notes; win.labNext() }
                    else if (win.labWait > 20) win.labFail(s.check ? "check" : "poelab's menu has no daily notes")
                    return
                }
                const lab = win.labQueue[0]
                if (r[1]) { win.labSend(r[1]); win.labQueue = win.labQueue.slice(1); win.labNext(); return }
                if (s.error) { win.labSend(JSON.stringify({ lab: lab, error: s.error })); win.labQueue = win.labQueue.slice(1); win.labNext(); return }
                if (!s.check && !s.busy) labView.runJavaScript("window.dpLab.grab(" + JSON.stringify(lab) + ")")
            })
        }
    }

    // The browser view: pages a game pack opens and the Sites page's bookmarks, online through the
    // Mac (deckhost's proxy over the cable, see `deckpad screen`). Touches arrive as mouse events in
    // Game Mode, so a script makes finger drags scroll instead of selecting text, and another one
    // brings up a finger keyboard for text fields.
    Rectangle {
        id: browserPane
        property bool full: false   // full screen, for pages that don't dock it
        x: win.dock && !full ? win.dock.x : 0
        y: win.dock && !full ? win.dock.y : 0
        width: win.dock && !full ? win.dock.w : win.width
        height: win.dock && !full ? win.dock.h : win.height
        visible: full || win.dock !== null
        radius: win.dock && !full ? 14 : 0
        clip: true
        color: "#101114"

        Rectangle {
            id: bar
            anchors { left: parent.left; right: parent.right; top: parent.top }
            height: 64
            color: "#1b1c20"
            Row {
                id: barButtons
                anchors { left: parent.left; verticalCenter: parent.verticalCenter; leftMargin: 10 }
                spacing: 10
                // Docked, the pack's own tabs take you away (and back to this page); full screen, Close does.
                BarButton { label: "✕  Close"; visible: browserPane.full; onTapped: { browserPane.full = false; browser.url = "about:blank" } }
                BarButton { label: "‹  Back"; active: browser.canGoBack; onTapped: browser.goBack() }
                BarButton { label: "↻"; onTapped: browser.reload() }
                BarButton { label: "★  Sites"; visible: win.sites !== ""; onTapped: browser.url = win.sites }
                BarButton { label: "📋  Paste"; visible: win.sites !== ""; onTapped: win.pasteFromHub(browser) }
            }
            Text {
                anchors { verticalCenter: parent.verticalCenter; left: barButtons.right; right: parent.right; leftMargin: 16; rightMargin: 16 }
                text: pasteNote.text !== "" ? pasteNote.text : browser.loading ? "Loading…  " + browser.url : browser.title
                color: "#c9c9c9"; font.pixelSize: 19; elide: Text.ElideRight
            }
        }
        WebEngineView {
            id: browser
            anchors { left: parent.left; right: parent.right; top: bar.bottom; bottom: parent.bottom }
            profile: deckProfile
            backgroundColor: "#ffffff"
            settings.focusOnNavigationEnabled: false
            onContextMenuRequested: (request) => { request.accepted = true }
            onNewWindowRequested: (request) => request.openIn(browser)
            // Path of Exile sign-in (deckhost's ggg.go): GGG sends the browser back to the OAuth app's
            // redirect address with a code. Ours carries a state starting "dp1.": catch it here and hand
            // it to the hub, so the code never leaves the Deck for that site.
            onNavigationRequested: (request) => {
                const u = request.url.toString()
                const q = u.indexOf("?")
                if (q < 0 || !win.sites || u.startsWith(win.hub)) return
                const params = u.slice(q + 1)
                if (!/(^|&)state=dp1\./.test(params) || !/(^|&)(code|error)=/.test(params)) return
                request.reject()
                Qt.callLater(() => { browser.url = win.hub + "/ggg/callback?" + params })
            }
            Component.onCompleted: win.touchScripts(browser)
        }
    }

    // Finger drags scroll, and a finger keyboard comes up for the page's text fields (sign-in forms,
    // search boxes): for the browser view and the panels.
    function touchScripts(view) {
        const s = WebEngine.script()
        s.name = "deckpad-drag-scroll"
        s.injectionPoint = WebEngineScript.DocumentReady
        s.worldId = WebEngineScript.MainWorld
        s.runsOnSubFrames = true
        s.sourceCode = dragScroll
        view.userScripts.insert(s)
        const k = WebEngine.script()
        k.name = "deckpad-touch-keys"
        k.injectionPoint = WebEngineScript.DocumentReady
        k.worldId = WebEngineScript.MainWorld
        k.sourceUrl = Qt.resolvedUrl("touchkeys.js")
        view.userScripts.insert(k)
    }

    // Paste: the text on the Mac's clipboard (deckhost's /deck/clipboard) into the page's focused field,
    // for a password copied in a password manager on the Mac, or on a phone through Universal Clipboard.
    // Only this bar's button asks for it, and the insert runs in an isolated world the page can't touch.
    QtObject { id: pasteNote; property string text: "" }
    Timer { id: pasteNoteClear; interval: 4000; onTriggered: pasteNote.text = "" }
    function note(t) { pasteNote.text = t; pasteNoteClear.restart() }
    readonly property string insertText: "(function (text) {
        var t = document.activeElement;
        while (t && t.shadowRoot && t.shadowRoot.activeElement) t = t.shadowRoot.activeElement;
        if (!t) return false;
        if (t.isContentEditable) { document.execCommand('insertText', false, text); return true; }
        if (!(t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) || t.readOnly || t.disabled) return false;
        var proto = t instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var set = Object.getOwnPropertyDescriptor(proto, 'value').set;
        var s = t.value.length, e = s;
        try { if (t.selectionStart !== null) { s = t.selectionStart; e = t.selectionEnd; } } catch (x) {}
        set.call(t, t.value.slice(0, s) + text + t.value.slice(e));
        t.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
        t.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    })"
    function pasteFromHub(view) {
        const x = new XMLHttpRequest()
        x.open("POST", win.hub + "/deck/clipboard")
        x.onreadystatechange = () => {
            if (x.readyState !== XMLHttpRequest.DONE) return
            let r = {}
            try { r = JSON.parse(x.responseText) } catch (e) {}
            if (x.status !== 200) { note(r.error || "The Mac isn't reachable over the cable"); return }
            if (!r.text) { note("The clipboard on " + r.host + " is empty: copy the password first"); return }
            view.runJavaScript(insertText + "(" + JSON.stringify(r.text) + ")", WebEngineScript.ApplicationWorld,
                (ok) => note(ok ? "Pasted from " + r.host : "Tap a text field first, then Paste"))
        }
        x.send()
    }

    readonly property string dragScroll: "(() => {
        const st = document.createElement('style');
        st.textContent = '*, *::before, *::after { cursor: none !important; }';
        (document.head || document.documentElement).append(st);
        let d = null;
        const scroller = (el) => {
            for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
                const s = getComputedStyle(n);
                if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) return n;
            }
            return document.scrollingElement;
        };
        addEventListener('mousedown', (e) => { if (e.button === 0 && !e.target.closest('input,textarea,select')) d = { el: scroller(e.target), x: e.clientX, y: e.clientY, top: 0, left: 0, moved: false }; if (d) { d.top = d.el.scrollTop; d.left = d.el.scrollLeft; } }, true);
        addEventListener('mousemove', (e) => {
            if (!d || !(e.buttons & 1)) return;
            const dx = e.clientX - d.x, dy = e.clientY - d.y;
            if (!d.moved && Math.hypot(dx, dy) < 8) return;
            d.moved = true; e.preventDefault(); getSelection()?.removeAllRanges();
            d.el.scrollTop = d.top - dy; d.el.scrollLeft = d.left - dx;
        }, true);
        addEventListener('click', (e) => { if (d && d.moved) { e.preventDefault(); e.stopPropagation(); } d = null; }, true);
        addEventListener('dragstart', (e) => { if (d) e.preventDefault(); }, true);
    })();"

    component BarButton: Rectangle {
        property string label
        property bool active: true
        signal tapped()
        width: Math.max(96, txt.implicitWidth + 36); height: 48; radius: 10
        color: area.pressed ? "#3a3b42" : "#2a2b31"
        opacity: active ? 1 : 0.35
        Text { id: txt; anchors.centerIn: parent; text: parent.label; color: "#efefef"; font.pixelSize: 20; font.weight: Font.DemiBold }
        MouseArea { id: area; anchors.fill: parent; enabled: parent.active; onClicked: parent.tapped() }
    }

    Rectangle {
        id: waiting
        anchors.fill: parent
        color: "#101114"
        visible: true
        Column {
            anchors.centerIn: parent
            spacing: 12
            Text { anchors.horizontalCenter: parent.horizontalCenter; text: "DeckPad"; color: "#efefef"; font.pixelSize: 40; font.weight: Font.DemiBold }
            Text { anchors.horizontalCenter: parent.horizontalCenter; text: "Waiting for the daemon at " + win.target; color: "#9c9c9c"; font.pixelSize: 18 }
        }
    }

    Timer { id: retry; interval: 1000; onTriggered: web.reload() }

    // Desktop-mode testing: Ctrl+Q quits. In Game Mode, quit from the Steam menu.
    Shortcut { sequence: "Ctrl+Q"; onActivated: Qt.quit() }
}
