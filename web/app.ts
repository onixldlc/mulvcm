// mulvcm web UI — vanilla TS, no framework.

type VpnState = "stopped" | "starting" | "authenticating" | "prompt" | "connected" | "reconnecting" | "stopping" | "exited";

interface Prompt {
  id: number;
  kind: "cert" | "username" | "password" | "otp" | "group" | "text";
  text: string;
  secret: boolean;
  pin?: string;
  reason?: string;
  options?: string[];
  live: boolean;
}

interface SessionInfo {
  id: string;
  state: VpnState;
  prompt: Prompt | null;
  ip: string | null;
  since: number | null;
  lastError: string | null;
  exitCode: number | null;
  restarts: number;
  nextRestartAt: number | null;
}

interface ProfileView {
  id: string;
  name: string;
  container: string;
  server: string;
  protocol: string;
  user: string;
  authgroup: string;
  servercert: string;
  extraArgs: string;
  autoStart: boolean;
  autoRestart: boolean;
  autoTrustCert: boolean;
  hasPassword: boolean;
  hasTotp: boolean;
  envFile: string;
  session: SessionInfo;
}

interface Entry { path: string; type: "file" | "dir"; size: number }
interface JobInfo { id: string; title: string; cmd: string[]; startedAt: number; endedAt: number | null; exitCode: number | null; running: boolean }

// ------------------------------------------------------------------ helpers

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`missing ${sel}`);
  return el;
};
const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "");
const ago = (t: number): string => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
};

function store(key: string, value?: string): string | null {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
  return value ?? null;
}

// ------------------------------------------------------------------ auth + api

const qs = new URLSearchParams(location.search);
let token = qs.get("t") ?? store("mulvcm.token") ?? "";
if (qs.get("t")) {
  store("mulvcm.token", token);
  history.replaceState(null, "", location.pathname);
}

async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "x-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    askToken();
    throw new Error("unauthorized");
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const streamUrl = (url: string): string => `${url}${url.includes("?") ? "&" : "?"}t=${encodeURIComponent(token)}`;

function toast(msg: string): void {
  console.warn(msg);
  alert(msg);
}

function askToken(): void {
  const dlg = $<HTMLDialogElement>("#dlg-token");
  if (!dlg.open) dlg.showModal();
}
$("#token-form").addEventListener("submit", () => {
  token = $<HTMLInputElement>("#token-input").value.trim();
  store("mulvcm.token", token);
  boot();
});

// ------------------------------------------------------------------ tabs

let currentTab = store("mulvcm.tab") ?? "vpn";
function showTab(name: string): void {
  currentTab = name;
  store("mulvcm.tab", name);
  document.querySelectorAll<HTMLButtonElement>("header nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === `tab-${name}`));
  if (name === "files") void loadTree();
  if (name === "compose") void loadCompose();
  if (name === "proxies") void loadSidecars();
}
document.querySelectorAll<HTMLButtonElement>("header nav button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab!)));

// ------------------------------------------------------------------ notifications

const notifyBtn = $<HTMLButtonElement>("#notify-btn");
function syncNotifyBtn(): void {
  const ok = "Notification" in window && Notification.permission === "granted";
  notifyBtn.textContent = ok ? "Notify: on" : "Notify";
  notifyBtn.disabled = ok || !("Notification" in window);
}
notifyBtn.addEventListener("click", () => void Notification.requestPermission().then(syncNotifyBtn));
syncNotifyBtn();

function notify(title: string, body: string): void {
  if ("Notification" in window && Notification.permission === "granted") {
    const n = new Notification(title, { body, tag: title });
    n.onclick = () => window.focus();
  }
}

// ======================================================================= VPN

let profiles: ProfileView[] = [];
let selected: string | null = store("mulvcm.vpn");
let logSource: EventSource | null = null;
let renderedPromptKey = "";
const seenPrompts = new Set<string>();

async function loadProfiles(): Promise<void> {
  profiles = await api<ProfileView[]>("GET", "/api/profiles");
  if (selected && !profiles.some((p) => p.id === selected)) selected = null;
  renderVpnList();
  renderVpnPane(true);
}

function stateLabel(s: SessionInfo): string {
  if (s.state === "prompt") return s.prompt?.kind === "cert" ? "cert?" : `needs ${s.prompt?.kind ?? "input"}`;
  if (s.state === "exited" && s.prompt) return "cert changed";
  if (s.state === "exited" && s.nextRestartAt) return `retry ${Math.max(0, Math.round((s.nextRestartAt - Date.now()) / 1000))}s`;
  return s.state;
}

function renderVpnList(): void {
  const ul = $("#vpn-list");
  ul.innerHTML = profiles
    .map(
      (p) => `<li data-id="${esc(p.id)}" class="st-${p.session.state}${p.id === selected ? " sel" : ""}">
        <span class="dot"></span><span class="name">${esc(p.name)}</span><small>${esc(stateLabel(p.session))}</small></li>`,
    )
    .join("") || `<li class="empty">no connections yet</li>`;
  ul.querySelectorAll<HTMLLIElement>("li[data-id]").forEach((li) =>
    li.addEventListener("click", () => {
      selected = li.dataset.id!;
      store("mulvcm.vpn", selected);
      renderVpnList();
      renderVpnPane(true);
    }),
  );
  const waiting = profiles.filter((p) => p.session.prompt).length;
  document.title = waiting ? `(${waiting}) MulVCM` : "MulVCM";
}

function renderVpnPane(full: boolean): void {
  const pane = $("#vpn-pane");
  const p = profiles.find((x) => x.id === selected);
  if (!p) {
    logSource?.close();
    logSource = null;
    pane.innerHTML = `<p class="empty">Select or create a connection.</p>`;
    return;
  }
  if (full || !pane.querySelector("#vpn-log")) {
    pane.innerHTML = `
      <div class="toolbar" id="vpn-head"></div>
      <div class="meta" id="vpn-meta"></div>
      <div id="vpn-prompt"></div>
      <pre class="term" id="vpn-log"></pre>
      <form class="rawline" id="vpn-raw" autocomplete="off">
        <input placeholder="type a line into openconnect's stdin (answers whatever it is asking)">
        <button>Send</button>
      </form>`;
    renderedPromptKey = "";
    $("#vpn-raw").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $<HTMLInputElement>("#vpn-raw input");
      void vpnAction(p.id, "input", { text: input.value }).then(() => (input.value = ""));
    });
    openLog(p.id);
  }
  renderVpnHead(p);
  renderPrompt(p);
}

