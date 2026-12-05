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

const CLOUDFLARED = "winget install --id Cloudflare.cloudflared";

/** Says who hosts next. A friend's Relay can take over only if it is open and cloudflared is installed there. */
function ifHostLeaves(s) {
  if (s.running) {
    return s.successors.length ? `If you leave, ${s.successors[0]}'s Relay takes over hosting and everyone stays connected.`
      : `If you leave, everyone is disconnected. A friend's Relay can take over if they keep it open and install cloudflared (in PowerShell: ${CLOUDFLARED}).`;
  }
  const next = s.line?.successors[0];
  const who = !next ? "If the host leaves, this server stops until they are back."
    : next === s.line.you ? "If the host leaves, your computer takes over hosting."
    : `If the host leaves, ${next}'s Relay takes over hosting.`;
  return s.canHost ? who : `${who} To let your computer take over, install cloudflared (in PowerShell: ${CLOUDFLARED}), then reopen Relay.`;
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
    show(s.hostedBefore ? "host" : "join");
    filled = true;
  }
  $("guard").checked = s.guard;
  const inside = s.running || s.joinedCode !== null;
  const entering = inside && $("app").hidden;
  $("setup").hidden = inside;
  $("app").hidden = !inside;
  hosting = s.running;
  me = s.myName;
  $("stop").hidden = !s.running;
  $("host-panel").hidden = !s.running || !s.requests.length;
  $("leave").hidden = s.running;
  $("hub-note").textContent = s.running ? s.problem ?? s.codeProblem ?? (s.code ? ifHostLeaves(s) : "Getting a join code...")
    : ifHostLeaves(s);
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
  if (!problem) render(result.value.state);
}
setInterval(watch, 3000);
setInterval(tickClaims, 1000);

$("compose").onsubmit = async (event) => {
  event.preventDefault();
  const status = $("send-status");
  if ($("to").selectedIndex < 0) return void (status.textContent = "Choose who to send to");
  const picked = $("file").files[0];
  if (!picked && !$("text").value.trim()) return void (status.textContent = "Write a message or attach a file");
  if (picked && picked.size > 50 * 1024 * 1024) return void (status.textContent = "Files can be up to 50 MB");
  $("send").disabled = true;
  status.textContent = picked ? "Sending file..." : "";
  const to = $("to").value || null; // read before the file, in case the choice changes meanwhile
  const file = picked && { name: picked.name, data: new Uint8Array(await picked.arrayBuffer()) };
  const result = await window.hub.call("sendMessage", { to, body: $("text").value, file });
  if (result.ok) $("text").value = $("file").value = "";
  status.textContent = result.ok ? "Sent" : result.error;
  $("send").disabled = false;
  watch();
};
$("text").onkeydown = (e) => {
  if (e.key === "Enter" && e.ctrlKey && !$("send").disabled) $("compose").requestSubmit();
};

// A file dropped anywhere on the dashboard is attached to the message; Send still has to be pressed.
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
  status.textContent = `Attached ${files[0].name}`;
  $("compose").scrollIntoView({ block: "nearest" });
  $("text").focus();
});

/** Used by render.js for the job board and owned areas. */
async function boardAct(what, body) {
  const result = await window.hub.call("board", { what, body });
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
$("guard").onchange = () => call("setGuard", $("guard").checked).catch(() => {}).finally(refresh);
window.hub.onChange(refresh);
window.hub.onNotice((text) => say(text));
$("message").onclick = () => say("");
refresh();
