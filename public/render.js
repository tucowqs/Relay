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

function render(state) {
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