function renderVpnHead(p: ProfileView): void {
  const s = p.session;
  const running = !["stopped", "exited"].includes(s.state);
  $("#vpn-head").innerHTML = `
    <h2>${esc(p.name)}</h2><span class="badge st-${s.state}">${esc(stateLabel(s))}</span>
    <span class="grow"></span>
    <button data-act="start" class="primary" ${running ? "disabled" : ""}>Start</button>
    <button data-act="stop" ${!running && !s.nextRestartAt ? "disabled" : ""}>Stop</button>
    <button data-act="restart">Restart</button>
    <button data-act="edit">Edit</button>
    <button data-act="delete" class="danger">Delete</button>`;
  $("#vpn-head").querySelectorAll<HTMLButtonElement>("button[data-act]").forEach((b) =>
    b.addEventListener("click", () => {
      const act = b.dataset.act!;
      if (act === "edit") return openProfileDialog(p);
      if (act === "delete") {
        if (confirm(`Delete connection "${p.name}"? Running openconnect will be stopped.`)) {
          void api("DELETE", `/api/profiles/${p.id}`).then(loadProfiles).catch((e: Error) => toast(e.message));
        }
        return;
      }
      void vpnAction(p.id, act);
    }),
  );
  const bits = [
    `<span>server <b>${esc(p.server)}</b></span>`,
    `<span>${esc(p.protocol)}</span>`,
    `<span>in <b>${esc(p.container || "mulvcm (local)")}</b></span>`,
    s.ip ? `<span>ip <b>${esc(s.ip)}</b></span>` : "",
    s.since ? `<span>up ${ago(s.since)}</span>` : "",
    p.servercert ? `<span title="${esc(p.servercert)}">pinned <b>${esc(p.servercert.slice(0, 22))}…</b> <a href="#" id="clear-pin">clear</a></span>` : "",
    p.hasTotp ? `<span>TOTP auto</span>` : "",
    p.envFile ? `<span>config <b>${esc(p.envFile)}</b></span>` : "",
    s.lastError ? `<span class="err">${esc(s.lastError)}</span>` : "",
  ];
  $("#vpn-meta").innerHTML = bits.join("");
  document.getElementById("clear-pin")?.addEventListener("click", (e) => {
    e.preventDefault();
    if (confirm("Remove the pinned certificate? Next connect will ask again.")) void vpnAction(p.id, "clear-pin");
  });
}

