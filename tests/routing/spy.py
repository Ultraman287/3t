"""Makes a copy of the app testable: it prints every lock and pick, and what each sheet shows. Never used on the repo itself."""
import sys
root = sys.argv[1]
def edit(path, old, new):
    s = open(root + path, encoding="utf8").read(); assert s.count(old) == 1, (path, old); open(root + path, "w", encoding="utf8").write(s.replace(old, new))
edit("/app/src/app/app.blood", "            a.s.step(move ev, now, mut a.effects)\n", """            let was = if a.s.live() is .Some(u) { "${u.id} ${spy_target(u)}" } else { "" }
            let sheet = spy_sheet(a.s)
            a.s.step(move ev, now, mut a.effects)
            let is = if a.s.live() is .Some(u) { "${u.id} ${spy_target(u)}" } else { "" }
            if is != was && is != "" {
                let page = std.text.join([if a.s.slot(k) is .Some(p) { if p.gone { "?" } else { p.row.id.clone() } } else { "?" } for k in 0..6], ",")
                let kind = if a.s.live() is .Some(u) { if u.phase is .Recording { "talk" } else { "pick" } } else { "" }
                let _ = dbg("ROUTE $kind $now $is $page")
            }
            let now_on = spy_sheet(a.s)
            if now_on != sheet { let _ = dbg("ROUTE sheet $now $now_on") }
""")
edit("/app/src/app/app.blood", "    a.now_ns = i.now_ns\n", "    a.now_ns = i.now_ns\n    if a.last_ns == 0 { let _ = dbg(\"ROUTE start ${i.now_ns / 1_000_000}\") }\n")
with open(root + "/app/src/app/app.blood", "a", encoding="utf8") as f: f.write("""
priv fn spy_target(u: threet.model.Utterance) -> str {
    let .Some(t) = u.target else { return "?" }
    if t.id.is_empty() { if u.goal is .Launch { project, .. } { return "new:$project" } }
    t.id.clone()
}

/// The sheet in one word: thread; kind; ids on show, in their places; what is chosen; whether there is a bar.
priv fn spy_sheet(s: threet.model.State) -> str {
    let .Some(sheet) = s.sheet else { return "none" }
    let from = sheet.first
    let n = std.num.min(s.on_show(), if s.offers().len() > from { s.offers().len() - from } else { 0 })
    let (kind, ids, chosen): (str, Vec<str>, str) = match sheet.page {
        .Menu { actions } => ("menu", [match a { .Answer { ask, .. } => "ask:$ask", .Dismiss { ask, .. } => "dismiss:$ask", .Draft => "draft", .Stop { run } => "stop:$run" } for a in actions], ""),
        .Stop { run } => ("stop:$run", [], ""),
        .Start { places, at, .. } => ("start", [p.project.clone() for p in places], if at is .Some(i) { places[i].project.clone() } else { "" }),
        .Ask { form } => {
            let about = "${form.ask.id}:${form.ask.digest}:${form.at}${if form.dismiss { ":dismiss" } else { "" }}"
            if form.question() is .Some(q) { ("ask:$about", [o.id.clone() for o in q.options], "${std.text.join(form.picks[form.at].values, "+")}/${form.picks[form.at].words}") }
            else { ("ask:$about", [o.id.clone() for o in form.options], "${form.option}/${form.words}") }
        },
    }
    "${sheet.thread.id};$kind;${std.text.join([ids[i].clone() for i in from..from + n if i < ids.len()], ",")};$chosen;${if s.bar() is .None { "" } else { "bar" }}"
}
""")
