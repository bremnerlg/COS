.pragma library

// The panel's logic, kept out of the QML so it can be tested with node.

var MAX_REPLY = 6000          // characters of a reply shown; the rest is cut with a note

// What `cos-desktop ask TEXT` printed: { ok, text }. A desktop command's result, or COS's model's reply,
// bounded; a reason when the output is not the expected JSON.
function answer(stdout, exitCode) {
  var lines = String(stdout || "").trim().split("\n")
  var r = null
  try { r = JSON.parse(lines[lines.length - 1]) } catch (e) { r = null }
  if (!r) return { ok: false, text: "cos-desktop gave no answer (exit " + exitCode + ")" }
  var t = r.ok ? String(r.observation || "done") : String(r.error || "not done")
  if (t.length > MAX_REPLY) t = t.slice(0, MAX_REPLY) + "\n[...]"
  return { ok: r.ok === true, text: t }
}

var MAX_REQUEST = 500         // characters accepted from a summon payload
var ATTACH_NAMES = ["selection", "screen"]

// The summon payload: {"text": "...", "send": true, "attach": FILE, "attachName": "selection"}; anything malformed
// is an empty, unsent request. An attachment is accepted only as a grab file in runDir (the folder `cos-desktop grab`
// writes, $XDG_RUNTIME_DIR/cos), so a payload cannot point the panel at any other file.
function payload(json, runDir) {
  var p = {}
  try { p = JSON.parse(json || "{}") } catch (e) { p = {} }
  if (!p || typeof p !== "object") p = {}
  var text = typeof p.text === "string" ? p.text.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_REQUEST) : ""
  var grab = typeof p.attach === "string" && runDir && p.attach.indexOf(runDir + "/grab-") === 0 &&
             /^grab-[0-9]+\.txt$/.test(p.attach.slice(runDir.length + 1))
  return { text: text, send: p.send === true, attach: grab ? p.attach : "",
           attachName: grab && ATTACH_NAMES.indexOf(p.attachName) >= 0 ? p.attachName : (grab ? "selection" : "") }
}

// One line of `cos-desktop ask --stream`: a record while COS works ({type: delta|tool|confirm|notice}), or the final
// result (it has "action"): {kind: "delta", text} | {kind: "tool", name} | {kind: "confirm", id, title, message} |
// {kind: "notice", text} | {kind: "final", ok, text, session} | {kind: "none"} for anything else.
function streamLine(line) {
  var r = null
  try { r = JSON.parse(String(line || "")) } catch (e) { return { kind: "none" } }
  if (!r || typeof r !== "object") return { kind: "none" }
  var str = function(v) { return typeof v === "string" ? v : "" }
  if (r.type === "delta") return { kind: "delta", text: str(r.text) }
  if (r.type === "tool") return { kind: "tool", name: str(r.name).slice(0, 40) }
  if (r.type === "confirm" && str(r.id)) return { kind: "confirm", id: str(r.id), title: str(r.title).slice(0, 200), message: str(r.message).slice(0, 500) }
  if (r.type === "notice") return { kind: "notice", text: str(r.text).slice(0, 300) }
  if (typeof r.action === "string") {
    var a = answer(String(line), 0)
    return { kind: "final", ok: a.ok, text: a.text, session: str(r.session) }
  }
  return { kind: "none" }
}

// The streamed text so far, bounded like a final answer.
function grow(text, delta) {
  var t = String(text || "") + String(delta || "")
  return t.length > MAX_REPLY ? t.slice(0, MAX_REPLY) + "\n[...]" : t
}

var KEEP_EXCHANGES = 3        // earlier exchanges shown above the current one
var SHOWN_EARLIER = 160       // characters of each earlier question or answer

// The history with one exchange added: the last KEEP_EXCHANGES, each shortened for display.
function remember(history, question, reply) {
  var cut = function(t) { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > SHOWN_EARLIER ? t.slice(0, SHOWN_EARLIER - 1) + "…" : t }
  return (history || []).concat([{ q: cut(question), a: cut(reply) }]).slice(-KEEP_EXCHANGES)
}

// The earlier exchanges as text, oldest first.
function earlier(history) {
  return (history || []).map(function(h) { return "› " + h.q + "\n" + h.a }).join("\n\n")
}

var SHOWN_QUESTION = 300      // characters of the question shown (about six lines); a longer one shows its end

// A long question with its start cut, so the words being typed stay in view.
function tail(text) {
  var t = String(text || "")
  return t.length > SHOWN_QUESTION ? "…" + t.slice(t.length - SHOWN_QUESTION + 1) : t
}

// What `cos-desktop options [...]` printed: { options, error, note }: the settings (null when the output was not
// the expected JSON), why a change was not made, and what a reset did.
function options(stdout) {
  var r = null
  try { r = JSON.parse(String(stdout || "").trim().split("\n").pop()) } catch (e) { r = null }
  if (!r || typeof r !== "object") return { options: null, error: "cos-desktop options gave no answer", note: "" }
  var o = r.options && typeof r.options === "object" && Array.isArray(r.options.settings) ? r.options : null
  return { options: o, error: r.ok ? "" : String(r.error || "not changed").slice(0, 300), note: String(r.observation || "").slice(0, 200) }
}