function renderPrompt(p: ProfileView): void {
  const box = $("#vpn-prompt");
  const pr = p.session.prompt;
  const key = pr ? `${p.id}:${pr.id}` : "";
  if (key === renderedPromptKey) return; // don't wipe what the user is typing
  renderedPromptKey = key;
  if (!pr) {
    box.innerHTML = "";
    return;
  }
  if (pr.kind === "cert") {
    box.innerHTML = `<div class="prompt">
      <div><b>Untrusted server certificate</b>${pr.reason ? ` — ${esc(pr.reason)}` : ""}</div>
      <div class="q">${esc(pr.text)}</div>
      ${pr.pin ? `<div class="pin">${esc(pr.pin)}</div>` : `<div class="q">(openconnect did not print a fingerprint)</div>`}
      <div class="toolbar">
        <button data-cert="pin" class="primary" ${pr.pin ? "" : "disabled"}>Trust &amp; pin, restart</button>
        <button data-cert="once" ${pr.live ? "" : "disabled"}>Accept once</button>
        <button data-cert="reject" class="danger" ${pr.live ? "" : "disabled"}>Reject</button>
      </div></div>`;
    box.querySelectorAll<HTMLButtonElement>("button[data-cert]").forEach((b) =>
      b.addEventListener("click", () => void vpnAction(p.id, "cert", { mode: b.dataset.cert })),
    );
    return;
  }
  const title = { username: "Username", password: "Password", otp: "One-time code", group: "Choose group", text: "openconnect asks" }[pr.kind];
  const opts = pr.options?.length
    ? `<div class="toolbar">${pr.options.map((o) => `<button type="button" data-opt="${esc(o)}">${esc(o)}</button>`).join("")}</div>`
    : "";
  box.innerHTML = `<div class="prompt">
    <div><b>${esc(title)}</b> — openconnect is waiting</div>
    <div class="q">${esc(pr.text)}</div>
    ${opts}
    <form autocomplete="off">
      <input type="${pr.secret ? "password" : "text"}" ${pr.kind === "otp" ? 'inputmode="numeric" autocomplete="one-time-code"' : ""} autofocus>
      <button class="primary">Send</button>
    </form></div>`;
  const input = $<HTMLInputElement>("input", box);
  box.querySelectorAll<HTMLButtonElement>("button[data-opt]").forEach((b) =>
    b.addEventListener("click", () => void vpnAction(p.id, "input", { text: b.dataset.opt })),
  );
  $("form", box).addEventListener("submit", (e) => {
    e.preventDefault();
    void vpnAction(p.id, "input", { text: input.value });
  });
  if (currentTab === "vpn") input.focus();
}

function openLog(id: string): void {
  logSource?.close();
  const pre = $("#vpn-log");
  const append = (s: string, replace = false) => {
    const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    const t = replace ? stripAnsi(s) : pre.textContent + stripAnsi(s);
    pre.textContent = t.length > 400_000 ? t.slice(-300_000) : t;
    if (stick || replace) pre.scrollTop = pre.scrollHeight;
  };
  logSource = new EventSource(streamUrl(`/api/vpn/${id}/log`));
  logSource.addEventListener("snapshot", (e) => append(JSON.parse((e as MessageEvent).data) as string, true));
  logSource.addEventListener("output", (e) => append(JSON.parse((e as MessageEvent).data) as string));
}

async function vpnAction(id: string, act: string, body: unknown = {}): Promise<void> {
  try {
    const p = await api<ProfileView>("POST", `/api/vpn/${id}/${act}`, body);
    upsertProfile(p);
  } catch (e) {
    toast((e as Error).message);
  }
}

function upsertProfile(p: ProfileView): void {
  const i = profiles.findIndex((x) => x.id === p.id);
  if (i >= 0) profiles[i] = p;
  else profiles.push(p);
  renderVpnList();
  if (p.id === selected) renderVpnPane(false);
}

function onSessionEvent(s: SessionInfo): void {
  const p = profiles.find((x) => x.id === s.id);
  if (!p) return void loadProfiles();
  const hadPin = p.servercert;
  p.session = s;
  if (s.prompt) {
    const key = `${s.id}:${s.prompt.id}`;
    if (!seenPrompts.has(key)) {
      seenPrompts.add(key);
      if (document.hidden || selected !== s.id || currentTab !== "vpn") {
        notify(`${p.name}: ${s.prompt.kind === "cert" ? "certificate" : s.prompt.kind} needed`, s.prompt.text);
      }
    }
  }
  renderVpnList();
  if (s.id === selected) renderVpnPane(false);
  // pin changes live on the profile, refresh it when the session restarts
  if (s.state === "starting" || s.state === "stopped") {
    void api<ProfileView[]>("GET", "/api/profiles").then((list) => {
      profiles = list;
      renderVpnList();
      const cur = profiles.find((x) => x.id === selected);
      if (cur && cur.servercert !== hadPin) renderVpnHead(cur);
    });
  }
}

