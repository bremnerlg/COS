.pragma library
.import "PanelKeys.js" as Keys

// The COS panel's Options bar and Options menu, as COS's TUI has them (pi-agent/extensions/options: bar.ts, menu.ts,
// panel.ts), drawn from `cos-desktop options` (dk/options.py: the same settings, read the same way).
//
// The bar, under the question: the Options button, then chips (the assistant and its mode, a download running, an
// assistant below its speed target). ↓ from the question's last line gives it the keyboard: ← → (Tab, and h l in
// Vim) choose, Enter (Space in Vim) opens, ↑ or Esc (k in Vim) goes back, any other key goes back and is typed.
//
// The menu: the groups, each a page of its settings and a row that resets them, then "Reset everything"; searching
// the first page finds any setting. Its keys are menu.ts's in each key mode:
//   all modes  ↑↓ move, PgUp/PgDn a page, Home/End, Enter or Space (or →) change or open, ← back, Esc back
//   standard   typing searches; Esc clears the search first
//   emacs      typing searches; Ctrl+N/P move, Ctrl+V/Alt+V a page, Alt+< Alt+> first/last, Ctrl+F open, Ctrl+B back,
//              Ctrl+S the next match, Ctrl+R the previous one, Ctrl+G cancel (as Esc)
//   vim        j/k move, l open, h back, gg/G first/last, Ctrl+D/U half a page, / searches (Enter keeps the search,
//              Esc drops it), n/N the next and previous match, q closes the menu
// A number or text setting is edited on its row with the question's keys; Enter saves it, Esc leaves it. A reset
// asks first (Y or N). A page only COS itself has (the Hugging Face browser, sources, the model server ...) opens
// COS in a terminal at that page.
// Each function returns a new state and, when something must happen outside (a change saved, COS started), an act.

var MIN_ROWS = 4              // the fewest rows a page of the list moves (PgUp/PgDn), however small the panel

/**
 * The words the menu shows, from the panel's strings (so they follow the desktop's language).
 * @param t the panel's translation function (strings.t)
 */
function words(t) {
  return {
    title: t("options.title"), resetGroup: t("options.resetGroup"), resetAll: t("options.resetAll"),
    resetGroupHelp: t("options.resetGroupHelp"), resetAllHelp: t("options.resetAllHelp"), inCos: t("options.inCos"),
    inCosHelp: t("options.inCosHelp"), defaultAssistant: t("options.defaultAssistant"), defaultHelp: t("options.defaultHelp"),
    thinking: t("options.thinking"), thinkingHelp: t("options.thinkingHelp"), isDefault: t("options.isDefault"),
    noModels: t("options.noModels"), on: t("options.on"), off: t("options.off"), none: t("options.none"),
    modesOwn: t("options.modesOwn"), locked: t("options.locked"), auto: t("options.auto"), button: t("options.button"),
    applies: { "now": t("options.applies.now"), "next prompt": t("options.applies.nextPrompt"),
               "next conversation": t("options.applies.nextConversation"), "next start": t("options.applies.nextStart"),
               "next training": t("options.applies.nextTraining") },
    thinkingLabels: { off: t("options.thinking.off"), minimal: t("options.thinking.minimal"), low: t("options.thinking.low"),
                      medium: t("options.thinking.medium"), high: t("options.thinking.high"), xhigh: t("options.thinking.xhigh") }
  }
}

/** A setting of the snapshot by id, or null. */
function settingOf(o, id) {
  var all = (o && o.settings) || []
  for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i]
  return null
}

/** A group of the snapshot by id, or null. */
function groupOf(o, id) {
  var all = (o && o.groups) || []
  for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i]
  return null
}

/** A setting's value as its row shows it (settings.ts valueText). */
function valueText(s, w) {
  var v = s.value
  if (v === null || v === undefined) return s.id.indexOf("mode.") === 0 ? w.modesOwn : w.none
  if (s.type === "toggle") return v ? w.on : w.off
  if (s.type === "choice") {
    var i = (s.values || []).indexOf(String(v))
    return s.labels && i >= 0 && s.labels[i] !== undefined ? s.labels[i] : String(v)
  }
  return String(v)
}

