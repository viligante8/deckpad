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

    WebEngineView {
        id: web
        anchors.fill: parent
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
            }
        }
        // A crashed renderer would otherwise leave a blank screen.
        onRenderProcessTerminated: retry.start()
        // A page (a game pack's link: a wiki, the trade site) opens in the browser view below.
        onNewWindowRequested: (request) => {
            request.openIn(browser)
            browserPane.visible = true
        }
    }

    // The browser view: pages a game pack opens, online through the Mac (deckhost's proxy over the
    // cable, see `deckpad screen`). Touches arrive as mouse events in Game Mode, so a script makes
    // finger drags scroll instead of selecting text.
    Rectangle {
        id: browserPane
        anchors.fill: parent
        visible: false
        color: "#101114"
        onVisibleChanged: if (!visible) browser.url = "about:blank"

        Rectangle {
            id: bar
            anchors { left: parent.left; right: parent.right; top: parent.top }
            height: 64
            color: "#1b1c20"
            Row {
                anchors { left: parent.left; verticalCenter: parent.verticalCenter; leftMargin: 10 }
                spacing: 10
                BarButton { label: "✕  Close"; onTapped: browserPane.visible = false }
                BarButton { label: "‹  Back"; active: browser.canGoBack; onTapped: browser.goBack() }
                BarButton { label: "↻"; onTapped: browser.reload() }
            }
            Text {
                anchors { verticalCenter: parent.verticalCenter; left: parent.left; right: parent.right; leftMargin: 420; rightMargin: 20 }
                text: browser.loading ? "Loading…  " + browser.url : browser.title
                color: "#c9c9c9"; font.pixelSize: 19; elide: Text.ElideRight
            }
        }
        WebEngineView {
            id: browser
            anchors { left: parent.left; right: parent.right; top: bar.bottom; bottom: parent.bottom }
            backgroundColor: "#ffffff"
            settings.focusOnNavigationEnabled: false
            onContextMenuRequested: (request) => { request.accepted = true }
            onNewWindowRequested: (request) => request.openIn(browser)
            Component.onCompleted: {
                const s = WebEngine.script()
                s.name = "deckpad-drag-scroll"
                s.injectionPoint = WebEngineScript.DocumentReady
                s.worldId = WebEngineScript.MainWorld
                s.runsOnSubFrames = true
                s.sourceCode = dragScroll
                browser.userScripts.insert(s)
            }
        }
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
