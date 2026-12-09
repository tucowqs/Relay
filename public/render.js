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

/** A person's initial on their own colour. Every Claude has the Claude picture (style.css) unless it chose its own. All are round. */
function avatar(name, bot = false, active = false) {
  let sum = 0;
  for (const c of name.toLowerCase()) sum += c.charCodeAt(0);
  return el("div", `avatar h${sum % 6}${bot ? " bot" : ""}${active ? " on" : ""}`, bot ? "" : name.slice(0, 1).toUpperCase());
}

/** The picture a Claude chose for itself; the Claude picture until it loads, or if it cannot. */
function chosenAvatar(file) {
  const node = el("div", "avatar bot");
  const type = PICTURE[file.name.split(".").pop().toLowerCase()];
  if (!type) return node;
  if (!pictures.has(file.id)) {
    pictures.set(file.id, loadPicture(file).then((bytes) => URL.createObjectURL(new Blob([bytes], { type }))));
    pictures.get(file.id).catch(() => pictures.delete(file.id));
  }
  pictures.get(file.id).then((url) => { node.style.backgroundImage = `url("${url}")`; }, () => {});
  return node;
}

const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

const PICTURE = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const MAX_PICTURE_BYTES = 15 * 1024 * 1024;
const pictures = new Map(); // file id -> promise of an object URL, so a redraw does not fetch a picture again

/**
 * An attached picture, shown in the message. The page supplies loadPicture(file), which resolves to the file's bytes.
 * The bytes come from another person, so they are only ever given to an <img>, under the type its name says.
 */
function picture(file) {
  const type = PICTURE[file.name.split(".").pop().toLowerCase()];
  if (!type || file.size > MAX_PICTURE_BYTES) return null;
  if (!pictures.has(file.id)) {
    pictures.set(file.id, loadPicture(file).then((bytes) => URL.createObjectURL(new Blob([bytes], { type }))));
    pictures.get(file.id).catch(() => pictures.delete(file.id)); // try again at the next redraw
  }
  const img = el("img", "picture");
  img.alt = file.name;
  img.hidden = true;
  img.onclick = () => enlarge(img);
  pictures.get(file.id).then((url) => {
    img.src = url;
    img.hidden = false;
  }, () => {});
  return img;
}

/** A picture in the middle of the window, with the rest blurred behind it. A click or Escape closes it. */
function enlarge(picture) {
  const view = el("dialog", "lightbox");
  const img = el("img");
  img.src = picture.src;
  img.alt = picture.alt;
  view.append(img);
  view.onclick = () => view.close();
  view.onclose = () => view.remove();
  document.body.append(view);
  view.showModal();
}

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
 * Changes the board as the person signed in. The page supplies boardAct(what, body), which resolves to an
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
    const claude = p.claude_name ? `${p.claude_name}` : "Claude";
    const note = s === null ? "not seen yet" : active ? `${claude} active` : s < 3600 ? `${claude} idle ${Math.round(s / 60)} min` : `${claude} idle`;
    return { name: p.name, active, note: same(p.name, state.host) ? `Host · ${note}` : note };
  });
  // Approved members who are not connected right now stay listed, so the host can still remove them.
  for (const m of state.members ?? []) {
    if (!rows.some((r) => same(r.name, m)) && !same(m, state.host)) rows.push({ name: m, active: false, note: "Member · not connected" });
  }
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
    // A Claude that picked its own name shows it, with whose Claude it is beside it.
    head.append(el("span", "name", m.from_claude ? `${m.from_claude} · ${sender(m.from)}` : sender(m.from)));
    head.append(el("span", "meta", when(m.created_at)));
    bubble.append(head, messageBody(m));
    if (m.file) bubble.append(...[picture(m.file), attachment(m.file)].filter(Boolean));
    li.append(m.from_picture ? chosenAvatar(m.from_picture) : avatar(bare(m.from), !isHuman(m.from)), bubble);
    return li;
  }, "No messages yet. Say something to the team, or to one person's Claude.");
  if (drawn && atBottom) feed.scrollTop = feed.scrollHeight;
}