// ---------------------------------------------------------------- profile dialog

const dlg = $<HTMLDialogElement>("#dlg-profile");
const form = $<HTMLFormElement>("#profile-form");
let editing: ProfileView | null = null;

async function refreshContainers(): Promise<void> {
  try {
    const list = await api<{ name: string; image: string; state: string }[]>("GET", "/api/containers");
    $("#containers").innerHTML = list.map((c) => `<option value="${esc(c.name)}">${esc(c.image)} · ${esc(c.state)}</option>`).join("");
  } catch {
    /* ignore */
  }
}

function openProfileDialog(p: ProfileView | null): void {
  editing = p;
  form.reset();
  $("#profile-title").textContent = p ? `Edit ${p.name}` : "New connection";
  const note = $("#profile-envnote");
  note.hidden = !p?.envFile;
  note.textContent = p?.envFile ? `Linked to ${p.envFile}: non-empty OC_* values there override this form (edit them in Files). Pinned certs are saved there.` : "";
  const f = form.elements as unknown as Record<string, HTMLInputElement>;
  const v = p ?? { name: "", server: "", protocol: "anyconnect", container: "", user: "", authgroup: "", servercert: "", extraArgs: "", autoStart: false, autoRestart: true, autoTrustCert: false, hasPassword: false, hasTotp: false };
  for (const k of ["name", "server", "protocol", "container", "user", "authgroup", "servercert", "extraArgs"] as const) f[k].value = v[k];
  for (const k of ["autoStart", "autoRestart", "autoTrustCert"] as const) f[k].checked = v[k];
  f.password.placeholder = v.hasPassword ? "(stored — leave empty to keep)" : "optional — asked at connect if empty";
  f.totpSecret.placeholder = v.hasTotp ? "(stored — leave empty to keep)" : "base32 or otpauth://… — optional, auto-answers OTP";
  f.clearPassword.parentElement!.hidden = !v.hasPassword;
  f.clearTotp.parentElement!.hidden = !v.hasTotp;
  void refreshContainers();
  dlg.showModal();
}

form.addEventListener("submit", (e) => {
  const submitter = (e as SubmitEvent).submitter as HTMLButtonElement | null;
  if (submitter?.value !== "save") return;
  e.preventDefault();
  const f = form.elements as unknown as Record<string, HTMLInputElement>;
  const body: Record<string, unknown> = {};
  for (const k of ["name", "server", "protocol", "container", "user", "authgroup", "servercert", "extraArgs", "password", "totpSecret"]) body[k] = f[k].value;
  for (const k of ["autoStart", "autoRestart", "autoTrustCert", "clearPassword", "clearTotp"]) body[k] = f[k].checked;
  const req = editing ? api<ProfileView>("PUT", `/api/profiles/${editing.id}`, body) : api<ProfileView>("POST", "/api/profiles", body);
  req
    .then((p) => {
      dlg.close();
      selected = p.id;
      store("mulvcm.vpn", p.id);
      upsertProfile(p);
      renderVpnPane(true);
    })
    .catch((err: Error) => toast(err.message));
});
$("#vpn-new").addEventListener("click", () => openProfileDialog(null));

// ======================================================================= FILES

let tree: Entry[] = [];
let openPath = "";
let loadedContent = "";
const fileText = $<HTMLTextAreaElement>("#file-content");
const filePath = $<HTMLInputElement>("#file-path");
const fileStatus = $("#file-status");
const isDirty = () => fileText.value !== loadedContent;

async function loadTree(): Promise<void> {
  try {
    tree = await api<Entry[]>("GET", "/api/files");
  } catch (e) {
    fileStatus.textContent = (e as Error).message;
    return;
  }
  const ul = $("#file-list");
  ul.innerHTML = tree
    .map((e) => {
      const depth = e.path.split("/").length - 1;
      const name = e.path.split("/").pop();
      return `<li class="${e.type}${e.path === openPath ? " sel" : ""}" data-path="${esc(e.path)}" data-type="${e.type}" style="padding-left:${8 + depth * 14}px">${e.type === "dir" ? "▸ " : ""}${esc(name)}</li>`;
    })
    .join("") || `<li class="empty">workspace is empty</li>`;
  ul.querySelectorAll<HTMLLIElement>("li[data-path]").forEach((li) =>
    li.addEventListener("click", () => {
      if (li.dataset.type === "dir") {
        if (!isDirty()) filePath.value = `${li.dataset.path}/`;
        return;
      }
      void openFile(li.dataset.path!);
    }),
  );
}

