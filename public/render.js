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
const when = (ms) => new Date(ms).toLocaleString();
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

let timers = []; // [element, epoch ms the claim started, by this computer's clock]

/** Call once a second so claim timers count up between refreshes. */
function tickClaims() {
  for (const [node, start] of timers) node.textContent = `held ${clock(Math.floor((Date.now() - start) / 1000))}`;
}

function list(id, items, render, empty) {
  $(id).replaceChildren(...(items.length ? items.map(render) : [el("li", "meta", empty)]));
}

// People show as their name; what their Claude sends shows as "name's Claude".
const sender = (from) => (from.endsWith(" (human)") ? from.slice(0, -" (human)".length) : `${from}'s Claude`);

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
function action(label, work) {
  const button = el("button", "", label);
  button.type = "button";
  button.onclick = async () => {
    button.disabled = true;
    await work(button);
    button.disabled = false;
  };
  return button;
}

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const actor = (name, human) => (human ? name : `${name}'s Claude`);
const KINDS = { help: "Help wanted", question: "Question", blocked: "Blocked" };

/**
 * Changes the board or an area as the person signed in. The page supplies boardAct(what, body), which resolves to an
 * error text or null: the web page posts to the hub, the app goes through its main process.
 */
async function change(what, body) {
  const error = await boardAct(what, body);
  $("board-status").textContent = error ?? "";
  return !error;
}

/** Redraws a list only when its data changed, so a half-typed note in it is not wiped every few seconds. */
function listOnce(id, data, items, render, empty) {
  const signature = JSON.stringify(data);
  if ($(id).dataset.signature === signature) return;
  $(id).dataset.signature = signature;
  list(id, items, render, empty);
}

function renderAreas(state) {
  const mine = (owner) => same(owner, state.you) || same(state.host, state.you);
  const rows = [...state.access.map((x) => ({ x })), ...state.areas.map((a) => ({ a }))];
  listOnce("areas", [state.areas, state.access, state.you, state.host], rows, ({ a, x }) => {
    const li = el("li", x?.status === "pending" ? "asking" : "");
    if (x) {
      li.append(el("div", "path", x.path));
      li.append(el("div", "", x.status === "pending" ? `${x.by}'s Claude asks ${x.owner} to edit this` : `${x.by}'s Claude may edit this (approved by ${x.owner})`));
      li.append(el("div", "body", x.reason));
      if (x.status === "pending" && mine(x.owner)) {
        li.append(action("Approve", () => change("access/decide", { id: x.id, approve: true })),
          action("Decline", () => change("access/decide", { id: x.id, approve: false })));
      }
      return li;
    }
    li.append(el("div", "path", a.path), el("strong", "", `${a.owner} `), el("span", "meta", "ask before editing"));
    if (a.note) li.append(el("div", "body", a.note));
    if (mine(a.owner)) {
      li.append(action("Remove", (button) => {
        if (button.textContent === "Remove") return void (button.textContent = "Click again to remove");
        return change("area/remove", { path: a.path });
      }));
    }
    return li;
  }, "Nobody owns an area");
}

function renderJobs(state) {
  listOnce("jobs", state.jobs, state.jobs, (j) => {
    const li = el("li", j.status === "done" ? "done" : j.kind);
    li.append(el("div", "meta", `${KINDS[j.kind]} · ${actor(j.posted_by, j.posted_human)} · ${when(j.created_at)}`), el("strong", "", j.title));
    if (j.body) li.append(el("div", "body", j.body));
    if (j.status === "done") {
      li.append(el("div", "meta", `Closed by ${actor(j.taken_by, j.taken_human)}`));
      if (j.result) li.append(el("div", "body", j.result));
      return li;
    }
    if (j.status === "taken") li.append(el("div", "meta", `Taken by ${actor(j.taken_by, j.taken_human)}`));
    const buttons = el("div", "row");
    if (j.status === "open") buttons.append(action("Take", () => change("job/take", { id: j.id })));
    buttons.append(action("Close", () => {
      const note = el("input");
      note.placeholder = "How it ended (optional)";
      note.maxLength = 4000;
      buttons.replaceChildren(note, action("Close card", () => change("job/close", { id: j.id, result: note.value })));
      note.focus();
    }));
    li.append(buttons);
    return li;
  }, "No cards. Post one when you or your Claude need help.");
}

