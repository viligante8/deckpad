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