async function openFile(p: string): Promise<void> {
  if (isDirty() && !confirm(`Discard unsaved changes to ${openPath || "new file"}?`)) return;
  try {
    const r = await api<{ content: string }>("GET", `/api/file?path=${encodeURIComponent(p)}`);
    openPath = p;
    loadedContent = r.content;
    fileText.value = r.content;
    filePath.value = p;
    fileStatus.textContent = "";
    store("mulvcm.file", p);
    renderFileExtra();
    void loadTree();
  } catch (e) {
    fileStatus.textContent = (e as Error).message;
  }
}

function renderFileExtra(): void {
  const extra = $("#file-extra");
  const p = filePath.value;
  const base = p.split("/").pop() ?? "";
  if (/dockerfile|containerfile/i.test(base)) {
    extra.innerHTML = `<button id="file-build">Build image…</button>`;
    $("#file-build").addEventListener("click", () => {
      const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".";
      const tag = prompt("Image tag", `${dir === "." ? "local" : dir.split("/").pop()}:latest`);
      if (!tag) return;
      void runJob("/api/docker", { args: ["build", "-f", p, "-t", tag, dir] });
    });
  } else if (/(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i.test(p)) {
    extra.innerHTML = `<button id="file-compose">Open in Compose</button>`;
    $("#file-compose").addEventListener("click", () => {
      store("mulvcm.compose", p);
      showTab("compose");
    });
  } else if (openPath && openPath === p && !/(^|\/)\.env$/.test(p)) {
    extra.innerHTML = `<button id="file-env" title="base64 this file into a KEY=... line of an env file (CONFIG_BASE64 style)">→ .env base64</button>`;
    $("#file-env").addEventListener("click", () => void fileToEnv(p));
  } else extra.innerHTML = "";
}

async function fileToEnv(p: string): Promise<void> {
  if (isDirty()) {
    if (!confirm("Save the file first? The encoded value is taken from the saved file.")) return;
    await saveFile();
    if (isDirty()) return;
  }
  // inside a connector: its own .env, CONFIG_BASE64 (OpnSOCKS / sshSOCKS convention)
  const conn = /^connectors\/([^/]+)\//.exec(p);
  const parts = p.split("/");
  const name = parts.pop() ?? "file";
  const ext = name.includes(".") ? name.split(".").pop()! : "";
  const guess = conn
    ? "CONFIG_BASE64"
    : [parts.pop() ?? name.replace(/\.[^.]*$/, ""), ext, "B64"].filter(Boolean).join("_").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  const key = prompt("Env variable name", guess);
  if (!key) return;
  const envFile = prompt("Env file", conn ? `connectors/${conn[1]}/.env` : (store("mulvcm.envfile") ?? ".env"));
  if (!envFile) return;
  if (!conn) store("mulvcm.envfile", envFile);
  try {
    const r = await api<{ envFile: string; key: string; bytes: number }>("POST", "/api/env/from-file", { file: p, envFile, key });
    fileStatus.textContent = `wrote ${r.key} (${r.bytes} bytes, base64) to ${r.envFile} — run "compose up -d" to recreate containers that use it`;
  } catch (e) {
    toast((e as Error).message);
  }
}

async function saveFile(): Promise<void> {
  const p = filePath.value.trim();
  if (!p || p.endsWith("/")) return toast("enter a file path");
  try {
    await api("PUT", "/api/file", { path: p, content: fileText.value });
    openPath = p;
    loadedContent = fileText.value;
    fileStatus.textContent = `saved ${p} · ${new Date().toLocaleTimeString()}`;
    renderFileExtra();
    void loadTree();
  } catch (e) {
    toast((e as Error).message);
  }
}

$("#file-save").addEventListener("click", () => void saveFile());
$("#file-refresh").addEventListener("click", () => void loadTree());
$("#file-new").addEventListener("click", () => {
  if (isDirty() && !confirm("Discard unsaved changes?")) return;
  const base = filePath.value.endsWith("/") ? filePath.value : "";
  const p = prompt("New file path (relative to workspace)", `${base}`);
  if (!p) return;
  openPath = "";
  loadedContent = "";
  fileText.value = "";
  filePath.value = p;
  renderFileExtra();
  fileText.focus();
});
$("#file-rename").addEventListener("click", () => {
  if (!openPath) return;
  const to = prompt("Rename / move to", openPath);
  if (!to || to === openPath) return;
  api("POST", "/api/file/rename", { from: openPath, to })
    .then(() => {
      openPath = to;
      filePath.value = to;
      renderFileExtra();
      void loadTree();
    })
    .catch((e: Error) => toast(e.message));
});
$("#file-delete").addEventListener("click", () => {
  const p = openPath || filePath.value.replace(/\/$/, "");
  if (!p || !confirm(`Delete ${p}? (directories are deleted recursively)`)) return;
  api("DELETE", `/api/file?path=${encodeURIComponent(p)}`)
    .then(() => {
      openPath = "";
      loadedContent = "";
      fileText.value = "";
      filePath.value = "";
      renderFileExtra();
      void loadTree();
    })
    .catch((e: Error) => toast(e.message));
});
filePath.addEventListener("input", renderFileExtra);
fileText.addEventListener("input", () => (fileStatus.textContent = isDirty() ? "modified" : ""));
fileText.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    const { selectionStart: a, selectionEnd: b } = fileText;
    fileText.setRangeText("  ", a, b, "end");
    fileText.dispatchEvent(new Event("input"));
  }
});
window.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key !== "s") return;
  if (currentTab === "files") {
    e.preventDefault();
    void saveFile();
  } else if (currentTab === "proxies") {
    e.preventDefault();
    void saveSidecar();
  }
});
window.addEventListener("beforeunload", (e) => {
  if (isDirty() || scDirty()) e.preventDefault();
});