/** The two small forms: post a card, and mark an area as yours. */
function setUpBoard(afterChange) {
  $("post-job").onsubmit = async (event) => {
    event.preventDefault();
    if (await change("job", { kind: $("job-kind").value, title: $("job-title").value, body: $("job-body").value })) {
      $("job-title").value = $("job-body").value = "";
    }
    afterChange();
  };
  $("own-area").onsubmit = async (event) => {
    event.preventDefault();
    if (await change("area", { path: $("area-path").value, note: $("area-note").value })) $("area-path").value = $("area-note").value = "";
    afterChange();
  };
}

function render(state) {
  // A host on an older version sends none of these.
  state = { areas: [], access: [], jobs: [], host: null, ...state };
  renderAreas(state);
  renderJobs(state);
  $("text").placeholder = `Message as ${state.you} (Ctrl+Enter sends)`;
  $("join-code").hidden = !state.join_code;
  $("join-code").textContent = `Join code: ${state.join_code}`;
  $("project").replaceChildren(...state.projects.map((p) => new Option(p, p, false, p === state.project)));

  list("participants", state.participants, (p) => {
    const s = p.seconds_since_seen;
    const active = s !== null && s < 300;
    const li = el("li", "", `${active ? "🟢" : "⚪"} ${p.name} `);
    li.append(el("span", "meta", s === null ? "not seen since hub start" : active ? "active" : `seen ${Math.round(s / 60)} min ago`));
    return li;
  }, "No participants yet");

  const names = state.participants.map((p) => p.name);
  const to = $("to");
  if (to.dataset.signature !== JSON.stringify(names)) {
    to.dataset.signature = JSON.stringify(names);
    const chosen = to.value;
    to.replaceChildren(new Option("Everyone", ""), ...names.map((n) => new Option(n, n)));
    // If the chosen person is gone, select nothing rather than silently sending to everyone.
    to.value = chosen;
  }

  timers = [];
  list("claims", state.claims, (c) => {
    const li = el("li");
    const timer = el("span", "meta", `held ${clock(c.held_seconds)}`);
    timers.push([timer, Date.now() - c.held_seconds * 1000]);
    li.append(el("div", "path", c.path), el("strong", "", c.holder + " "), timer);
    if (c.note) li.append(el("div", "body", c.note));
    return li;
  }, "Nothing claimed");

  const feed = $("messages");
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  const signature = JSON.stringify(state.messages);
  if (feed.dataset.signature !== signature) {
    feed.dataset.signature = signature;
    list("messages", state.messages, (m) => {
      const li = el("li");
      li.append(el("div", "meta", `${sender(m.from)} → ${m.to ?? "everyone"} · ${when(m.created_at)}`), el("div", "body", m.body));
      if (m.file) li.append(attachment(m.file));
      return li;
    }, "No messages");
    if (atBottom) feed.scrollTop = feed.scrollHeight;
  }

  const cards = state.handoffs.map((h) => {
    const card = el("article");
    card.append(el("div", "meta", `${h.by} · ${when(h.created_at)}`));
    const field = (title, text, cls = "body") => card.append(el("h3", "", title), el("div", cls, text || "—"));
    field("Summary", h.summary);
    field("Changed paths", h.changed_paths.join("\n"), "body path");
    field("Unfinished", h.unfinished);
    field("Verify in Studio", h.verify_in_studio);
    return card;
  });
  $("handoffs").replaceChildren(...(cards.length ? cards : [el("p", "meta", "No handoffs yet")]));
}
