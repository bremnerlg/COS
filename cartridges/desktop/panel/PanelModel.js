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

// The summon payload: {"text": "...", "send": true}; anything malformed is an empty, unsent request.
function payload(json) {
  var p = {}
  try { p = JSON.parse(json || "{}") } catch (e) { p = {} }
  var text = typeof p.text === "string" ? p.text.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_REQUEST) : ""
  return { text: text, send: p.send === true }
}

var SHOWN_QUESTION = 300      // characters of the question shown (about six lines); a longer one shows its end

// A long question with its start cut, so the words being typed stay in view.
function tail(text) {
  var t = String(text || "")
  return t.length > SHOWN_QUESTION ? "…" + t.slice(t.length - SHOWN_QUESTION + 1) : t
}