// ======================================================================= COMPOSE

let jobsList: JobInfo[] = [];
let selectedJob: string | null = null;
let jobSource: EventSource | null = null;
const composeSel = $<HTMLSelectElement>("#compose-file");

async function loadCompose(): Promise<void> {
  try {
    const list = await api<string[]>("GET", "/api/compose/files");
    const want = store("mulvcm.compose") ?? composeSel.value;
    composeSel.innerHTML = list.length
      ? list.map((f) => `<option${f === want ? " selected" : ""}>${esc(f)}</option>`).join("")
      : `<option value="">no compose files in workspace</option>`;
  } catch {
    /* ignore */
  }
  await loadJobs();
}
composeSel.addEventListener("change", () => store("mulvcm.compose", composeSel.value));

async function loadJobs(): Promise<void> {
  jobsList = await api<JobInfo[]>("GET", "/api/jobs").catch(() => jobsList);
  renderJobs();
}

function renderJobs(): void {
  const ul = $("#job-list");
  ul.innerHTML = jobsList
    .map((j) => {
      const st = j.running ? "st-authenticating" : j.exitCode === 0 ? "st-connected" : "st-exited";
      return `<li data-id="${j.id}" class="${st}${j.id === selectedJob ? " sel" : ""}"><span class="dot"></span><span class="name" title="${esc(j.cmd.join(" "))}">${esc(j.title)}</span><small>${ago(j.startedAt)}</small></li>`;
    })
    .join("") || `<li class="empty">no jobs yet</li>`;
  ul.querySelectorAll<HTMLLIElement>("li[data-id]").forEach((li) => li.addEventListener("click", () => openJob(li.dataset.id!)));
  const j = jobsList.find((x) => x.id === selectedJob);
  $("#job-head").textContent = j ? `${j.title} — ${j.running ? "running" : `exit ${j.exitCode}`}` : "";
  $<HTMLButtonElement>("#job-kill").hidden = !j?.running;
}

function openJob(id: string): void {
  selectedJob = id;
  renderJobs();
  jobSource?.close();
  const pre = $("#job-log");
  pre.textContent = "";
  jobSource = new EventSource(streamUrl(`/api/jobs/${id}/log`));
  const append = (s: string) => {
    const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    pre.textContent += stripAnsi(s);
    if (stick) pre.scrollTop = pre.scrollHeight;
  };
  jobSource.addEventListener("snapshot", (e) => {
    pre.textContent = "";
    append((JSON.parse((e as MessageEvent).data) as { text: string }).text);
    pre.scrollTop = pre.scrollHeight;
  });
  jobSource.addEventListener("output", (e) => append(JSON.parse((e as MessageEvent).data) as string));
  jobSource.addEventListener("end", () => {
    jobSource?.close();
    void loadJobs();
  });
}

async function runJob(url: string, body: unknown): Promise<void> {
  try {
    const j = await api<JobInfo>("POST", url, body);
    showTab("compose");
    jobsList = [j, ...jobsList.filter((x) => x.id !== j.id)];
    openJob(j.id);
  } catch (e) {
    toast((e as Error).message);
  }
}