/** Whether a page's id is a group of settings (a group, or a sub-group such as assistant.modes). */
function isGroupPage(o, id) {
  if (groupOf(o, id)) return true
  var all = o.settings || []
  for (var i = 0; i < all.length; i++) if (all[i].group === id) return true
  return false
}

/**
 * The row of one setting (panel.ts settingRow), as data: kind says what Enter does.
 *   cycle  a toggle or choice: the next value     edit  a number or text: edited on its row
 *   open   a page of the panel                     cos   a page COS itself has, opened in a terminal
 * @param o the snapshot
 * @param s the setting
 * @param w the words
 */
function settingRow(o, s, w) {
  var help = [s.help || "", w.applies[s.applies] || ""].filter(function(x) { return x }).join(" · ")
  var row = { id: s.id, label: s.label, help: help, keywords: s.id + " " + s.group, value: "", changed: false }
  if (s.type === "page") {
    var page = s.page || s.id
    if (page === "assistant.default") { row.kind = "open"; row.page = page; row.value = defaultLabel(o); return row }
    if (page === "assistant.thinking") { row.kind = "open"; row.page = page; row.value = o.thinking ? (w.thinkingLabels[o.thinking] || o.thinking) : ""; return row }
    if (isGroupPage(o, page)) { row.kind = "open"; row.page = "group:" + page; return row }
    row.kind = "cos"; row.page = page; row.value = w.inCos; row.help = [help, w.inCosHelp].filter(function(x) { return x }).join(" · ")
    return row
  }
  row.value = valueText(s, w)
  row.changed = !!s.changed
  if (s.forced) { row.locked = w.locked.replace("%1", s.forced); return row }
  row.kind = s.type === "toggle" || s.type === "choice" ? "cycle" : "edit"
  return row
}

/** The default assistant's name, as the Default assistant row shows it. */
function defaultLabel(o) {
  var list = o.assistants || []
  for (var i = 0; i < list.length; i++) if (isDefaultAssistant(o, list[i])) return list[i].name
  return o.defaultModel || ""
}

/** Whether an assistant is Pi's default model. */
function isDefaultAssistant(o, a) { return a.id === o.defaultModel && (!o.defaultProvider || a.provider === o.defaultProvider) }

/** The title of a group's page: the group's label, or the label of the setting whose sub-page it is. */
function groupTitle(o, id) {
  var g = groupOf(o, id), sub = settingOf(o, id)
  return g ? g.label : sub ? sub.label : id
}

/**
 * A page's title alone, without building its rows (the menu's title names every page open).
 * @param id "root", "group:ID", "assistant.default" or "assistant.thinking"
 */
function titleOf(o, id, w) {
  if (id === "root") return w.title
  if (id === "assistant.default") return w.defaultAssistant
  if (id === "assistant.thinking") return w.thinking
  return groupTitle(o, id.indexOf("group:") === 0 ? id.slice(6) : id)
}

/** The rows of a group's page: its settings, then the row that resets them (when it has any to reset). */
function groupRows(o, id, title, w) {
  var rows = [], ids = []
  var all = o.settings || []
  for (var i = 0; i < all.length; i++) {
    if (all[i].group !== id) continue
    rows.push(settingRow(o, all[i], w))
    if (all[i].type !== "page") ids.push(all[i].id)
  }
  if (ids.length) rows.push({ id: "reset:" + id, label: w.resetGroup, help: w.resetGroupHelp, kind: "reset", ids: ids, what: title })
  return rows
}

/**
 * A page of the menu by id: its title, rows and what it shows with none.
 * @param o the snapshot
 * @param id "root", "group:ID", "assistant.default" or "assistant.thinking"
 * @param w the words
 * @returns { id, title, rows, searchRows, empty }
 */
