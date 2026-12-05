"use strict";
// Draws the dashboard. Shared by the hub's web page (app.js) and the Relay app (desktop-ui/ui.js).
// Everything from the hub is inserted with textContent, never as HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
/** Today's times are short; older ones carry their date. */
function when(ms) {
  const date = new Date(ms);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

let timers = []; // [element, epoch ms the claim started, by this computer's clock]

/** Call once a second so claim timers count up between refreshes. */
function tickClaims() {
  for (const [node, start] of timers) node.textContent = `for ${clock(Math.floor((Date.now() - start) / 1000))}`;
}

function list(id, items, render, empty) {
  $(id).replaceChildren(...(items.length ? items.map(render) : [el("li", "empty", empty)]));
}

/** Redraws a list only when its data changed, so a half-typed note or a half-pressed button in it survives a refresh. */
function listOnce(id, data, items, render, empty) {
  const signature = JSON.stringify(data);
  if ($(id).dataset.signature === signature) return false;
  $(id).dataset.signature = signature;
  list(id, items, render, empty);
  return true;
}

// People show as their name; what their Claude sends shows as "name's Claude".
const isHuman = (from) => from.endsWith(" (human)");
const bare = (from) => (isHuman(from) ? from.slice(0, -" (human)".length) : from);
const sender = (from) => (isHuman(from) ? bare(from) : `${from}'s Claude`);
const actor = (name, human) => (human ? name : `${name}'s Claude`);
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** A person's initial on their own colour: round for the person, square for their Claude. */
function avatar(name, bot = false, active = false) {
  let sum = 0;
  for (const c of name.toLowerCase()) sum += c.charCodeAt(0);
  return el("div", `avatar h${sum % 6}${bot ? " bot" : ""}${active ? " on" : ""}`, name.slice(0, 1).toUpperCase());
}

const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** A message's attached file: a download link in a browser; in the app, a button (ui.js defines saveFile). */
function attachment(file) {
  const label = `📎 ${file.name} (${sizeText(file.size)})`;
  if (typeof saveFile === "function") {
    const button = el("button", "file", label);
    button.type = "button";
    button.onclick = () => saveFile(file);
    return button;
  }
  const link = el("a", "file", label);
  link.href = `/api/file/${encodeURIComponent(file.id)}?project=${encodeURIComponent($("project").value)}`;
  link.download = file.name;
  return link;
}

/** A button that runs work once per click and cannot be pressed again while it runs. */
function action(label, work, className = "") {
  const button = el("button", className, label);
  button.type = "button";
  button.onclick = async () => {
    button.disabled = true;
    await work(button);
    button.disabled = false;
  };
  return button;
}

/**
 * Changes the board or an area as the person signed in. The page supplies boardAct(what, body), which resolves to an
 * error text or null: the web page posts to the hub, the app goes through its main process.
 */
async function change(what, body) {
  const error = await boardAct(what, body);
  $("board-status").textContent = error ?? "";
  return !error;
}

// One tab is on screen at a time.
let tab = "messages";
let seenMessage = null; // the newest message the person has had in front of them
let newestMessage = 0;
function showTab(name) {
  tab = name;
  for (const button of document.querySelectorAll(".tabs button")) button.setAttribute("aria-selected", String(button.dataset.tab === name));
  for (const pane of document.querySelectorAll(".pane")) pane.hidden = pane.dataset.pane !== name;
  $("board-status").textContent = "";
  if (name === "messages") {
    seenMessage = newestMessage;
    $("badge-messages").textContent = "";
    $("messages").scrollTop = $("messages").scrollHeight;
  }
}

function renderPeople(state) {
  const rows = state.participants.map((p) => {
    const s = p.seconds_since_seen;
    const active = s !== null && s < 300;
    const note = s === null ? "not seen yet" : active ? "Claude active" : s < 3600 ? `Claude idle ${Math.round(s / 60)} min` : "Claude idle";
    return { name: p.name, active, note: same(p.name, state.host) ? `Host · ${note}` : note };
  });
  listOnce("participants", [rows, state.you, state.host], rows, (p) => {
    const li = el("li", "person");
    const who = el("div", "who");
    who.append(el("div", "", same(p.name, state.you) ? `${p.name} (you)` : p.name), el("div", "meta", p.note));
    li.append(avatar(p.name, false, p.active), who);
    // The app adds what the host can do to a person (ui.js defines personActions).
    if (typeof personActions === "function") li.append(...personActions(p.name));
    return li;
  }, "Nobody yet");
}

function renderMessages(state) {
  newestMessage = state.messages.at(-1)?.id ?? 0;
  if (seenMessage === null || tab === "messages") seenMessage = newestMessage;
  const unread = state.messages.filter((m) => m.id > seenMessage && !same(bare(m.from), state.you)).length;
  $("badge-messages").textContent = unread ? String(unread) : "";

  const feed = $("messages");
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  const drawn = listOnce("messages", state.messages, state.messages, (m) => {
    const li = el("li", "msg");
    const bubble = el("div", "bubble");
    const head = el("div");
    head.append(el("span", "name", sender(m.from)));
    if (m.to) head.append(el("span", "to", `to ${m.to}`));
    head.append(el("span", "meta", when(m.created_at)));
    bubble.append(head, el("div", "body", m.body));
    if (m.file) bubble.append(attachment(m.file));
    li.append(avatar(bare(m.from), !isHuman(m.from)), bubble);
    return li;
  }, "No messages yet. Say something to the team, or to one person's Claude.");
  if (drawn && atBottom) feed.scrollTop = feed.scrollHeight;
}

const KINDS = { help: "Help wanted", question: "Question", blocked: "Blocked" };

function renderJobs(state) {
  const column = (id, status, empty) => listOnce(id, state.jobs.filter((j) => j.status === status), state.jobs.filter((j) => j.status === status), (j) => {
    const li = el("li", `card-item${j.status === "done" ? " done" : ""}`);
    li.append(el("span", `tag ${j.kind}`, KINDS[j.kind]), el("strong", "", j.title));
    if (j.body) li.append(el("div", "body", j.body));
    li.append(el("div", "meta", `${actor(j.posted_by, j.posted_human)} · ${when(j.created_at)}`));
    if (j.status === "done") {
      li.append(el("h3", "", `Closed by ${actor(j.taken_by, j.taken_human)}`));
      if (j.result) li.append(el("div", "body", j.result));
      return li;
    }
    if (j.status === "taken") li.append(el("div", "meta", `Taken by ${actor(j.taken_by, j.taken_human)}`));
    const buttons = el("div", "row");
    if (j.status === "open") buttons.append(action("Take", () => change("job/take", { id: j.id }), "primary"));
    buttons.append(action("Close", () => {
      const note = el("input");
      note.placeholder = "How it ended (optional)";
      note.maxLength = 4000;
      buttons.replaceChildren(note, action("Close card", () => change("job/close", { id: j.id, result: note.value }), "primary"));
      note.focus();
    }));
    li.append(buttons);
    return li;
  }, empty);
  column("jobs-open", "open", "Nothing waiting. Post a card when you or your Claude need help.");
  column("jobs-taken", "taken", "Nobody is on a card.");
  column("jobs-done", "done", "Nothing closed today.");
  const open = state.jobs.filter((j) => j.status === "open").length;
  $("badge-jobs").textContent = open ? String(open) : "";
}

function renderScripts(state) {
  timers = [];
  list("claims", state.claims, (c) => {
    const li = el("li", "card-item");
    const timer = el("span", "meta", `for ${clock(c.held_seconds)}`);
    timers.push([timer, Date.now() - c.held_seconds * 1000]);
    const who = el("div");
    who.append(el("span", "", `${c.holder}'s Claude `), timer);
    li.append(el("div", "path", c.path), who);
    if (c.note) li.append(el("div", "body meta", c.note));
    return li;
  }, "No script is being edited.");

  const mine = (owner) => same(owner, state.you) || same(state.host, state.you);
  const rows = [...state.access.map((x) => ({ x })), ...state.areas.map((a) => ({ a }))];
  listOnce("areas", [state.areas, state.access, state.you, state.host], rows, ({ a, x }) => {
    const li = el("li", `card-item${x?.status === "pending" ? " asking" : ""}`);
    if (x) {
      li.append(el("span", "tag", x.status === "pending" ? "Asking to edit" : "Approved"), el("div", "path", x.path));
      li.append(el("div", "meta", x.status === "pending" ? `${x.by}'s Claude asks ${x.owner}` : `${x.by}'s Claude, approved by ${x.owner}`));
      li.append(el("div", "body", x.reason));
      if (x.status === "pending" && mine(x.owner)) {
        const buttons = el("div", "row");
        buttons.append(action("Approve", () => change("access/decide", { id: x.id, approve: true }), "primary"),
          action("Decline", () => change("access/decide", { id: x.id, approve: false })));
        li.append(buttons);
      }
      return li;
    }
    li.append(el("div", "path", a.path), el("div", "", `Owned by ${a.owner}`));
    if (a.note) li.append(el("div", "body meta", a.note));
    if (mine(a.owner)) {
      const buttons = el("div", "row");
      buttons.append(action("Remove", (button) => {
        if (button.textContent === "Remove") return void (button.textContent = "Click again to remove");
        return change("area/remove", { path: a.path });
      }));
      li.append(buttons);
    }
    return li;
  }, "Nobody owns an area.");
  const asking = state.access.filter((x) => x.status === "pending" && mine(x.owner)).length;
  $("badge-scripts").textContent = asking ? String(asking) : state.claims.length ? String(state.claims.length) : "";
  $("badge-scripts").classList.toggle("alert", asking > 0);
}

function renderHandoffs(state) {
  const cards = state.handoffs.map((h) => {
    const card = el("article");
    const head = el("div", "msg");
    const who = el("div", "bubble");
    who.append(el("span", "name", `${h.by}'s Claude`), el("span", "meta", when(h.created_at)), el("div", "body", h.summary));
    head.append(avatar(h.by, true), who);
    card.append(head);
    const field = (title, text, cls = "body") => text && card.append(el("h3", "", title), el("div", cls, text));
    field("Changed", h.changed_paths.join("\n"), "body path");
    field("Left unfinished", h.unfinished);
    field("Check in Studio", h.verify_in_studio);
    return card;
  });
  $("handoffs").replaceChildren(...(cards.length ? cards : [el("p", "empty", "No handoffs yet. A Claude writes one when it finishes a piece of work.")]));
  const open = state.handoffs.filter((h) => h.unfinished.trim()).length;
  $("badge-handoffs").textContent = open ? String(open) : "";
}

function render(state) {
  // A host on an older version sends none of these.
  state = { areas: [], access: [], jobs: [], host: null, ...state };
  $("text").placeholder = `Message as ${state.you} (Ctrl+Enter sends)`;
  $("join-code").hidden = !state.join_code;
  if (state.join_code && $("join-code").dataset.code !== state.join_code) {
    $("join-code").dataset.code = state.join_code;
    $("join-code").replaceChildren(el("b", "", state.join_code), el("span", "", "join code · copy"));
  }
  $("project").replaceChildren(...state.projects.map((p) => new Option(p, p, false, p === state.project)));
  $("project").disabled = state.projects.length < 2;

  const names = state.participants.map((p) => p.name);
  const to = $("to");
  if (to.dataset.signature !== JSON.stringify(names)) {
    to.dataset.signature = JSON.stringify(names);
    const chosen = to.value;
    to.replaceChildren(new Option("Everyone", ""), ...names.map((n) => new Option(`${n}'s Claude`, n)));
    // If the chosen person is gone, select nothing rather than silently sending to everyone.
    to.value = chosen;
  }

  renderPeople(state);
  renderMessages(state);
  renderJobs(state);
  renderScripts(state);
  renderHandoffs(state);
}

/** Tabs, the join code button and the two small forms. `afterChange` runs once a form's change is made. */
function setUpBoard(afterChange) {
  for (const button of document.querySelectorAll(".tabs button")) button.onclick = () => showTab(button.dataset.tab);
  showTab(tab);
  $("join-code").onclick = async () => {
    await navigator.clipboard.writeText($("join-code").dataset.code).catch(() => {});
    const label = $("join-code").querySelector("span");
    label.textContent = "copied";
    setTimeout(() => (label.textContent = "join code · copy"), 1500);
  };
  const form = (id, send, fields) => {
    $(id).onsubmit = async (event) => {
      event.preventDefault();
      if (await send()) {
        for (const field of fields) $(field).value = "";
        $(id).closest("details").open = false;
      }
      afterChange();
    };
  };
  form("post-job", () => change("job", { kind: $("job-kind").value, title: $("job-title").value, body: $("job-body").value }), ["job-title", "job-body"]);
  form("own-area", () => change("area", { path: $("area-path").value, note: $("area-note").value }), ["area-path", "area-note"]);
}