function runCompose(args: string): void {
  if (!composeSel.value) return toast("no compose file selected");
  void runJob("/api/compose", { file: composeSel.value, args });
}

document.querySelectorAll<HTMLButtonElement>("button[data-compose]").forEach((b) => b.addEventListener("click", () => runCompose(b.dataset.compose!)));
$("#compose-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $<HTMLInputElement>("#compose-args").value.trim();
  if (v) runCompose(v);
});
$("#docker-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $<HTMLInputElement>("#docker-args").value.trim();
  if (v) void runJob("/api/docker", { args: v });
});
$("#job-kill").addEventListener("click", () => {
  if (selectedJob) void api("POST", `/api/jobs/${selectedJob}/kill`).catch((e: Error) => toast(e.message));
});

// ======================================================================= PROXIES

interface SidecarMount { source: string; dest: string; dir: boolean }
interface Sidecar { name: string; image: string; running: boolean; via: string | null; mounts: SidecarMount[]; files: string[] }
interface ReloadResult { ok: boolean; output: string; reverted?: boolean; path?: string }

let sidecarList: Sidecar[] = [];
let scSel: { name: string; path: string } | null = null;
let scLoaded = "";
const scText = $<HTMLTextAreaElement>("#sc-content");
const scOut = $("#sc-out");
function scDirty(): boolean {
  return scSel !== null && scText.value !== scLoaded;
}

const SERVER_TEMPLATE = [
  "server {",
  "    listen 80;",
  "    server_name kibana.local;",
  "",
  "    # nginx resolves names with Docker's DNS. For hostnames that only exist",
  "    # behind the VPN, point a resolver at the VPN's DNS and use a variable:",
  "    # resolver 10.8.0.1 valid=30s;",
  "    # set $upstream http://kibana.corp.internal:5601;",
  "",
  "    location / {",
  "        proxy_pass http://10.20.0.15:5601;",
  "        proxy_set_header Host $host;",
  "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
  "        proxy_set_header X-Forwarded-Proto $scheme;",
  "        proxy_http_version 1.1;",
  "        proxy_set_header Upgrade $http_upgrade;",
  "        proxy_set_header Connection \"upgrade\";",
  "    }",
  "}",
  "",
].join("\n");

function scOutput(r: ReloadResult | { ok: boolean; output: string }): void {
  scOut.textContent = r.output || (r.ok ? "ok" : "failed");
  scOut.className = `term small ${r.ok ? "ok" : "bad"}`;
}

function scCurrent(): Sidecar | undefined {
  return sidecarList.find((s) => s.name === scSel?.name);
}

async function loadSidecars(): Promise<void> {
  try {
    sidecarList = await api<Sidecar[]>("GET", "/api/sidecars");
  } catch (e) {
    scOutput({ ok: false, output: (e as Error).message });
    return;
  }
  const ul = $("#sc-list");
  ul.innerHTML =
    sidecarList
      .map((s) => {
        const head = `<li class="group st-${s.running ? "connected" : "exited"}"><span class="dot"></span><span class="name">${esc(s.name)}</span><small>${s.via ? `via ${esc(s.via)}` : "own network"}</small></li>`;
        const items = s.files.map((f) => {
          const m = s.mounts.find((x) => (x.dir ? f.startsWith(`${x.source}/`) : f === x.source));
          const shown = m?.dir ? f.slice(m.source.length + 1) : f.split("/").pop();
          const sel = scSel?.name === s.name && scSel.path === f ? " sel" : "";
          return `<li class="file${sel}" data-sc="${esc(s.name)}" data-path="${esc(f)}" title="${esc(f)} → ${esc(m?.dest ?? "")}" style="padding-left:28px">${esc(shown)}</li>`;
        });
        return head + items.join("");
      })
      .join("") ||
    `<li class="empty">No nginx sidecars found. A sidecar is a running nginx container that bind-mounts workspace files into /etc/nginx.</li>`;
  ul.querySelectorAll<HTMLLIElement>("li[data-path]").forEach((li) => li.addEventListener("click", () => void openSidecarFile(li.dataset.sc!, li.dataset.path!)));
  renderScHead();
}

async function openSidecarFile(name: string, p: string): Promise<void> {
  if (scDirty() && !confirm(`Discard unsaved changes to ${scSel?.path}?`)) return;
  try {
    const r = await api<{ content: string }>("GET", `/api/file?path=${encodeURIComponent(p)}`);
    scSel = { name, path: p };
    scLoaded = r.content;
    scText.value = r.content;
    scOut.textContent = "";
    scOut.className = "term small";
    void loadSidecars();
  } catch (e) {
    scOutput({ ok: false, output: (e as Error).message });
  }
}