function page(o, id, w) {
  if (id === "root") {
    var rows = [], groups = o.groups || []
    var settings = o.settings || []
    for (var i = 0; i < groups.length; i++) {
      var gid = groups[i].id
      if (!settings.some(function(s) { return s.group === gid })) continue
      rows.push({ id: "group:" + groups[i].id, label: groups[i].label, help: groups[i].help || "", keywords: groups[i].id, kind: "open", page: "group:" + groups[i].id })
    }
    rows.push({ id: "reset:all", label: w.resetAll, help: w.resetAllHelp, kind: "reset", ids: [], what: w.resetAll })
    var search = settings.map(function(s) {
      var r = settingRow(o, s, w)
      r.keywords = r.keywords + " " + groupTitle(o, s.group)
      return r
    })
    return { id: "root", title: w.title, rows: rows, searchRows: search, empty: "" }
  }
  if (id === "assistant.default") {
    var list = (o.assistants || []).map(function(a) {
      return { id: "model:" + a.ref, label: a.label, value: isDefaultAssistant(o, a) ? w.isDefault : "", help: w.defaultHelp, keywords: a.provider, kind: "assistant", ref: a.ref }
    })
    return { id: id, title: w.defaultAssistant, rows: list, empty: w.noModels }
  }
  if (id === "assistant.thinking") {
    var levels = (o.thinkingLevels || []).map(function(l) {
      return { id: "thinking:" + l, label: w.thinkingLabels[l] || l, value: o.thinking === l ? w.isDefault : "", help: w.thinkingHelp, kind: "thinking", level: l }
    })
    return { id: id, title: w.thinking, rows: levels, empty: "" }
  }
  var title = titleOf(o, id, w)
  return { id: id, title: title, rows: groupRows(o, id.indexOf("group:") === 0 ? id.slice(6) : id, title, w), empty: "" }
}

/**
 * The rows a search keeps (menu.ts filterRows): those whose label, value, keywords or help hold every word of the
 * query, case ignored; those with every word in their label first.
 */
function filterRows(rows, query) {
  var words = String(query || "").toLowerCase().split(/\s+/).filter(function(x) { return x })
  if (!words.length) return rows
  var hay = function(r) { return [r.label, r.value || "", r.keywords || "", r.help || ""].join(" ").toLowerCase() }
  var matching = rows.filter(function(r) { var h = hay(r); return words.every(function(x) { return h.indexOf(x) >= 0 }) })
  var inLabel = function(r) { var l = r.label.toLowerCase(); return words.every(function(x) { return l.indexOf(x) >= 0 }) }
  return matching.filter(inLabel).concat(matching.filter(function(r) { return !inLabel(r) }))
}

/** A menu opened at a page (the first page under it, so ← goes back to it, as the TUI opens a page). */
function open(at) {
  var frames = [{ page: "root", selected: 0, query: "" }]
  if (at && at !== "root") frames.push({ page: at, selected: 0, query: "" })
  return { frames: frames, searching: false, pendingG: false, edit: null, confirm: null, note: "" }
}

/** The menu's page now. */
function frame(m) { return m.frames[m.frames.length - 1] }

/**
 * What the menu shows now: its page, the rows shown (filtered by the search) and the selected row.
 * @param m the menu
 * @param o the snapshot
 * @param w the words
 */
function view(m, o, w) {
  var f = frame(m), p = page(o, f.page, w)
  var base = f.query && p.searchRows ? p.searchRows : p.rows
  var rows = filterRows(base, f.query)
  var selected = Math.max(0, Math.min(f.selected, rows.length - 1))
  return { page: p, rows: rows, selected: selected, row: rows[selected] || null, query: f.query, searching: m.searching,
           title: m.frames.map(function(fr) { return titleOf(o, fr.page, w) }).join(" › ") }
}

/** The act that asks `cos-desktop options` for a change: its arguments after "options" (set ID VALUE, reset IDS ...,
 *  assistant REF, thinking LEVEL). */
function options(args) { return { type: "options", args: args } }

