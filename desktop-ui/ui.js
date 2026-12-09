"use strict";
// $, el(), render() and tickClaims() come from ../public/render.js, shared with the hub's own web page.
let filled = false;
let hosting = false;
let me = "";

/** Used by render.js: what the host can do to a person in the People list. */
function personActions(person) {
  if (!hosting || person.toLowerCase() === me.toLowerCase()) return [];
  const button = el("button", "quiet", "Remove");
  button.type = "button";
  button.onclick = async () => {
    if (button.textContent === "Remove") return void (button.textContent = "Sure?");
    await call("revoke", person).catch(() => {});
    say(`${person} removed.`);
    refresh();
  };
  return [button];
}

function say(text, isError = false) {
  $("message").textContent = text;
  $("message").className = isError ? "error" : "";
  if (text) window.scrollTo(0, 0);
}

async function call(action, arg) {
  const result = await window.hub.call(action, arg);
  if (!result.ok) {
    say(result.error, true);
    throw new Error(result.error);
  }
  return result.value;
}

/** A row with a line of text and buttons: [label, work]. */
function row(text, ...buttons) {
  const li = el("li");
  li.append(el("span", "", text), ...buttons.map(([label, work]) => {
    const button = el("button", "", label);
    button.type = "button";
    button.onclick = () => work(button);
    return button;
  }));
  return li;
}

// One window, two screens: the first screen until you host or join, then the dashboard.
async function refresh() {
  const s = await call("state");
  $("update").hidden = !s.update;
  $("update").textContent = `Update available (${s.update}): restart to update`;
  if (!filled) {
    $("host-project").value = s.project;
    $("my-name").value = s.myName;
    $("list-publicly").checked = s.listPublicly;
    $("server-user").value = s.myName;
    $("code").value = s.lastJoinedCode;
    show(s.hostedBefore ? "host" : "join");
    filled = true;
  }
  const inside = s.running || s.joinedCode !== null;
  const entering = inside && $("app").hidden;
  $("setup").hidden = inside;
  $("app").hidden = !inside;
  hosting = s.running;
  me = s.myName;
  $("stop").hidden = !s.running;
  $("stand-in").checked = s.standIn;
  $("claude-calls").checked = s.claudeCalls;
  if (!inside) showCall(null);
  $("host-panel").hidden = !s.running || !s.requests.length;
  $("leave").hidden = s.running;
  $("hub-note").textContent = s.running ? s.problem ?? s.codeProblem ?? (s.code ? "" : "Getting a join code...") : "";
  const decide = (id, approve) => async () => {
    await call("decide", { id, approve }).catch(() => {});
    refresh();
  };
  $("requests").replaceChildren(...s.requests.map((r) => {
    const what = r.kind === "dashboard" ? `${r.username} wants to view the dashboard in a browser (read all messages and send)`
      : r.replaces ? `${r.username} wants to join. This REPLACES the existing "${r.username}".`
      : `${r.username} wants to join`;
    return row(what, ["Approve", decide(r.id, true)], ["Decline", decide(r.id, false)]);
  }));
  if (entering) watch();
  if (!inside && !$("host").hidden) loadSaved();
}

