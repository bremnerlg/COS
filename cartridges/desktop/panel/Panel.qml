import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "PanelModel.js" as Model
import "PanelKeys.js" as Edit
import "PanelOptions.js" as Opt

// COS without a terminal: type a request and press Enter. `cos-desktop ask --stream` runs a plain desktop command at
// once (no model) and sends anything else to COS's model through one warm conversation (cos-chat), so a follow-up
// keeps its context; the reply appears as it is written, under the last few exchanges.
// Summoned with `omarchy-shell shell summon cos.assistant` (COS's installer binds SUPER + ALT + A); a payload of
// {"text": "...", "send": true} asks right away (for scripts and voice). SUPER + ALT + E and SUPER + ALT + R run
// `cos-desktop grab`, which summons it with {"attach": FILE, "attachName": "selection" | "screen"}: the selected
// text, or the text read off a screen region, goes with the next question as data.
//
// It is laid out as COS's prompt in the terminal is: the question (edited with the same keys in the same key mode,
// Standard, Emacs or Vim: PanelKeys.js, imported as Edit), the Options bar under it (↓ reaches it; Alt+O opens
// Options from anywhere), and the Options menu with the same groups, settings and menu keys (PanelOptions.js, from `cos-desktop options`).
// The panel's own keys: Enter sends, Alt+Enter researches in the background (cos-job), Esc stops an answer (or
// closes), Alt+N (and Ctrl+N where the key mode leaves it free) starts a new conversation; on an answer, Ctrl+C
// copies it, Ctrl+T continues the conversation in a terminal, Ctrl+G and Ctrl+X rate it; a confirmation COS asks
// for (flashing a board) is answered with Y or N.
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
  property var ed: Edit.fresh([])         // the question being written: its lines, cursor, key mode state, history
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

  property var opts: null                 // COS's settings, as `cos-desktop options` gives them
  property var menu: null                 // the Options menu while it is open (PanelOptions.open)
  property var pendingOptions: null       // a change asked for while the last one still runs
  property bool barFocused: false         // the Options bar has the keyboard
  property int barIndex: 0
  property int menuTop: 0                 // the first row of the menu shown
  readonly property string keyMode: opts ? Opt.keyMode(opts) : "standard"
  readonly property var words: Opt.words(function(k) { return strings.t(k) })
  readonly property var barEntries: opts && Opt.barShown(opts) ? Opt.barEntries(opts, words) : []
  readonly property var menuView: menu && opts ? Opt.view(menu, opts, words) : null

  readonly property string pluginId: (manifest && manifest.id) || "cos.assistant"
  readonly property real dimText: 0.58             // placeholder, earlier exchanges and "working" text
  readonly property real failedText: 0.8           // a result that did not work
  readonly property real hintText: 0.45            // the key hints
  readonly property int questionLines: 6           // lines of a long question shown; it scrolls to the cursor

  property color background: Commons.Color.menu.background
  property color foreground: Commons.Color.menu.text
  property color border: Commons.Color.menu.border
  property color selectedBackground: Commons.Color.menu.selectedBackground
  property color selectedText: Commons.Color.menu.selectedText
  property var borderSpec: Border.surfaceSpec("menu", "border", border, Math.max(1, Style.space(2)))
  property color scrim: Commons.Color.menu.scrim
  property int contentMargin: Style.spacing.panelPadding
  property int lineHeight: Math.max(Style.space(34), Style.font.title + Style.spacing.controlPaddingY * 2)
  property int rowHeight: Math.max(Style.space(26), Style.font.body + Style.spacing.controlPaddingY * 2)
  property int cardWidth: Math.min(Style.space(640), panel.width - Style.gapsOut * 2)
  readonly property int menuRows: Math.max(Opt.MIN_ROWS, Math.floor(panel.height * 0.5 / rowHeight) - 3)
  readonly property bool showBody: !menu && (phase !== "input" || history.length > 0 || confirmation !== null)
  readonly property int bodyHeight: showBody ? Math.min(body.implicitHeight + Style.space(12), panel.height * 0.6) : 0
  readonly property int menuHeight: menu ? menuColumn.implicitHeight + Style.space(8) : 0
  readonly property int questionHeight: Math.max(lineHeight, Math.min(questionBox.contentHeight, questionLineHeight * questionLines) + Style.space(8))
  readonly property int questionLineHeight: Style.font.heading + Style.space(6)
  readonly property int attachHeight: root.attach ? attachLine.implicitHeight + Style.space(4) : 0
  readonly property int barHeight: barEntries.length ? rowHeight : 0
  property int cardHeight: Math.min(contentMargin * 2 + questionHeight + attachHeight + barHeight + lineHeight + bodyHeight + menuHeight,
                                    panel.height - Style.gapsOut * 2)

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // payload: {"text": "...", "send": true, "attach": FILE, "attachName": NAME} opens the panel with the words in the
  // box and the attachment ready, and sends them with send
  function open(payloadJson) {
    var payload = Model.payload(payloadJson, root.runDir)
    root.opened = true
    if (!root.busy) {
      root.phase = "input"; root.ed = Edit.withText(Edit.fresh(root.ed.history), payload.text); root.note = ""; root.rateable = false
      root.attach = payload.attach || ""
      root.attachName = payload.attach ? payload.attachName : ""
    }
    root.menu = null; root.barFocused = false
    root.refreshOptions([])
    Qt.callLater(function() { keyCatcher.forceActiveFocus() })
    if (payload.send && (payload.text || root.attach) && !root.busy) root.submit()
  }

  function close() { root.opened = false }

  function stopSpeaking() { if (sayProc.running) { sayProc.running = false; hushProc.running = true } }

  function dismiss() {
    if (root.busy) root.abort()
    root.stopSpeaking()
    root.attach = ""; root.attachName = ""
    root.menu = null; root.barFocused = false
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

  // the question box for a new question (the questions asked before stay for ↑)
  function newQuestion() {
    root.stopSpeaking(); root.phase = "input"; root.ed = Edit.fresh(root.ed.history); root.note = ""; root.rateable = false
  }

  function submit() {
    if (root.phase === "result") { root.newQuestion(); return }
    var text = Edit.text(root.ed).trim()
    if (!text && !root.attach) { root.dismiss(); return }
    root.asked = text || strings.t(root.attachName === "screen" ? "explainScreen" : "explainSelection")
    root.ed = Edit.asked(root.ed, text)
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
    root.history = []; root.session = ""; root.ed = Edit.fresh(root.ed.history); root.resultText = ""; root.note = ""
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
    var text = Edit.text(root.ed).trim()
    if (!text || root.busy) return
    run([root.cosJob, "add", text])
    root.asked = text; root.ed = Edit.asked(root.ed, text)
    root.resultText = strings.t("queued"); root.resultOk = true; root.note = ""
    root.session = ""; root.rateable = false
    root.phase = "result"
  }

  // ---- Options: the bar and the menu

  // the settings again, after a change (args: `cos-desktop options` set ID VALUE, reset IDS, assistant REF ...)
  function refreshOptions(args) {
    if (optionsProc.running) { root.pendingOptions = args; return }
    optionsProc.out = ""
    optionsProc.command = [root.cosDesktop, "options"].concat(args)
    optionsProc.running = true
  }

  // Options at a page: the panel's own, or COS in a terminal for a page only COS has
  function openOptions(page) {
    if (root.opts && root.opts.inCos.indexOf(page) >= 0) { root.openInCos(page); return }
    root.barFocused = false
    root.menu = Opt.open(page)
    root.menuTop = 0
    if (root.opts && !root.opts.used) root.refreshOptions(["used"])
  }

  // COS in a terminal, with Options open at a page (COS_OPTIONS_PAGE: the Hugging Face browser, sources, the model
  // server ...); the panel closes
  function openInCos(page) {
    run(["omarchy-launch-terminal", "--dir=" + root.home, "--", "env", "COS_OPTIONS_PAGE=" + page, root.cos])
    root.dismiss()
  }

  // what a menu key asked for outside the menu
  function menuAct(act) {
    if (!act) return
    if (act.type === "close") root.menu = null
    else if (act.type === "options") root.refreshOptions(act.args)
    else if (act.type === "cos") root.openInCos(act.page)
  }

  // the menu's window of rows follows the selected one
  function scrollMenu() {
    if (!root.menuView) return
    var s = root.menuView.selected
    if (s < root.menuTop) root.menuTop = s
    if (s >= root.menuTop + root.menuRows) root.menuTop = s - root.menuRows + 1
    root.menuTop = Math.max(0, Math.min(root.menuTop, Math.max(0, root.menuView.rows.length - root.menuRows)))
  }

  function focusBar() {
    if (!root.barEntries.length) return
    root.barFocused = true
    root.barIndex = Math.min(root.barIndex, root.barEntries.length - 1)
  }

  // the question's cursor as the editor has it; in Vim's NORMAL mode it covers the character under it
  function syncCursor() {
    var t = Edit.text(root.ed), pos = Math.min(t.length, Edit.offset(root.ed))
    questionBox.cursorPosition = pos
    if (Edit.normal(root.ed, root.keyMode) && pos < t.length) questionBox.select(pos, pos + 1)
    else questionBox.deselect()
  }
  onEdChanged: Qt.callLater(syncCursor)

  // a key for the question (the input phase, or the first key of a follow-up)
  function questionKey(k) {
    if (k === Edit.ALT_ENTER) { root.researchInBackground(); return }
    if (k === "\x1bn") { root.newConversation(); return }
    var r = Edit.editKey(root.ed, k, root.keyMode)
    root.ed = r.ed
    if (r.toBar) { root.focusBar(); return }
    if (r.pass === Edit.ENTER) root.submit()
    else if (r.pass === Edit.ESC) root.dismiss()
    else if (r.pass === "\x0e") root.newConversation()
    else if (r.pass === "\x14") root.continueInTerminal()
  }

  // every key, in order: a confirmation, Options from anywhere, the menu, the bar, then the phase's keys
  function key(k) {
    if (root.confirmation) {
      if (k === "y" || k === "Y") root.answerConfirmation(true)
      else if (k === "n" || k === "N" || k === Edit.ESC) root.answerConfirmation(false)
      return
    }
    if (k === "\x1bo") { if (root.menu) root.menu = null; else root.openOptions("root"); return }
    if (root.menu) {
      var m = Opt.menuKey(root.menu, k, root.keyMode, root.opts, root.words, root.menuRows)
      root.menu = m.menu
      root.menuAct(m.act)
      root.scrollMenu()
      return
    }
    if (root.barFocused) {
      var b = Opt.barKey(root.barIndex, root.barEntries.length, k, root.keyMode)
      root.barIndex = b.index
      if (b.result === "open") { var e = root.barEntries[b.index]; if (e) root.openOptions(e.page) }
      else if (b.result === "leave") root.barFocused = false
      else if (b.result === "type") { root.barFocused = false; if (root.phase === "input") root.questionKey(k) }
      return
    }
    if (root.busy) { if (Edit.stopKey(k, root.keyMode)) root.abort(); return }
    if (root.phase === "result") {
      var a = Edit.resultKey(k, root.keyMode)
      if (a === "dismiss") root.dismiss()
      else if (a === "new") root.newConversation()
      else if (a === "copy") root.copyAnswer()
      else if (a === "terminal") root.continueInTerminal()
      else if (a === "good" || a === "bad") root.rate(a === "good")
      else if (a === "submit") root.submit()
      else if (a === "bar") root.focusBar()
      else if (a === "follow") { root.newQuestion(); root.questionKey(k) }      // a follow-up
      else if (a) root.scrollBody(a)
      return
    }
    root.questionKey(k)
  }

  // move the answer: a line, a window less a line, half a window, or to its top or bottom (resultKey's names)
  function scrollBody(how) {
    var line = root.lineHeight, page = Math.max(line, scroller.height - line), half = Math.max(line, scroller.height / 2)
    var step = { lineUp: -line, lineDown: line, pageUp: -page, pageDown: page, halfUp: -half, halfDown: half }
    var bottom = Math.max(0, scroller.contentHeight - scroller.height)
    scroller.contentY = how === "top" ? 0 : how === "bottom" ? bottom : Math.max(0, Math.min(bottom, scroller.contentY + (step[how] || 0)))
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

  Process {
    id: optionsProc                        // cos-desktop options: the settings (after a change, when one was asked)
    property string out: ""
    stdout: SplitParser { onRead: function(line) { optionsProc.out = line } }
    onExited: function(exitCode) {
      var r = Model.options(optionsProc.out)
      if (r.options) {
        var mode = root.keyMode
        root.opts = r.options
        // a new key mode starts afresh (Vim in INSERT), keeping the words
        if (root.keyMode !== mode) root.ed = Edit.withText(Edit.fresh(root.ed.history), Edit.text(root.ed))
      }
      if (root.menu && (r.error || r.note)) root.menu = Object.assign({}, root.menu, { note: r.error ? "error" : "info", noteArg: r.error || r.note })
      root.scrollMenu()
      if (root.pendingOptions) { var next = root.pendingOptions; root.pendingOptions = null; root.refreshOptions(next) }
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
          var k = Edit.termKey(event.key, event.text, event.modifiers)
          if (!k) { event.accepted = false; return }
          event.accepted = true
          root.key(k)
        }
      }

      Column {
        anchors.fill: parent
        anchors.topMargin: card.contentTopInset
        anchors.rightMargin: card.contentRightInset
        anchors.bottomMargin: card.contentBottomInset
        anchors.leftMargin: card.contentLeftInset
        spacing: 0

        Flickable {
          id: questionScroll                 // a long question scrolls to keep the cursor in view
          width: parent.width
          height: root.questionHeight
          visible: root.phase === "input"
          clip: true
          interactive: false
          contentHeight: questionBox.contentHeight

          TextEdit {
            id: questionBox                  // the question as written: plain text, with the editor's cursor
            width: parent.width
            anchors.verticalCenter: questionBox.contentHeight < root.questionHeight ? parent.verticalCenter : undefined
            readOnly: true
            activeFocusOnPress: false
            selectByMouse: false
            textFormat: TextEdit.PlainText
            wrapMode: TextEdit.Wrap
            text: Edit.text(root.ed)
            cursorVisible: root.opened && !root.barFocused && !root.menu
            color: root.foreground
            selectionColor: root.foreground
            selectedTextColor: root.background
            font.family: Style.font.menuFamily
            font.pixelSize: Style.font.heading
            onCursorRectangleChanged: {
              if (cursorRectangle.y < questionScroll.contentY) questionScroll.contentY = cursorRectangle.y
              else if (cursorRectangle.y + cursorRectangle.height > questionScroll.contentY + questionScroll.height)
                questionScroll.contentY = cursorRectangle.y + cursorRectangle.height - questionScroll.height
            }
          }

          Text {
            anchors.verticalCenter: parent.verticalCenter
            visible: questionBox.text === ""
            textFormat: Text.PlainText
            width: parent.width
            elide: Text.ElideRight
            text: strings.t(root.attach ? "promptAttached" : "prompt")
            color: root.foreground
            opacity: root.dimText
            font.family: Style.font.menuFamily
            font.pixelSize: Style.font.heading
          }
        }

        Text {
          id: askedLine                      // the question asked, while COS answers it and after
          visible: root.phase !== "input"
          textFormat: Text.PlainText
          width: parent.width
          height: root.questionHeight
          verticalAlignment: Text.AlignVCenter
          wrapMode: Text.Wrap
          maximumLineCount: root.questionLines
          text: Model.tail(root.asked)
          color: root.foreground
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

        Item {
          id: optionsBar                     // the Options button and the chips, as under COS's prompt
          width: parent.width
          height: root.barHeight
          visible: root.barEntries.length > 0

          Row {
            id: barRow
            anchors.verticalCenter: parent.verticalCenter
            spacing: Style.space(6)

            Repeater {
              model: root.barEntries
              delegate: Rectangle {
                required property var modelData
                required property int index
                readonly property bool chosen: root.barFocused && index === root.barIndex
                width: entryText.implicitWidth + Style.space(12)
                height: root.rowHeight - Style.space(6)
                radius: Style.cornerRadius / 2
                color: chosen ? root.selectedBackground : "transparent"

                Text {
                  id: entryText
                  anchors.centerIn: parent
                  textFormat: Text.PlainText
                  text: parent.modelData.text
                  color: parent.chosen || parent.index === 0 ? root.selectedText : root.foreground
                  opacity: parent.chosen || parent.index === 0 ? 1 : root.dimText
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                  font.bold: parent.chosen
                }

                MouseArea { anchors.fill: parent; onClicked: root.openOptions(parent.modelData.page) }
              }
            }
          }

          Text {
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            width: Math.max(0, parent.width - barRow.width - Style.space(12))
            horizontalAlignment: Text.AlignRight
            elide: Text.ElideLeft
            textFormat: Text.PlainText
            text: root.barFocused ? strings.t("bar.focusedHint") : (root.opts ? Opt.barHint(root.opts, function(k) { return strings.t(k) }) : "")
            color: root.foreground
            opacity: root.hintText
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }
        }

        Column {
          id: menuColumn                     // the Options menu: its place, the search, a window of rows, the help
          visible: root.menu !== null
          width: parent.width
          spacing: Style.space(2)

          Text {
            textFormat: Text.PlainText
            width: parent.width
            elide: Text.ElideRight
            text: root.menuView ? root.menuView.title : ""
            color: root.selectedText
            font.family: Style.font.family
            font.pixelSize: Style.font.body
            font.bold: true
          }

          Text {
            visible: !!root.menuView && (root.menuView.query !== "" || root.menuView.searching)
            textFormat: Text.PlainText
            width: parent.width
            elide: Text.ElideLeft
            text: strings.t("options.search") + (root.menuView ? root.menuView.query : "") + (root.menuView && root.menuView.searching ? "▏" : "")
            color: root.foreground
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }

          Text {
            visible: !!root.menuView && root.menuView.rows.length === 0
            textFormat: Text.PlainText
            width: parent.width
            text: root.menuView ? (root.menuView.query ? strings.t("options.noMatch") : (root.menuView.page.empty || strings.t("options.empty"))) : ""
            color: root.foreground
            opacity: root.dimText
            font.family: Style.font.family
            font.pixelSize: Style.font.body
          }

          Repeater {
            // a count, so a key that moves the selection keeps the rows' items and only their text changes
            model: root.menuView ? Math.max(0, Math.min(root.menuRows, root.menuView.rows.length - root.menuTop)) : 0
            delegate: Rectangle {
              required property int index
              readonly property var modelData: (root.menuView && root.menuView.rows[root.menuTop + index]) || ({})
              readonly property bool chosen: root.menuView && root.menuTop + index === root.menuView.selected
              readonly property bool editing: chosen && root.menu && root.menu.edit !== null
              width: menuColumn.width
              height: root.rowHeight
              radius: Style.cornerRadius / 2
              color: chosen ? root.selectedBackground : "transparent"

              Text {
                id: rowLabel
                anchors.left: parent.left
                anchors.leftMargin: Style.space(8)
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width * 0.55
                elide: Text.ElideRight
                textFormat: Text.PlainText
                text: (parent.chosen ? strings.t("options.cursor") : "") + parent.modelData.label
                color: parent.chosen ? root.selectedText : root.foreground
                opacity: parent.modelData.locked ? root.dimText : 1
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }

              Text {
                anchors.right: parent.right
                anchors.rightMargin: Style.space(8)
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width * 0.4
                horizontalAlignment: Text.AlignRight
                elide: Text.ElideLeft
                textFormat: Text.PlainText
                text: parent.editing ? Edit.text(root.menu.edit.ed) + "▏"
                      : (parent.modelData.changed ? strings.t("options.changed") + " " : "") + (parent.modelData.value || "")
                color: parent.chosen ? root.selectedText : root.foreground
                opacity: parent.editing || parent.chosen ? 1 : root.dimText
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
            }
          }

          Text {
            textFormat: Text.PlainText
            width: parent.width
            wrapMode: Text.Wrap
            maximumLineCount: 3
            elide: Text.ElideRight
            text: {
              if (!root.menu || !root.menuView) return ""
              if (root.menu.confirm) return strings.t("options.confirmReset").arg(root.menu.confirm.what)
              if (root.menu.note === "notNumber") return strings.t("options.notNumber").arg(root.menu.noteArg)
              if (root.menu.note) return root.menu.noteArg
              var r = root.menuView.row
              if (!r) return ""
              if (root.menu.edit) return strings.t("options.editHelp")
              return r.locked ? r.locked : (r.help || "")
            }
            color: root.foreground
            opacity: root.menu && (root.menu.confirm || root.menu.note) ? 1 : root.dimText
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            font.bold: !!(root.menu && root.menu.confirm)
          }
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
          text: {
            var label = root.phase === "input" && !root.menu && !root.barFocused ? Edit.modeLabel(root.ed, root.keyMode) : ""
            var hint = root.confirmation ? strings.t("hintConfirm")
                     : root.menu ? strings.t(root.menu.confirm ? "hintConfirm" : root.menu.edit ? "options.hint.edit" : "options.hint." + root.keyMode)
                     : root.busy ? strings.t(root.keyMode === "emacs" ? "hintWorking.emacs" : "hintWorking")
                     : root.phase === "result" ? strings.t((root.session ? "hintResult" : "hintResultNoSession") + (root.keyMode === "emacs" ? ".emacs" : ""))
                     : strings.t(root.keyMode === "emacs" ? "hint.emacs" : "hint")
            return label ? label + "  " + hint : hint
          }
          color: root.foreground
          opacity: root.hintText
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
        }
      }
    }
  }
}
