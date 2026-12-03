"use strict";
const $ = (id) => document.getElementById(id);
let filled = false;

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

async function refresh() {
  const s = await call("state");
  if (!filled) {
    $("project").value = s.project;
    $("my-name").value = s.myName;
    $("list-publicly").checked = s.listPublicly;
    $("server-user").value = s.myName;
    $("code").value = s.joinedCode ?? "";
    show(s.joinedCode === null ? "host" : "join");
    filled = true;
  }
  $("start").disabled = $("my-name").disabled = $("project").disabled = $("list-publicly").disabled = s.running;
  $("stop").disabled = $("dashboard").disabled = !s.running;
  $("status").textContent = s.problem ?? (!s.running ? "Not hosting."
    : s.code ? "Hosting. Your join code is on the dashboard." : "Getting a join code...");
  $("code-problem").textContent = s.codeProblem ?? "";
  $("joined").hidden = s.joinedCode === null;
  $("joined-note").textContent = s.joinedCode ? `Server code ${s.joinedCode}` : "";
  $("requests").replaceChildren(...s.requests.map((r) => {
    const li = document.createElement("li");
    const what = r.kind === "dashboard" ? "view the dashboard (read all messages and send)" : "connect their Claude";
    const text = r.replaces ? `${r.username} wants to join. This REPLACES the existing "${r.username}".` : `${r.username} wants to ${what}`;
    const buttons = [["Approve", true], ["Decline", false]].map(([label, approve]) => {
      const button = document.createElement("button");
      button.textContent = label;
      button.onclick = async () => {
        await call("decide", { id: r.id, approve }).catch(() => {});
        refresh();
      };
      return button;
    });
    li.append(text, ...buttons);
    return li;
  }));
  $("people").replaceChildren(...s.people.map((person) => {
    const li = document.createElement("li");
    const remove = document.createElement("button");
    remove.textContent = "Remove";
    remove.onclick = async () => {
      if (remove.textContent === "Remove") return void (remove.textContent = "Click again to remove");
      await call("revoke", person);
      say(`${person} removed.`);
      refresh();
    };
    li.append(person, remove);
    return li;
  }));
}

function show(tab) {
  for (const name of ["host", "join"]) {
    $(name).hidden = name !== tab;
    $(`tab-${name}`).setAttribute("aria-pressed", String(name === tab));
  }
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

$("tab-host").onclick = () => show("host");
async function loadServers(quiet) {
  if (quiet !== true) $("servers-note").textContent = "Loading...";
  const result = await window.hub.call("servers");
  $("servers-note").textContent = !result.ok ? result.error : result.value.length ? "Click a server to fill in its code." : "No public servers.";
  $("servers").replaceChildren(...(result.ok ? result.value : []).map((server) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.textContent = `${server.name} (${server.code})`;
    button.onclick = () => {
      $("code").value = server.code;
      $("server-user").focus();
    };
    li.append(button);
    return li;
  }));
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
  if (!$("join").hidden) loadServers(true);
}, 15000);
$("tab-join").onclick = () => { show("join"); loadServers(); };
on("start", async () => say(await call("start",
  { project: $("project").value, myName: $("my-name").value, listPublicly: $("list-publicly").checked })));
on("stop", () => call("stop"));
on("dashboard", () => call("dashboard"));
on("open-joined", () => call("openJoined"));

window.hub.onChange(refresh);
refresh();