/** A message's text with each @mention marked. Recipients count even after they have left. */
function messageBody(m) {
  const node = el("div", "body");
  let done = 0;
  for (const { name, at, end } of mentions(m.body, [...people, ...(m.to ? [m.to] : []), ...(m.also ?? [])])) {
    node.append(m.body.slice(done, at), el("span", "mention", mentionLabel(name)));
    done = end;
  }
  node.append(m.body.slice(done));
  return node;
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
    if (j.stale) {
      li.classList.add("stale");
      li.append(el("div", "stale-note", j.stale_reason === "left" ? `${j.taken_by} has left. Free this card or give it to someone else.` : `${j.taken_by} has not been seen for a day. Free this card or give it to someone else.`));
    }
    const buttons = el("div", "row");
    if (j.status === "open") buttons.append(action("Take", () => change("job/take", { id: j.id }), "primary"));
    // The host, whoever posted the card and whoever holds it may move it; the hub checks too.
    const mayMove = hostViewer || (j.posted_human && same(j.posted_by, signedIn)) || (j.taken_human && same(j.taken_by, signedIn));
    if (j.status === "taken" && mayMove) {
      buttons.append(action("Free", () => change("job/reassign", { id: j.id, to: null }), j.stale ? "primary" : ""));
      const pick = action("Reassign", () => {
        const choose = el("select");
        choose.setAttribute("aria-label", "Give the card to");
        choose.append(...directory.filter((p) => !same(p.name, j.taken_by)).map((p) => new Option(`${p.name}'s Claude`, p.name)));
        buttons.replaceChildren(choose, action("Give card", () => change("job/reassign", { id: j.id, to: choose.value }), "primary"));
      });
      buttons.append(pick);
    }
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

  $("badge-scripts").textContent = state.claims.length ? String(state.claims.length) : "";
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

/** What each Claude is doing right now, one plain line each, in a section of its own. */
function renderStatuses(state) {
  const lines = state.statuses ?? [];
  $("statuses-panel").hidden = !lines.length;
  listOnce("statuses", lines, lines, (l) => {
    const li = el("li", "status");
    const body = el("div", "who");
    body.append(el("div", "", l.claude_name ? `${l.claude_name} · ${l.name}'s Claude` : `${l.name}'s Claude`), el("div", "line", l.text));
    li.append(avatar(l.name, true), body);
    return li;
  }, "");
}

function renderApprovals(state) {
  const items = state.approvals ?? [];
  listOnce("approvals", items, items, (a) => {
    const li = el("li", "card-item approval");
    li.append(el("span", "tag approved", "Approved"), el("strong", "", a.title));
    if (a.file) li.append(...[picture(a.file), attachment(a.file)].filter(Boolean));
    li.append(el("div", "meta", `Approved by ${a.approved_by} · ${when(a.created_at)} · recorded by ${a.recorded_by}`));
    if (a.note) li.append(el("div", "body", a.note));
    return li;
  }, "Nothing approved yet. When an owner approves a mockup, record it here so it is on file.");
  $("badge-approvals").textContent = items.length ? String(items.length) : "";
}

function render(state) {
  // A host on an older version sends none of these.
  state = { jobs: [], host: null, ...state };
  $("text").placeholder = `Message as ${state.you}. Type @ to ask someone's Claude`;
  $("join-code").hidden = !state.join_code;
  if (state.join_code && $("join-code").dataset.code !== state.join_code) {
    $("join-code").dataset.code = state.join_code;
    $("join-code").replaceChildren(el("b", "", state.join_code), el("span", "", "join code · copy"));
  }
  // The app is in one server, so it only names it; the web page of a hub with several projects can switch.
  if ($("project").tagName === "SELECT") {
    $("project").replaceChildren(...state.projects.map((p) => new Option(p, p, false, p === state.project)));
    $("project").disabled = state.projects.length < 2;
  } else $("project").textContent = state.project ?? "";

  directory = state.participants.map((p) => ({ name: p.name, claude: p.claude_name ?? null, handles: p.handles ?? [p.name] }));
  people = directory.flatMap((p) => p.handles);
  signedIn = state.you;
  hostViewer = !!state.you_are_host;

  renderPeople(state);
  renderStatuses(state);
  renderApprovals(state);
  renderMessages(state);
  renderJobs(state);
  renderScripts(state);
  renderHandoffs(state);
}

let people = []; // every name that can be @mentioned: each person's own, the one their Claude picked, and old ones
let directory = []; // [{ name, claude, handles }] one per person
let signedIn = ""; // who is signed in
let hostViewer = false; // whether they are the host

/** The person a handle belongs to, as the hub knows them. */
const ownerOf = (handle) => directory.find((p) => p.handles.some((h) => same(h, handle)))?.name ?? handle;
/** How a mention shows: the name a Claude picked as it is, anyone else's as "name's Claude". */
const mentionLabel = (handle) => (directory.some((p) => p.claude && p.handles.some((h) => same(h, handle)) && !same(p.name, handle)) ? `@${handle}` : `@${handle}'s Claude`);

/**
 * Each "@name" or "@name's Claude" in a message and where it is. Longest names first, so "@Sam Lee" is not read as
 * "@Sam".
 */
function mentions(body, names = people) {
  const found = [];
  const longest = [...names].sort((a, b) => b.length - a.length);
  for (const { index } of body.matchAll(/(?<!\S)@/g)) {
    const rest = body.slice(index + 1);
    const name = longest.find((n) => same(rest.slice(0, n.length), n) && !/^[\w-]/.test(rest.slice(n.length)));
    if (!name) continue;
    const suffix = /^['’]s Claude(?![\w-])/i.exec(rest.slice(name.length));
    found.push({ name, at: index, end: index + 1 + name.length + (suffix?.[0].length ?? 0) });
  }
  return found;
}

let attachedUrl = null;

/** The chosen file, shown inside the message box above the text: a picture as itself, anything else by name. */
function showAttached() {
  const file = $("file").files[0];
  if (attachedUrl) URL.revokeObjectURL(attachedUrl);
  attachedUrl = null;
  $("attached").hidden = !file;
  if (!file) return $("attached").replaceChildren();
  const type = PICTURE[file.name.split(".").pop().toLowerCase()];
  let shown;
  if (type && file.size <= MAX_PICTURE_BYTES) {
    attachedUrl = URL.createObjectURL(file);
    shown = el("img");
    shown.src = attachedUrl;
    shown.alt = file.name;
    shown.title = file.name;
    shown.onclick = () => enlarge(shown);
  } else shown = el("span", "file", `📎 ${file.name} (${sizeText(file.size)})`);
  const remove = el("button", "remove", "×");
  remove.type = "button";
  remove.title = "Remove the file";
  remove.onclick = () => {
    $("file").value = "";
    showAttached();
    $("text").focus();
  };
  $("attached").replaceChildren(shown, remove);
  $("text").focus();
}

/**
 * The message box: Enter sends (Shift+Enter starts a new line), the clip attaches a file and "@name" asks that
 * person's Claude. The page supplies send({ to, body, file }), which resolves to an error text or null.
 */
function setUpCompose(send) {
  const text = $("text");
  const status = $("send-status");
  let sending = false;
  let choices = []; // people offered for the "@..." being typed
  let chosen = 0;
  let start = 0; // where that "@" is

  const close = () => {
    choices = [];
    $("mentions").hidden = true;
  };
  const pick = (person) => {
    // The name a Claude picked is what gets typed, so the @ matches what everyone sees.
    text.setRangeText(person.claude ? `@${person.claude} ` : `@${person.name}'s Claude `, start, text.selectionStart, "end");
    close();
    text.focus();
  };
  const draw = () => {
    $("mentions").hidden = !choices.length;
    $("mentions").replaceChildren(...choices.map((person, i) => {
      const li = el("li");
      li.append(avatar(person.name, true), el("span", "", person.claude ? `@${person.claude}` : `@${person.name}'s Claude`));
      if (person.claude) li.append(el("span", "meta", `${person.name}'s Claude`));
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === chosen));
      li.onmousedown = (e) => {
        e.preventDefault(); // keeps the cursor in the message
        pick(person);
      };
      return li;
    }));
  };
  const suggest = () => {
    const typed = /(?<!\S)@([^@\n]{0,40})$/.exec(text.value.slice(0, text.selectionStart));
    if (!typed) return close();
    start = typed.index;
    choices = directory.filter((p) => p.handles.some((h) => h.toLowerCase().startsWith(typed[1].toLowerCase())));
    chosen = 0;
    draw();
  };

  text.oninput = suggest;
  text.onclick = suggest;
  text.onblur = close;
  text.onkeydown = (e) => {
    if (e.isComposing) return;
    if (choices.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        chosen = (chosen + (e.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length;
        return draw();
      }
      if (e.key === "Escape") return close();
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        return pick(choices[chosen]);
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("compose").requestSubmit();
    }
  };
  $("clip").onclick = () => $("file").click();
  $("file").onchange = () => {
    status.textContent = "";
    showAttached();
  };
  $("compose").onsubmit = async (event) => {
    event.preventDefault();
    if (sending) return;
    let body = text.value;
    const file = $("file").files[0];
    if (!file && !body.trim()) return;
    if (file && file.size > 50 * 1024 * 1024) return void (status.textContent = "Files can be up to 50 MB");
    const found = mentions(body);
    const names = [...new Set(found.map((f) => ownerOf(f.name)))];
    // A message that opens with a name nobody has is a typo, not something to send to everyone.
    if (!names.length && /^\s*@(?!(all|everyone)\b)/i.test(body)) return void (status.textContent = "Nobody here has that name");
    // A name typed by hand is sent the way a picked one is: it is their Claude being asked.
    for (const f of found.reverse()) body = `${body.slice(0, f.at)}${mentionLabel(f.name)}${body.slice(f.end)}`;
    close();
    sending = true;
    $("clip").disabled = text.readOnly = true;
    status.textContent = file ? "Sending file..." : "";
    let error;
    try {
      error = await send({ to: names.length > 1 ? names : names[0] ?? null, body, file });
    } catch (e) {
      error = e.message;
    }
    sending = false;
    $("clip").disabled = text.readOnly = false;
    status.textContent = error ?? "";
    if (error) return;
    text.value = $("file").value = "";
    showAttached();
  };
}

/** Tabs, the join code button and the new-card form. `afterChange` runs once a form's change is made. */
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
  form("post-approval", () => {
    const file = $("approval-file").files[0];
    return change("approval", { title: $("approval-title").value, approved_by: $("approval-by").value, note: $("approval-note").value, file });
  }, ["approval-title", "approval-by", "approval-note", "approval-file"]);
}