function renderScHead(): void {
  const s = scCurrent();
  $("#sc-title").textContent = scSel ? `${scSel.name} · ${scSel.path}${scDirty() ? " (modified)" : ""}` : "Pick a config file on the left.";
  $<HTMLButtonElement>("#sc-save").disabled = !scSel;
  $<HTMLButtonElement>("#sc-test").disabled = !s?.running;
  $<HTMLButtonElement>("#sc-reload").disabled = !s?.running;
  $<HTMLButtonElement>("#sc-new").disabled = !s?.mounts.some((m) => m.dir);
}

async function saveSidecar(): Promise<void> {
  if (!scSel) return;
  const content = scText.value;
  try {
    const r = await api<ReloadResult>("PUT", `/api/sidecars/${encodeURIComponent(scSel.name)}/file`, { path: scSel.path, content });
    scOutput(r);
    if (!r.reverted) scLoaded = content; // on revert the editor keeps your (broken) edit so you can fix it
    renderScHead();
  } catch (e) {
    scOutput({ ok: false, output: (e as Error).message });
  }
}

async function sidecarAction(act: "test" | "reload"): Promise<void> {
  if (!scSel) return;
  scOut.textContent = `${act}…`;
  try {
    scOutput(await api<ReloadResult>("POST", `/api/sidecars/${encodeURIComponent(scSel.name)}/${act}`));
  } catch (e) {
    scOutput({ ok: false, output: (e as Error).message });
  }
}

$("#sc-refresh").addEventListener("click", () => void loadSidecars());
$("#sc-save").addEventListener("click", () => void saveSidecar());
$("#sc-test").addEventListener("click", () => void sidecarAction("test"));
$("#sc-reload").addEventListener("click", () => void sidecarAction("reload"));
$("#sc-new").addEventListener("click", () => {
  const s = scCurrent();
  if (!s) return;
  const dirs = s.mounts.filter((m) => m.dir);
  let mount = dirs[0];
  if (dirs.length > 1) {
    const pick = prompt(`Which directory?\n${dirs.map((d, i) => `${i + 1}) ${d.source} → ${d.dest}`).join("\n")}`, "1");
    mount = dirs[Number(pick) - 1];
    if (!mount) return;
  }
  const filename = prompt(`New file in ${mount.source} (→ ${mount.dest})`, "service.conf");
  if (!filename) return;
  api<ReloadResult>("POST", `/api/sidecars/${encodeURIComponent(s.name)}/new`, { mount: mount.source, filename, content: SERVER_TEMPLATE })
    .then((r) => {
      scOutput(r);
      if (r.ok && r.path) {
        scSel = null; // nothing dirty to protect
        void openSidecarFile(s.name, r.path);
      }
    })
    .catch((e: Error) => scOutput({ ok: false, output: e.message }));
});
scText.addEventListener("input", renderScHead);
scText.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    scText.setRangeText("    ", scText.selectionStart, scText.selectionEnd, "end");
    scText.dispatchEvent(new Event("input"));
  }
});

// ======================================================================= boot

let events: EventSource | null = null;

function openEvents(): void {
  events?.close();
  const conn = $("#conn");
  events = new EventSource(streamUrl("/api/events"));
  events.onopen = () => {
    conn.textContent = "live";
    conn.classList.add("on");
    void loadProfiles(); // resync after reconnect
  };
  events.onerror = () => {
    conn.textContent = "reconnecting…";
    conn.classList.remove("on");
  };
  events.addEventListener("session", (e) => onSessionEvent(JSON.parse((e as MessageEvent).data) as SessionInfo));
  events.addEventListener("job", (e) => {
    const j = JSON.parse((e as MessageEvent).data) as JobInfo;
    jobsList = [j, ...jobsList.filter((x) => x.id !== j.id)];
    renderJobs();
  });
}

function boot(): void {
  if (!token) return askToken();
  loadProfiles()
    .then(() => {
      openEvents();
      showTab(currentTab);
      const last = store("mulvcm.file");
      if (last) void openFile(last);
    })
    .catch(() => {});
}

// keep "up 5m" / "retry 12s" counters fresh
setInterval(() => {
  if (currentTab !== "vpn") return;
  renderVpnList();
  const p = profiles.find((x) => x.id === selected);
  if (p && document.getElementById("vpn-head")) renderVpnHead(p);
}, 5000);

boot();
