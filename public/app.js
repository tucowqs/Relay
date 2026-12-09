"use strict";
// $, render() and tickClaims() come from render.js.
let source = null;
let poll = null;
let tick = null;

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
    $("status").classList.add("live");
    poll ??= setInterval(refresh, 3000);
  };
  source = new EventSource("/api/stream");
  const timeout = setTimeout(() => source && fallback(), 4000);
  source.onmessage = () => {
    clearTimeout(timeout);
    $("status").textContent = "Live";
    $("status").classList.add("live");
    refresh();
  };
  source.onerror = () => {
    clearTimeout(timeout);
    fallback();
  };
  tick = setInterval(tickClaims, 1000);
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
    $("status").classList.remove("live");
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

setUpCompose(async ({ to, body, file }) => {
  let fileId;
  if (file) {
    const up = await fetch(`/api/human-upload?name=${encodeURIComponent(file.name)}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    if (up.status === 401) return showLogin(), "Log in first";
    const reply = await up.json().catch(() => ({}));
    if (!up.ok) return reply.error ?? "Not sent";
    fileId = reply.file.id;
  }
  const res = await fetch("/api/human-message", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project: $("project").value, to, body, file_id: fileId }),
  });
  if (res.status === 401) return showLogin(), "Log in first";
  if (!res.ok) return (await res.json().catch(() => ({}))).error ?? "Not sent";
  await refresh();
  return null;
});

/** Used by render.js to show an attached picture. */
async function loadPicture(file) {
  const res = await fetch(`/api/file/${encodeURIComponent(file.id)}?project=${encodeURIComponent($("project").value)}`);
  if (!res.ok) throw new Error("No picture");
  return res.arrayBuffer();
}

/** Used by render.js for the job board. */
async function boardAct(what, body) {
  try {
    const { file, ...rest } = body; // an approval may carry a mockup image
    if (file) {
      const up = await fetch(`/api/human-upload?name=${encodeURIComponent(file.name)}`,
        { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
      if (up.status === 401) return showLogin(), "Log in first";
      const reply = await up.json().catch(() => ({}));
      if (!up.ok) return reply.error ?? "The image was not uploaded";
      rest.file_id = reply.file.id;
    }
    const res = await fetch(`/api/human-${what}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: $("project").value, ...rest }),
    });
    if (res.status === 401) return showLogin(), "Log in first";
    if (!res.ok) return (await res.json().catch(() => ({}))).error ?? "That did not work";
    await refresh();
    return null;
  } catch {
    return "The hub can't be reached";
  }
}
setUpBoard(() => {});

// Show the form only after the hub says we are not logged in.
refresh().then(() => { if ($("app").hidden) $("login").hidden = false; });
