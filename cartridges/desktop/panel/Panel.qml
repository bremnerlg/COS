import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "PanelModel.js" as Model

// COS without a terminal: type a request and press Enter. `cos-desktop ask --stream` runs a plain desktop command at
// once (no model) and sends anything else to COS's model through one warm conversation (cos-chat), so a follow-up
// keeps its context; the reply appears as it is written, under the last few exchanges.
// Summoned with `omarchy-shell shell summon cos.assistant` (COS's installer binds SUPER + ALT + A); a payload of
// {"text": "...", "send": true} asks right away (for scripts and voice). SUPER + ALT + E and SUPER + ALT + R run
// `cos-desktop grab`, which summons it with {"attach": FILE, "attachName": "selection" | "screen"}: the selected
// text, or the text read off a screen region, goes with the next question as data.
// Keys: Enter sends, Esc stops an answer (or closes), Ctrl+N starts a new conversation, Ctrl+C copies the answer,
// Ctrl+T continues the conversation in a terminal, Ctrl+B researches the question in the background (cos-job);
// a confirmation COS asks for (flashing a board) is answered with Y or N.
// Commands run as argument lists, never through a shell; all output is shown as plain text.
Item {
  id: root

  property var shell: null
  property var manifest: null

  readonly property string home: Quickshell.env("HOME")
  readonly property string runDir: (Quickshell.env("XDG_RUNTIME_DIR") || "") ? Quickshell.env("XDG_RUNTIME_DIR") + "/cos" : ""
  readonly property string cosDesktop: home + "/.local/bin/cos-desktop"
  readonly property string cos: home + "/.local/bin/cos"
  readonly property string cosJob: home + "/.local/bin/cos-job"

  property bool opened: false
  property string phase: "input"          // input, working, result
  property string request: ""
  property string asked: ""
  property string attach: ""              // a grab file sent with the next question
  property string attachName: ""
  property string streamText: ""          // the answer so far, while it is written
  property string toolNote: ""            // the tool COS is using
  property var confirmation: null         // {id, title, message} while COS waits for a yes or no
  property var history: []                // the earlier exchanges shown above the current one
  property string session: ""             // the conversation's file, for Ctrl+T
  property bool rateable: false           // the result shown is an answer from COS's conversation (Ctrl+G / Ctrl+X)
  property string note: ""                // a one-line notice under the answer (copied, stopped)
  property bool gotFinal: false
  property string resultText: ""
  property bool resultOk: true
  readonly property bool busy: phase === "working"
  property bool startPending: false       // a request waiting for the previous process to finish stopping
  readonly property string pluginId: (manifest && manifest.id) || "cos.assistant"
  readonly property real dimText: 0.58             // placeholder, earlier exchanges and "working" text
  readonly property real failedText: 0.8           // a result that did not work
  readonly property real hintText: 0.45            // the key hints
  readonly property int questionLines: 6           // Model.tail keeps a long question's end within these

  property color background: Commons.Color.menu.background
  property color foreground: Commons.Color.menu.text
  property color border: Commons.Color.menu.border
  property var borderSpec: Border.surfaceSpec("menu", "border", border, Math.max(1, Style.space(2)))
  property color scrim: Commons.Color.menu.scrim
  property int contentMargin: Style.spacing.panelPadding
  property int lineHeight: Math.max(Style.space(34), Style.font.title + Style.spacing.controlPaddingY * 2)
  property int cardWidth: Math.min(Style.space(640), panel.width - Style.gapsOut * 2)
  readonly property bool showBody: phase !== "input" || history.length > 0 || confirmation !== null
  readonly property int bodyHeight: showBody ? Math.min(body.implicitHeight + Style.space(12), panel.height * 0.6) : 0
  readonly property int questionHeight: Math.max(lineHeight, question.implicitHeight + Style.space(8))
  readonly property int attachHeight: root.attach ? attachLine.implicitHeight + Style.space(4) : 0
  property int cardHeight: Math.min(contentMargin * 2 + questionHeight + attachHeight + lineHeight + bodyHeight, panel.height - Style.gapsOut * 2)

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // payload: {"text": "...", "send": true, "attach": FILE, "attachName": NAME} opens the panel with the words in the
  // box and the attachment ready, and sends them with send
  function open(payloadJson) {
    var payload = Model.payload(payloadJson, root.runDir)
    root.opened = true
    if (!root.busy) {
      root.phase = "input"; root.request = payload.text; root.note = ""; root.rateable = false
      root.attach = payload.attach || ""
      root.attachName = payload.attach ? payload.attachName : ""
    }
    Qt.callLater(function() { keyCatcher.forceActiveFocus() })
    if (payload.send && (payload.text || root.attach) && !root.busy) root.submit()
  }

  function close() { root.opened = false }

  function stopSpeaking() { if (sayProc.running) { sayProc.running = false; hushProc.running = true } }

  function dismiss() {
    if (root.busy) root.abort()
    root.stopSpeaking()
    root.attach = ""; root.attachName = ""
    root.opened = false
    if (root.shell && typeof root.shell.hide === "function")
      root.shell.hide(root.pluginId)
  }

  function toggle() { if (root.opened) root.dismiss(); else root.open("{}") }

  // Esc while COS works: the answer so far stays, marked as stopped
  function abort() {
    root.startPending = false
    root.confirmation = null
    run([root.cosDesktop, "abort"])
    askProc.running = false
    root.resultText = root.streamText
    root.resultOk = true
    root.note = strings.t("stopped")
    root.phase = "result"
  }

  function submit() {
    if (root.phase === "result") { root.stopSpeaking(); root.phase = "input"; root.request = ""; root.note = ""; root.rateable = false; return }
    var text = root.request.trim()
    if (!text && !root.attach) { root.dismiss(); return }
    root.asked = text || strings.t(root.attachName === "screen" ? "explainScreen" : "explainSelection")
    root.streamText = ""; root.toolNote = ""; root.note = ""; root.gotFinal = false; root.confirmation = null
    root.rateable = false
    root.phase = "working"
    var cmd = [root.cosDesktop, "ask", "--stream"]
    if (root.attach) cmd = cmd.concat(["--attach", root.attach, "--attach-name", root.attachName])
    if (text) cmd.push(text)
    root.attach = ""; root.attachName = ""                    // an attachment goes with one question
    askProc.command = cmd
    // a process still stopping (the panel was just closed on a request) does not restart: start once it has
    if (askProc.running) { root.startPending = true; askProc.running = false } else askProc.running = true
  }

  function onLine(line) {
    var r = Model.streamLine(line)
    if (r.kind === "delta") root.streamText = Model.grow(root.streamText, r.text)
    else if (r.kind === "tool") root.toolNote = r.name
    else if (r.kind === "confirm") root.confirmation = { id: r.id, title: r.title, message: r.message }
    else if (r.kind === "notice") root.note = r.text
    else if (r.kind === "final") {
      root.gotFinal = true; root.session = r.session || ""; root.rateable = root.session !== ""; root.show(r)
    }
  }

  function show(r) {
    root.resultText = r.text
    root.resultOk = r.ok
    root.confirmation = null
    root.phase = "result"
    if (r.ok) root.history = Model.remember(root.history, root.asked, r.text)
    if (r.text) { sayProc.command = [root.cosDesktop, "say", r.text]; sayProc.running = true }   // after it shows
  }

  function answerConfirmation(yes) {
    if (!root.confirmation) return
    run([root.cosDesktop, "reply", root.confirmation.id, yes ? "yes" : "no"])
    root.confirmation = null
  }

  function newConversation() {
    if (root.busy) root.abort()
    root.stopSpeaking()
    run([root.cosDesktop, "new"])
    root.history = []; root.session = ""; root.request = ""; root.resultText = ""; root.note = ""
    root.rateable = false
    root.phase = "input"
  }

  function copyAnswer() {
    if (!root.resultText) return
    run(["wl-copy", "--", root.resultText])
    root.note = strings.t("copied")
  }

  // Ctrl+G / Ctrl+X: the answer was good or not, recorded in the conversation it came from (cos-train learns from it);
  // only an answer from COS's conversation can be rated, not a desktop command's result, and the note says whether
  // the conversation noted it
  function rate(good) {
    if (root.phase !== "result" || !root.rateable || root.busy || rateProc.running) return
    rateProc.good = good; rateProc.out = ""
    rateProc.command = [root.cosDesktop, "feedback", good ? "good" : "bad"]
    rateProc.running = true
  }

  // the conversation moves to a terminal: cos-chat starts a new one, so only the terminal writes to its file
  function continueInTerminal() {
    if (!root.session || root.busy) return
    run([root.cosDesktop, "new"])
    run(["omarchy-launch-terminal", "--dir=" + root.home, "--", root.cos, "--session", root.session])
    root.history = []; root.session = ""
    root.dismiss()
  }

  function researchInBackground() {
    var text = root.request.trim()
    if (!text || root.busy) return
    run([root.cosJob, "add", text])
    root.asked = text; root.request = ""
    root.resultText = strings.t("queued"); root.resultOk = true; root.note = ""
    root.session = ""; root.rateable = false
    root.phase = "result"
  }

  // a short command whose output is not needed; each runs in its own process
  function run(argv) { runner.createObject(root, { command: argv, running: true }) }

  Component {
    id: runner
    Process { onExited: destroy() }
  }

  Process {
    id: askProc
    stdout: SplitParser { onRead: function(line) { if (root.phase === "working") root.onLine(line) } }
    onExited: function(exitCode) {
      if (root.startPending) { root.startPending = false; askProc.running = true; return }
      if (root.phase === "working" && !root.gotFinal) root.show(Model.answer("", exitCode))
    }
  }

  Process {
    id: rateProc                           // cos-desktop feedback: its JSON result says whether the rating was noted
    property bool good: true
    property string out: ""
    stdout: SplitParser { onRead: function(line) { rateProc.out = line } }
    onExited: function(exitCode) {
      if (root.phase !== "result") return                       // a new question was asked meanwhile
      var a = Model.answer(rateProc.out, exitCode)
      root.note = a.ok ? strings.t(rateProc.good ? "ratedGood" : "ratedBad") : strings.t("notRated").arg(a.text)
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
          var ctrl = (event.modifiers & Qt.ControlModifier) !== 0
          var printable = event.text && event.text.length === 1 && event.text.charCodeAt(0) >= 32 && event.text.charCodeAt(0) !== 127
          event.accepted = true
          if (root.confirmation) {
            if (event.key === Qt.Key_Y) root.answerConfirmation(true)
            else if (event.key === Qt.Key_N || event.key === Qt.Key_Escape) root.answerConfirmation(false)
          } else if (event.key === Qt.Key_Escape) {
            if (root.busy) root.abort(); else root.dismiss()
          } else if (ctrl && event.key === Qt.Key_N) {
            root.newConversation()
          } else if (ctrl && event.key === Qt.Key_C) {
            root.copyAnswer()
          } else if (ctrl && event.key === Qt.Key_T) {
            root.continueInTerminal()
          } else if (ctrl && (event.key === Qt.Key_G || event.key === Qt.Key_X)) {
            root.rate(event.key === Qt.Key_G)
          } else if (ctrl && event.key === Qt.Key_B) {
            if (root.phase === "input") root.researchInBackground()
          } else if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
            if (!root.busy) root.submit()
          } else if (root.phase === "result" && printable && !ctrl) {
            root.stopSpeaking(); root.phase = "input"; root.note = ""; root.rateable = false; root.request = event.text   // a follow-up
          } else if (root.phase !== "input") {
            // nothing to edit while COS works or an answer shows
          } else if (Util.editsFilter(event, root.request)) {
            root.request = Util.editedFilter(event, root.request)
          } else if (printable) {
            root.request = root.request + event.text
          } else {
            event.accepted = false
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
          text: Model.tail(root.phase === "input" ? (root.request || strings.t(root.attach ? "promptAttached" : "prompt")) : root.asked)
          color: root.foreground
          opacity: root.phase === "input" && !root.request ? root.dimText : 1
          font.family: Style.font.menuFamily
          font.pixelSize: Style.font.heading
          elide: Text.ElideRight
        }

        Text {
          id: attachLine
          visible: root.attach !== ""
          textFormat: Text.PlainText
          width: parent.width
          height: root.attachHeight
          text: strings.t(root.attachName === "screen" ? "attachedScreen" : "attachedSelection")
          color: root.foreground
          opacity: root.dimText
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }

        Flickable {
          id: scroller
          width: parent.width
          height: root.bodyHeight
          visible: root.showBody
          clip: true
          contentHeight: body.implicitHeight
          boundsBehavior: Flickable.StopAtBounds
          // the newest text stays in view as it streams in
          onContentHeightChanged: if (root.busy) contentY = Math.max(0, contentHeight - height)

          Column {
            id: body
            width: parent.width
            spacing: Style.space(8)

            Text {
              visible: root.history.length > 0 && root.phase === "input" || root.history.length > (root.phase === "result" ? 1 : 0)
              textFormat: Text.PlainText
              width: parent.width
              wrapMode: Text.Wrap
              // in the result phase the newest exchange is the answer below, so it is not repeated here
              text: Model.earlier(root.phase === "result" ? root.history.slice(0, -1) : root.history)
              color: root.foreground
              opacity: root.dimText
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall
            }

            Text {
              visible: root.phase !== "input"
              textFormat: Text.PlainText
              width: parent.width
              wrapMode: Text.Wrap
              text: root.busy ? (root.streamText || strings.t("working")) : root.resultText
              color: root.foreground
              opacity: root.busy && !root.streamText ? root.dimText : (root.busy || root.resultOk ? 1 : root.failedText)
              font.family: Style.font.family
              font.pixelSize: Style.font.body
            }

            Text {
              visible: root.confirmation !== null
              textFormat: Text.PlainText
              width: parent.width
              wrapMode: Text.Wrap
              text: root.confirmation ? root.confirmation.title + "\n" + root.confirmation.message : ""
              color: root.foreground
              font.family: Style.font.family
              font.pixelSize: Style.font.body
              font.bold: true
            }

            Text {
              visible: text !== ""
              textFormat: Text.PlainText
              width: parent.width
              wrapMode: Text.Wrap
              text: root.note || (root.busy && root.toolNote ? strings.t("usingTool").arg(root.toolNote) : "")
              color: root.foreground
              opacity: root.dimText
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall
            }
          }
        }

        Text {
          textFormat: Text.PlainText
          width: parent.width
          height: root.lineHeight
          verticalAlignment: Text.AlignVCenter
          elide: Text.ElideRight
          text: strings.t(root.confirmation ? "hintConfirm" : root.busy ? "hintWorking"
                          : root.phase === "result" ? (root.session ? "hintResult" : "hintResultNoSession") : "hint")
          color: root.foreground
          opacity: root.hintText
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }
      }
    }
  }
}