/** A copy of the menu with its top frame changed (and the menu's own fields in menuMore). */
function withFrame(m, more, menuMore) {
  var frames = m.frames.slice()
  frames[frames.length - 1] = Keys.assign(frame(m), more)
  return Keys.assign(m, { frames: frames }, menuMore)
}

/** The next value of a toggle or choice (settings.ts nextValue), wrapping round. */
function nextValue(s, step) {
  if (s.type === "toggle") return !s.value
  var values = s.values || [], i = values.indexOf(s.value)
  return values[(i + step + values.length) % values.length]
}

/**
 * Enter on the selected row: change it, open its page, edit it on its row, ask before a reset, or say what must run.
 * @returns { menu, act }
 */
function choose(m, o, w, step) {
  var v = view(m, o, w), row = v.row
  if (!row || row.locked) return { menu: m }
  if (row.kind === "cycle") {
    var s = settingOf(o, row.id)
    return { menu: m, act: options(["set", row.id, JSON.stringify(nextValue(s, step || 1))]) }
  }
  if (row.kind === "open") {
    var frames = m.frames.concat([{ page: row.page, selected: 0, query: "" }])
    return { menu: Keys.assign(m, { frames: frames, searching: false, pendingG: false }) }
  }
  if (row.kind === "edit") {
    var setting = settingOf(o, row.id), shown = setting.value === null || setting.value === undefined ? "" : String(setting.value)
    return { menu: Keys.assign(m, { edit: { id: row.id, type: setting.type, ed: Keys.withText(Keys.fresh([]), shown) } }) }
  }
  if (row.kind === "reset") return { menu: Keys.assign(m, { confirm: { ids: row.ids, what: row.what } }) }
  if (row.kind === "assistant") return { menu: m, act: options(["assistant", row.ref]) }
  if (row.kind === "thinking") return { menu: m, act: options(["thinking", row.level]) }
  if (row.kind === "cos") return { menu: m, act: { type: "cos", page: row.page } }
  return { menu: m }
}

/** Go back a page; at the first page, close. */
function back(m) {
  if (m.frames.length > 1) return { menu: Keys.assign(m, { frames: m.frames.slice(0, -1), searching: false, pendingG: false }) }
  return { menu: m, act: { type: "close" } }
}

/** Move the selection (wrap: round the ends, as n and N do). */
function move(m, o, w, by, wrap) {
  var n = view(m, o, w).rows.length
  if (!n) return { menu: m }
  var s = frame(m).selected
  return { menu: withFrame(m, { selected: wrap ? (s + by + n * Math.abs(by)) % n : Math.max(0, Math.min(n - 1, s + by)) }) }
}

/** To the first or the last row. */
function toEnd(m, o, w, last) { return { menu: withFrame(m, { selected: last ? Math.max(0, view(m, o, w).rows.length - 1) : 0 }) } }

/** The search with a character added or taken off; back to the first row. */
function edit(m, ch, erase) {
  var q = frame(m).query
  return { menu: withFrame(m, { query: erase ? q.slice(0, -1) : q + ch, selected: 0 }) }
}

/**
 * Follow a key in the menu, in the key mode's way (menu.ts key).
 * @param m the menu
 * @param k the key (PanelKeys.termKey)
 * @param mode "standard", "emacs" or "vim"
 * @param o the snapshot
 * @param w the words
 * @param listRows the rows the panel shows (a page for PgUp/PgDn, half of it for Ctrl+D/U)
 * @returns { menu, act }: act is { type: "close" }, { type: "options", args } (a change for `cos-desktop options`) or
 *   { type: "cos", page }, or none
 */
