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
    show(s.joinedUrl ? "join" : "host");
    filled = true;
  }
  $("start").disabled = $("project").disabled = $("list-publicly").disabled = s.running;
  $("stop").disabled = !s.running;
  $("status").textContent = s.problem ?? (!s.running ? "Not hosting." : s.url ? "Hosting. Share this link:" : "Getting a public link...");
  $("link-row").hidden = !s.running;
  $("link").value = s.url ?? "";
  $("copy-link").disabled = !s.url;
  $("invite").disabled = !s.url;
  $("connect-me").disabled = !s.running;
  $("joined").hidden = !s.joinedUrl;
  $("joined-url").textContent = s.joinedUrl ?? "";
  $("listed").textContent = s.listed ?? "";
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
let chosen = null;
async function loadServers() {
  $("servers-note").textContent = "Loading...";
  const result = await window.hub.call("servers");
  $("servers-note").textContent = !result.ok ? result.error : result.value.length ? "Click a server to join it." : "No active servers.";
  $("servers").replaceChildren(...(result.ok ? result.value : []).map((server) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.textContent = `${server.name} (${server.url.slice(8).split(".")[0]})`;
    button.onclick = () => {
      chosen = server.url;
      $("server-name").textContent = button.textContent;
      $("server-form").hidden = false;
    };
    li.append(button);
    return li;
  }));
}
$("refresh-servers").onclick = loadServers;
$("server-form").onsubmit = async (event) => {
  event.preventDefault();
  $("server-join").disabled = true;
  say("Asking the host. Wait for them to approve...");
  try {
    say(await call("joinServer", { url: chosen, username: $("server-user").value }));
    $("server-form").hidden = true;
  } catch { /* already shown */ }
  $("server-join").disabled = false;
  refresh();
};
// Join requests expire without an event, so keep the host's list current.
setInterval(refresh, 15000);
$("tab-join").onclick = () => { show("join"); loadServers(); };
on("start", () => call("start", { project: $("project").value, listPublicly: $("list-publicly").checked }));
on("stop", () => call("stop"));
on("copy-link", async () => { await call("copy", $("link").value); say("Link copied."); });
on("dashboard", () => call("dashboard"));
on("connect-me", async () => say(await call("connectMe", $("my-name").value)));
on("invite", async () => {
  $("invite-code").value = await call("invite", $("friend").value);
  $("invite-row").hidden = false;
});
on("copy-invite", async () => { await call("copy", $("invite-code").value); say("Invite copied."); });
on("join-button", async () => { say(await call("join", $("code").value)); $("code").value = ""; });
on("relink", async () => { say(await call("relink", $("new-link").value)); $("new-link").value = ""; });
on("open-joined", () => call("openJoined"));
on("instructions", async () => say(await call("instructions")));

window.hub.onChange(refresh);
refresh();
