"use strict";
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

let source = null;
let poll = null;
let tick = null;
let timers = []; // [element, epoch ms the claim started, by this browser's clock]

let failures = 0;

// Two failures in a row, so a single dropped request does not raise the alarm.
function setReachable(ok) {
  failures = ok ? 0 : failures + 1;
  const offline = failures >= 2;
  if (offline && $("offline").hidden) {
    $("offline").hidden = false;
    $("app").inert = true;
    $("close-tab").focus();
  } else if (ok) {
    $("offline").hidden = true;
    $("app").inert = false;
  }
}

function stopLive() {
  source?.close();
  clearInterval(poll);
  clearInterval(tick);
  source = poll = tick = null;
}

function showLogin() {
  stopLive();
  $("app").hidden = true;
  $("login").hidden = false;
}

// SSE first. Cloudflare quick tunnels buffer SSE, so poll if nothing arrives.
function startLive() {
  stopLive();
  const fallback = () => {
    source?.close();
    source = null;
    $("status").textContent = "Polling every 3s";
    poll ??= setInterval(refresh, 3000);
  };
  source = new EventSource("/api/stream");
  const timeout = setTimeout(() => source && fallback(), 4000);
  source.onmessage = () => {
    clearTimeout(timeout);
    $("status").textContent = "Live";
    refresh();
  };
  source.onerror = () => {
    clearTimeout(timeout);
    fallback();
  };
  tick = setInterval(() => {
    for (const [node, start] of timers) node.textContent = `held ${clock(Math.floor((Date.now() - start) / 1000))}`;
  }, 1000);
}

function list(id, items, render, empty) {
  $(id).replaceChildren(...(items.length ? items.map(render) : [el("li", "meta", empty)]));
}

// People show as their name; what their Claude sends shows as "name's Claude".
const sender = (from) => (from.endsWith(" (human)") ? from.slice(0, -" (human)".length) : `${from}'s Claude`);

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

async function refresh() {
  const project = $("project").value;
  try {
    const res = await fetch("/api/state" + (project ? `?project=${encodeURIComponent(project)}` : ""), { signal: AbortSignal.timeout(8000) });
    if (res.status === 401) {
      setReachable(true);
      return showLogin();
    }
    if (!res.ok) throw new Error();
    const state = await res.json();
    setReachable(true);
    $("login").hidden = true;
    $("app").hidden = false;
    render(state);
    if (!tick) startLive();
  } catch {
    $("status").textContent = "Hub unreachable";
    if (!$("app").hidden) setReachable(false);
  }
}

// A link from the app carries the name entered there, which cannot be changed here.
const appName = new URLSearchParams(location.hash.slice(1)).get("name");
$("viewer").value = appName || (localStorage.getItem("username") ?? "");
$("viewer").readOnly = !!appName;
$("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  const note = $("login-error");
  const fail = async (res) => (await res.json().catch(() => ({}))).error ?? "Request failed";
  $("ask").disabled = true;
  try {
    const username = $("viewer").value.trim();
    const res = await fetch("/api/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, kind: "dashboard" }),
    });
    if (!res.ok) throw new Error(await fail(res));
    const { id, secret } = await res.json();
    note.textContent = "Waiting for the host to approve...";
    for (;;) {
      await new Promise((r) => setTimeout(r, 3000));
      const check = await fetch(`/api/join/${id}`, { headers: { "x-join-secret": secret } });
      if (!check.ok) throw new Error(await fail(check));
      const { status } = await check.json();
      if (status === "denied") throw new Error("The host declined.");
      if (status === "approved") break;
    }
    note.textContent = "";
    localStorage.setItem("username", username);
    await refresh();
  } catch (e) {
    note.textContent = e.message;
  } finally {
    $("ask").disabled = false;
  }
});
$("logout").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  showLogin();
});
$("project").addEventListener("change", refresh);
$("close-tab").addEventListener("click", () => {
  window.close();
  // Browsers refuse to close some tabs; this only shows if the tab is still here.
  setTimeout(() => ($("close-note").textContent = "Your browser blocked that. Press Ctrl+W to close the tab."), 300);
});

$("compose").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = $("send-status");
  if ($("to").selectedIndex < 0) return void (status.textContent = "Choose who to send to");
  $("send").disabled = true;
  status.textContent = "";
  try {
    const res = await fetch("/api/human-message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: $("project").value, to: $("to").value || null, body: $("text").value }),
    });
    if (res.status === 401) return showLogin();
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Not sent");
    $("text").value = "";
    status.textContent = "Sent";
    await refresh();
  } catch (e) {
    status.textContent = e.message;
  } finally {
    $("send").disabled = false;
  }
});
$("text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.ctrlKey && !$("send").disabled) $("compose").requestSubmit();
});

// Show the form only after the hub says we are not logged in.
refresh().then(() => { if ($("app").hidden) $("login").hidden = false; });