function menuKey(m, k, mode, o, w, listRows) {
  var rowsShown = Math.max(MIN_ROWS, listRows || MIN_ROWS)
  var pageStep = rowsShown - 1, halfStep = Math.floor(rowsShown / 2)          // rowsShown is MIN_ROWS at least
  var f = frame(m)
  m = Keys.assign(m, { note: "" })
  if (m.confirm) {                                                   // a reset asked about: Y or N
    if (k === "y" || k === "Y") return { menu: Keys.assign(m, { confirm: null }), act: options(["reset"].concat(m.confirm.ids)) }
    if (k === "n" || k === "N" || k === Keys.ESC || k === "\x07") return { menu: Keys.assign(m, { confirm: null }) }
    return { menu: m }
  }
  if (m.edit) return editKey(m, k, mode)
  if (mode === "vim" && m.searching) {                               // a Vim search being typed takes every key but Enter and Esc
    if (k === Keys.ENTER) return { menu: Keys.assign(m, { searching: false }) }
    if (k === Keys.ESC) return { menu: withFrame(m, { query: "", selected: 0 }, { searching: false }) }
    if (k === Keys.BACKSPACE) return f.query ? edit(m, "", true) : { menu: Keys.assign(m, { searching: false }) }
    if (Keys.printable(k)) return edit(m, k)
    return { menu: m }
  }
  if (k === Keys.UP) return move(m, o, w, -1)
  if (k === Keys.DOWN) return move(m, o, w, 1)
  if (k === Keys.PG_UP) return move(m, o, w, -pageStep)
  if (k === Keys.PG_DOWN) return move(m, o, w, pageStep)
  if (k === Keys.HOME) return toEnd(m, o, w, false)
  if (k === Keys.END) return toEnd(m, o, w, true)
  if (k === Keys.ENTER || k === Keys.RIGHT) return choose(m, o, w, 1)
  if (k === Keys.LEFT) return back(m)
  if (k === Keys.ESC || k === "\x03" || (mode === "emacs" && k === "\x07")) {
    if (f.query) return { menu: withFrame(m, { query: "", selected: 0 }) }
    return back(m)
  }
  if (mode === "emacs") {
    if (k === "\x0e") return move(m, o, w, 1)
    if (k === "\x10") return move(m, o, w, -1)
    if (k === "\x16") return move(m, o, w, pageStep)
    if (k === "\x1bv") return move(m, o, w, -pageStep)
    if (k === "\x1b<") return toEnd(m, o, w, false)
    if (k === "\x1b>") return toEnd(m, o, w, true)
    if (k === "\x06") return choose(m, o, w, 1)
    if (k === "\x02") return back(m)
    if (k === "\x13") return move(m, o, w, 1, true)
    if (k === "\x12") return move(m, o, w, -1, true)
  }
  if (mode === "vim") {
    var g = m.pendingG
    m = Keys.assign(m, { pendingG: false })
    if (k === "\x04") return move(m, o, w, halfStep)
    if (k === "\x15") return move(m, o, w, -halfStep)
    if (k === "j") return move(m, o, w, 1)
    if (k === "k") return move(m, o, w, -1)
    if (k === "l" || k === " ") return choose(m, o, w, 1)
    if (k === "h") return back(m)
    if (k === "G") return toEnd(m, o, w, true)
    if (k === "g") return g ? toEnd(m, o, w, false) : { menu: Keys.assign(m, { pendingG: true }) }
    if (k === "/") return { menu: withFrame(m, { query: "", selected: 0 }, { searching: true }) }
    if (k === "n") return move(m, o, w, 1, true)
    if (k === "N") return move(m, o, w, -1, true)
    if (k === "q") return { menu: m, act: { type: "close" } }
    return { menu: m }                                               // other letters do nothing in Vim mode
  }
  if (k === " " && !f.query) return choose(m, o, w, 1)               // Space changes the row when nothing is searched
  if (k === Keys.BACKSPACE) return f.query ? edit(m, "", true) : { menu: m }
  if (Keys.printable(k)) return edit(m, k)
  return { menu: m }
}

/**
 * A key while a number or text is edited on its row: Enter saves it (empty: the default), Esc or Ctrl+G leaves
 * it (in Vim, Esc from INSERT first goes to NORMAL), anything else edits, with the question's keys.
 * @returns { menu, act }: act is an "options" set when Enter gave a value that can be saved
 */