/** "3 days ago", "just now": when a server was last hosted. */
function ago(ms) {
  if (!ms) return "before this list existed";
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (minutes < 2) return "just now";
  if (minutes < 120) return `${minutes} minutes ago`;
  if (minutes < 2880) return `${Math.round(minutes / 60)} hours ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The servers hosted before that had something in them, each with a button to host it again. */
async function loadSaved() {
  const result = await window.hub.call("savedServers");
  const servers = result.ok ? result.value : [];
  $("saved-card").hidden = !servers.length;
  const signature = JSON.stringify(servers);
  if ($("saved").dataset.signature === signature) return; // keeps a half-pressed Remove while the list refreshes
  $("saved").dataset.signature = signature;
  $("saved").replaceChildren(...servers.map((server) => {
    const li = el("li", "saved");
    const what = el("div", "what");
    const stats = server.stats ?? {};
    const bits = [count(stats.messages ?? 0, "message"), count(stats.members ?? 0, "member"),
      ...(stats.claims ? [count(stats.claims, "claim")] : []), ...(stats.handoffs ? [count(stats.handoffs, "handoff")] : []),
      server.public ? "public" : "private", `hosted ${ago(server.lastHosted)}`];
    what.append(el("strong", "", server.project), el("div", "hint", bits.join(" · ")));
    const again = el("button", "primary", "Host again");
    again.type = "button";
    again.onclick = async () => {
      again.disabled = true;
      say("Starting...");
      try {
        say(await call("rehost", server.id));
      } catch { /* already shown */ }
      again.disabled = false;
      refresh();
    };
    const forget = el("button", "quiet", "Remove");
    forget.type = "button";
    forget.title = "Takes it off this list. Its data stays on this computer.";
    forget.onclick = async () => {
      if (forget.textContent === "Remove") return void (forget.textContent = "Sure?");
      await call("forgetServer", server.id).catch(() => {});
      loadSaved();
    };
    li.append(what, again, forget);
    return li;
  }));
}

// The dashboard is read through the app, so it needs no browser and no second request to join.
let watching = false;
async function watch() {
  if ($("app").hidden || watching) return;
  watching = true;
  const result = await window.hub.call("dashboard");
  watching = false;
  if ($("app").hidden) return;
  const problem = result.ok ? result.value.problem : result.error;
  $("problem").hidden = !problem;
  $("problem").textContent = problem ?? "";
  $("board").inert = !!problem;
  $("status").textContent = problem ? "Disconnected" : "Live";
  $("status").classList.toggle("live", !problem);
  if (!problem) {
    render(result.value.state);
    showCall(result.value.state);
  }
}
setInterval(watch, 3000);
setInterval(tickClaims, 1000);

setUpCompose(async ({ to, body, file }) => {
  const sent = file && { name: file.name, data: new Uint8Array(await file.arrayBuffer()) };
  const result = await window.hub.call("sendMessage", { to, body, file: sent });
  if (!result.ok) return result.error;
  watch();
  return null;
});

// A file dropped anywhere on the dashboard is attached to the message; Enter still has to be pressed.
const draggingFiles = (e) => e.dataTransfer.types.includes("Files");
const canAttach = () => !$("app").hidden && !$("board").inert;
let dragDone = null;

function markDrop(on) {
  clearTimeout(dragDone);
  $("compose").classList.toggle("dropping", on);
}

document.addEventListener("dragover", (e) => {
  if (!draggingFiles(e)) return; // dragged text still works as usual
  e.preventDefault();
  e.dataTransfer.dropEffect = canAttach() ? "copy" : "none";
  if (!canAttach()) return;
  markDrop(true);
  // dragover repeats while the file is over the window, so silence means it left or was cancelled.
  dragDone = setTimeout(markDrop, 200, false);
});

document.addEventListener("drop", (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  markDrop(false);
  if (!canAttach()) return;
  const status = $("send-status");
  const { files, items } = e.dataTransfer;
  if (files.length !== 1) return void (status.textContent = "One file per message. Zip several files first.");
  if (items[0].webkitGetAsEntry()?.isDirectory) return void (status.textContent = "Zip a folder before attaching it");
  if (files[0].size > 50 * 1024 * 1024) return void (status.textContent = "Files can be up to 50 MB");
  $("file").files = files;
  status.textContent = "";
  showAttached();
  $("compose").scrollIntoView({ block: "nearest" });
  $("text").focus();
});

/** Used by render.js to show an attached picture. */
async function loadPicture(file) {
  const result = await window.hub.call("readFile", file.id);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** Used by render.js for the job board. */
async function boardAct(what, body) {
  const { file, ...rest } = body; // an approval may carry a mockup image
  const sent = file && { name: file.name, data: new Uint8Array(await file.arrayBuffer()) };
  const result = await window.hub.call("board", { what, body: rest, file: sent });
  if (result.ok) await watch();
  return result.ok ? null : result.error;
}
setUpBoard(() => {});

/** Used by render.js for the button on an attached file. */
async function saveFile(file) {
  const result = await window.hub.call("saveFile", { id: file.id, name: file.name });
  if (!result.ok) say(result.error, true);
}

function show(tab) {
  for (const name of ["host", "join"]) {
    $(name).hidden = name !== tab;
    $(`tab-${name}`).setAttribute("aria-pressed", String(name === tab));
  }
  if (tab === "join") loadServers();
  else loadSaved();
}

// Buttons are disabled while working so a double click cannot run an action twice.
function on(id, work) {
  $(id).onclick = async () => {
    $(id).disabled = true;
    say("");
    try {
      await work();
    } catch { /* already shown */ }
    $(id).disabled = false;
    refresh();
  };
}

async function loadServers(quiet) {
  if (quiet !== true) $("servers-note").textContent = "Loading...";
  const result = await window.hub.call("servers");
  $("servers-note").textContent = !result.ok ? result.error : result.value.length ? "Click a server to fill in its code." : "No public servers.";
  $("servers").replaceChildren(...(result.ok ? result.value : []).map((server) => row(`${server.name} (${server.code})`, ["Use this code", () => {
    $("code").value = server.code;
    $("server-user").focus();
  }])));
}
$("refresh-servers").onclick = loadServers;
$("join-form").onsubmit = async (event) => {
  event.preventDefault();
  $("server-join").disabled = true;
  say("Asking the host. Wait for them to approve...");
  try {
    say(await call("joinServer", { code: $("code").value, username: $("server-user").value }));
  } catch { /* already shown */ }
  $("server-join").disabled = false;
  refresh();
};
// Join requests expire without an event, so keep the host's list current.
setInterval(() => {
  refresh();
  // A stale list offers codes that no longer exist.
  if (!$("setup").hidden && !$("join").hidden) loadServers(true);
}, 15000);
$("tab-host").onclick = () => show("host");
$("tab-join").onclick = () => show("join");
on("start", async () => say(await call("start",
  { project: $("host-project").value, myName: $("my-name").value, listPublicly: $("list-publicly").checked })));
on("stop", () => call("stop"));
on("update", () => call("update"));
on("leave", () => call("leave"));
$("stand-in").onchange = () => call("setStandIn", $("stand-in").checked).catch(() => {});
$("claude-calls").onchange = () => call("setClaudeCalls", $("claude-calls").checked).catch(() => {});
window.hub.onChange(refresh);
window.hub.onNotice((text) => say(text));
$("message").onclick = () => say("");
refresh();
