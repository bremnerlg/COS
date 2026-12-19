import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "PanelModel.js" as Model

// COS without a terminal: type a request and press Enter. `cos-desktop ask` runs a plain desktop command at once
// (no model) and sends anything else to COS's model; the result or the reply is shown here.
// Summoned with `omarchy-shell shell summon cos.assistant` (COS's installer binds SUPER + ALT + A); a payload of
// {"text": "...", "send": true} asks right away (for scripts and voice).
// Commands run as argument lists, never through a shell; all output is shown as plain text.
Item {
  id: root

  property var shell: null
  property var manifest: null

  readonly property string home: Quickshell.env("HOME")
  readonly property string cosDesktop: home + "/.local/bin/cos-desktop"

  property bool opened: false
  property string phase: "input"          // input, working, result
  property string request: ""
  property string asked: ""
  property string resultText: ""
  property bool resultOk: true
  readonly property bool busy: phase === "working"
  property bool startPending: false
  readonly property string pluginId: (manifest && manifest.id) || "cos.assistant"
  readonly property real dimText: 0.58             // placeholder and "working" text
  readonly property real failedText: 0.8           // a result that did not work
  readonly property real hintText: 0.45            // the key hints
  readonly property int questionLines: 6          // Model.tail keeps a long question's end within these        // a request waiting for the previous process to finish stopping

  property color background: Commons.Color.menu.background
  property color foreground: Commons.Color.menu.text
  property color border: Commons.Color.menu.border
  property var borderSpec: Border.surfaceSpec("menu", "border", border, Math.max(1, Style.space(2)))
  property color scrim: Commons.Color.menu.scrim
  property int contentMargin: Style.spacing.panelPadding
  property int lineHeight: Math.max(Style.space(34), Style.font.title + Style.spacing.controlPaddingY * 2)
  property int cardWidth: Math.min(Style.space(560), panel.width - Style.gapsOut * 2)
  readonly property int bodyHeight: phase === "input" ? 0 : Math.min(body.implicitHeight + Style.space(12), panel.height * 0.6)
  readonly property int questionHeight: Math.max(lineHeight, question.implicitHeight + Style.space(8))
  property int cardHeight: Math.min(contentMargin * 2 + questionHeight + lineHeight + bodyHeight, panel.height - Style.gapsOut * 2)

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // payload: {"text": "...", "send": true} opens the panel with the words in the box, and sends them with send
  function open(payloadJson) {
    var payload = Model.payload(payloadJson)
    root.opened = true
    if (!root.busy) { root.phase = "input"; root.request = payload.text }
    Qt.callLater(function() { keyCatcher.forceActiveFocus() })
    if (payload.send && payload.text && !root.busy) root.submit()
  }

  function close() { root.opened = false }

  function stop() {
    root.startPending = false
    askProc.running = false
    if (sayProc.running) { sayProc.running = false; hushProc.running = true }
  }

  function dismiss() {
    root.stop()
    root.opened = false
    if (root.shell && typeof root.shell.hide === "function")
      root.shell.hide(root.pluginId)
  }

  function toggle() { if (root.opened) root.dismiss(); else root.open("{}") }

  function submit() {
    if (root.phase === "result") { root.stop(); root.phase = "input"; root.request = ""; return }
    var text = root.request.trim()
    if (!text) { root.dismiss(); return }
    root.asked = text
    root.phase = "working"
    askProc.command = [root.cosDesktop, "ask", text]
    // a process still stopping (the panel was just closed on a request) does not restart: start once it has
    if (askProc.running) { root.startPending = true; askProc.running = false } else askProc.running = true
  }

  function show(r) {
    root.resultText = r.text
    root.resultOk = r.ok
    root.phase = "result"
    if (r.text) { sayProc.command = [root.cosDesktop, "say", r.text]; sayProc.running = true }   // after it shows
  }

  Process {
    id: askProc
    stdout: StdioCollector { id: askOut; waitForEnd: true }
    onExited: function(exitCode) {
      if (root.startPending) { root.startPending = false; askProc.running = true; return }
      if (root.phase === "working") root.show(Model.answer(askOut.text, exitCode))
    }
  }

  Process { id: sayProc }                  // speaks the result (nothing when spoken replies are off)
  Process { id: hushProc; command: [root.cosDesktop, "hush"] }

  OverlayWindow {
    id: panel
    shown: root.opened
    WlrLayershell.namespace: "cos-assistant"

    Rectangle { anchors.fill: parent; color: root.scrim }

    MouseArea { anchors.fill: parent; onClicked: root.dismiss() }

    BorderSurface {
      id: card
      width: root.cardWidth
      height: root.cardHeight
      radius: Style.cornerRadius
      anchors.centerIn: parent
      color: root.background
      borderSpec: root.borderSpec
      padding: root.contentMargin

      MouseArea { anchors.fill: parent; onClicked: {} }

      Item {
        id: keyCatcher
        anchors.fill: parent
        focus: true

        Keys.priority: Keys.BeforeItem
        Keys.onPressed: function(event) {
          if (event.key === Qt.Key_Escape) {
            root.dismiss()
            event.accepted = true
          } else if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
            if (!root.busy) root.submit()
            event.accepted = true
          } else if (root.phase !== "input") {
            event.accepted = true
          } else if (Util.editsFilter(event, root.request)) {
            root.request = Util.editedFilter(event, root.request)
            event.accepted = true
          } else if (event.text && event.text.length === 1 && event.text.charCodeAt(0) >= 32 && event.text.charCodeAt(0) !== 127) {
            root.request = root.request + event.text
            event.accepted = true
          }
        }
      }

      Column {
        anchors.fill: parent
        anchors.topMargin: card.contentTopInset
        anchors.rightMargin: card.contentRightInset
        anchors.bottomMargin: card.contentBottomInset
        anchors.leftMargin: card.contentLeftInset
        spacing: 0

        Text {
          id: question                       // wraps: a long question stays readable while it is typed
          textFormat: Text.PlainText
          width: parent.width
          height: root.questionHeight
          verticalAlignment: Text.AlignVCenter
          wrapMode: Text.Wrap
          maximumLineCount: root.questionLines
          text: Model.tail(root.phase === "input" ? (root.request || strings.t("prompt")) : root.asked)
          color: root.foreground
          opacity: root.phase === "input" && !root.request ? root.dimText : 1
          font.family: Style.font.menuFamily
          font.pixelSize: Style.font.heading
          elide: Text.ElideRight
        }

        Flickable {
          width: parent.width
          height: root.bodyHeight
          visible: root.phase !== "input"
          clip: true
          contentHeight: body.implicitHeight
          boundsBehavior: Flickable.StopAtBounds

          Text {
            id: body
            textFormat: Text.PlainText
            width: parent.width
            wrapMode: Text.Wrap
            text: root.busy ? strings.t("working") : root.resultText
            color: root.foreground
            opacity: root.busy ? root.dimText : (root.resultOk ? 1 : root.failedText)
            font.family: Style.font.family
            font.pixelSize: Style.font.body
          }
        }

        Text {
          textFormat: Text.PlainText
          width: parent.width
          height: root.lineHeight
          verticalAlignment: Text.AlignVCenter
          text: strings.t(root.phase === "result" ? "hintResult" : "hint")
          color: root.foreground
          opacity: root.hintText
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }
      }
    }
  }
}