function editKey(m, k, mode) {
  var e = m.edit
  var r = Keys.editKey(e.ed, k, mode)
  var pass = r.pass
  var next = Keys.assign(m, { edit: Keys.assign(e, { ed: r.ed }) })
  if (pass === Keys.ENTER) {
    var t = Keys.text(r.ed).trim()
    if (e.type === "number" && t) {
      var n = Number(t)
      if (!isFinite(n) || isNaN(n)) return { menu: Keys.assign(next, { note: "notNumber", noteArg: t }) }
      return { menu: Keys.assign(next, { edit: null }), act: options(["set", e.id, JSON.stringify(n)]) }
    }
    return { menu: Keys.assign(next, { edit: null }), act: options(["set", e.id, t ? JSON.stringify(t) : ""]) }
  }
  if (pass === Keys.ESC || pass === "\x07" || r.cancel) return { menu: Keys.assign(next, { edit: null }) }   // Ctrl+G: Emacs' cancel step, else passed on
  return { menu: next }
}

/**
 * The bar's entries (logic.ts entries): the Options button, then the chips when they are on.
 * @param o the snapshot
 * @param w the words
 * @returns [{ id, text, page }]: page is where the entry opens ("root", "group:assistant", or a page COS has)
 */
function barEntries(o, w) {
  var list = [{ id: "options", text: w.button, page: "root" }]
  var chips = settingOf(o, "interface.chips")
  if (chips && chips.value === false) return list
  var pin = settingOf(o, "assistant.mode")
  var mode = pin && pin.value && pin.value !== "auto" ? pin.value : w.auto
  var name = defaultLabel(o)
  if (name) list.push({ id: "assistant", text: name + " · " + mode, page: "group:assistant" })
  var more = o.chips || []
  for (var i = 0; i < more.length; i++) list.push({ id: more[i].id, text: more[i].text, page: more[i].id })
  return list
}

/**
 * Follow a key while the bar has the keyboard (bar.ts barKey).
 * @param index the entry chosen
 * @param count how many entries there are
 * @param k the key (PanelKeys.termKey)
 * @param mode the key mode: Vim adds h and l to choose, k to go back and Space to open; Emacs adds Ctrl+B and Ctrl+F
 *   to choose, Ctrl+P and Ctrl+G to go back
 * @returns { index, result }: result is "stay", "open" (the entry), "leave" (back to the question) or "type" (back,
 *   and the key is typed there)
 */
function barKey(index, count, k, mode) {
  var n = Math.max(1, count)
  var vim = mode === "vim", emacs = mode === "emacs"
  index = Math.min(index, n - 1)
  if (k === Keys.LEFT || (vim && k === "h") || (emacs && k === "\x02")) return { index: (index - 1 + n) % n, result: "stay" }
  if (k === Keys.RIGHT || (vim && k === "l") || (emacs && k === "\x06") || k === Keys.TAB) return { index: (index + 1) % n, result: "stay" }
  if (k === Keys.ENTER || (vim && k === " ")) return { index: index, result: "open" }
  if (k === Keys.UP || k === Keys.ESC || (vim && k === "k") || (emacs && (k === "\x10" || k === "\x07"))) return { index: index, result: "leave" }
  if (k === Keys.DOWN || (vim && k === "j") || (emacs && k === "\x0e")) return { index: index, result: "stay" }
  return { index: index, result: "type" }
}

/** The bar's hint (logic.ts): the first-run hint until the bar has been used, then the short one; none when hints
 *  are off. */
function barHint(o, t) {
  var hints = settingOf(o, "interface.hints")
  if (hints && hints.value === false) return ""
  return o.used ? t("bar.hint") : t("bar.firstHint")
}

/** The key mode, from the snapshot (interface.keys). */
function keyMode(o) {
  var s = settingOf(o, "interface.keys")
  return s && (s.value === "emacs" || s.value === "vim") ? s.value : "standard"
}

/** Whether the bar is shown (interface.bar). */
function barShown(o) {
  var s = settingOf(o, "interface.bar")
  return !s || s.value !== false
}
