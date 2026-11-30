"use strict";

const $ = (id) => document.getElementById(id);
const VM = { native: ["Native", "n"], evm: ["EVM", "e"], svm: ["SVM", "s"] };
const CHANNEL = { telegram: "Telegram", email: "Email", webhook: "Webhook" };

let auth0Client = null; // null when AUTH_DISABLED
let pollTimer = null;
let formReady = false;

// ---------- helpers ----------

// Builds DOM with text nodes only, so rule names and errors can never inject HTML.
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) n.append(kid);
  return n;
}
const show = (node, visible) => { node.hidden = !visible; };
function setError(id, message) { const n = $(id); n.textContent = message || ""; show(n, !!message); }
const shorten = (a) => (a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a);
const pad = (n, w = 2) => String(n).padStart(w, "0");
function clock(iso) {
  const d = new Date(iso);
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()) + "." + pad(d.getMilliseconds(), 3);
}
function hm(iso) { const d = new Date(iso); return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
function duration(ms) { return ms < 10000 ? Math.max(0, Math.round(ms)) + " ms" : (ms / 1000).toFixed(1) + " s"; }

// ---------- API ----------

async function request(path, init) {
  const token = auth0Client ? await auth0Client.getTokenSilently() : null;
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
  });
  if (!res.ok) {
    let message = "Request failed (" + res.status + ")";
    try { message = (await res.json()).error || message; } catch { /* keep default */ }
    throw new Error(message);
  }
  return res.status === 204 ? null : res.json();
}
const api = {
  pipeline: () => request("/api/pipeline"),
  deliveries: () => request("/api/deliveries?limit=50"),
  createRule: (body) => request("/api/rules", { method: "POST", body: JSON.stringify(body) }),
  channels: () => request("/api/channels"),
  keys: () => request("/api/keys"),
  createKey: (name) => request("/api/keys", { method: "POST", body: JSON.stringify({ name }) }),
  revokeKey: (id) => request("/api/keys/" + encodeURIComponent(id), { method: "DELETE" }),
  deleteRule: (id) => request("/api/rules/" + encodeURIComponent(id), { method: "DELETE" }),
};

// ---------- Pipeline view ----------

function sourceCard(s) {
  const dot = s.status === "ok" ? "g" : s.status === "idle" ? "y" : "x";
  const value = s.height ? "#" + s.height.toLocaleString("en-US") : s.status === "off" ? "off" : "idle";
  const sub = s.status === "ok" ? s.perMin + " events / min" : s.status === "idle" ? "No events in the last 2 min" : "Disabled on this server";
  return el("div", { class: "card" },
    el("div", { class: "row" }, el("b", {}, el("i", { class: "d " + dot }), s.label), el("span", { class: "mono" }, value)),
    el("small", {}, sub));
}

function ruleCard(r, onDelete) {
  const [label, cls] = VM[r.vm] || [r.vm, "n"];
  return el("div", { class: "card" },
    el("div", { class: "row" }, el("b", { title: r.name }, r.name), el("span", { class: "v " + cls }, label)),
    el("small", { class: "rs" },
      el("span", {}, r.matches24h + " matches · 24h"),
      el("button", { class: "del", type: "button", "aria-label": "Delete " + r.name, onclick: () => onDelete(r) }, "Delete")));
}

function destCard(d) {
  const rate = d.successRate === null ? "—" : String(d.successRate) + "%";
  const sub = d.failing > 0 ? d.sent + " sent · " + d.failing + " failing" : d.lastAt ? d.sent + " sent · last " + hm(d.lastAt) : "No deliveries yet";
  return el("div", { class: "card" },
    el("div", { class: "row" }, el("b", {}, d.label), el("span", { class: "mono" }, rate)),
    el("div", { class: "bar" }, el("i", { style: "width:" + (d.successRate || 0) + "%" })),
    el("small", {}, sub));
}

function traceRow(d) {
  const g = (...kids) => el("span", { class: "sg" }, ...kids); // "sg", not "g": .g is the green status dot
  const arrow = () => [" ", el("span", {}, "›"), " "];
  let last, label, cls;
  if (d.status === "sent") {
    last = g("sent ", el("b", {}, d.sentAt ? clock(d.sentAt) : "—"));
    label = "Sent" + (d.sentAt ? " · " + duration(new Date(d.sentAt) - new Date(d.receivedAt)) : "");
    cls = "ok";
  } else if (d.status === "failed") {
    last = el("span", { class: "sg err" }, d.lastError || "failed");
    label = "Failed"; cls = "bad";
  } else if (d.attempts > 0) {
    last = el("span", { class: "sg err" }, (d.lastError || "retrying") + " · retry " + Math.min(d.attempts + 1, d.maxAttempts) + " of " + d.maxAttempts);
    label = "Retrying"; cls = "bad";
  } else {
    last = g("queued");
    label = "Queued"; cls = "q";
  }
  const steps = el("div", { class: "steps" }, g("received ", el("b", {}, clock(d.receivedAt))), arrow(), g("matched ", el("u", {}, "✓")), arrow(), last);
  return el("div", { class: "tr" }, el("b", { class: "trn" }, d.ruleName), steps, el("span", { class: "bd " + cls }, label));
}

function renderTrace(box, list, emptyText) {
  box.replaceChildren();
  if (list.length === 0) { box.append(el("p", { class: "none" }, emptyText)); return; }
  for (const d of list) box.append(traceRow(d));
}

async function removeRule(rule) {
  if (!confirm('Delete "' + rule.name + '"?')) return;
  try { await api.deleteRule(rule.id); loadPipeline(); } catch (e) { setError("pipe-error", e.message); }
}

function renderPipeline(p) {
  $("sources").replaceChildren(...p.sources.map(sourceCard));
  const rules = $("rules");
  rules.replaceChildren();
  if (p.rules.length === 0) rules.append(el("p", { class: "empty" }, "No rules yet."));
  for (const r of p.rules) rules.append(ruleCard(r, removeRule));
  rules.append(el("a", { class: "add", href: "#/new" }, "+ New rule"));
  $("dests").replaceChildren(...p.destinations.map(destCard));
  $("ingest").textContent = p.ingestPerMin + "/min";
  $("deliver").textContent = p.deliveries24h + "/24h";
  renderTrace($("trace"), p.trace, "Nothing delivered yet. Deliveries appear here as soon as an event matches one of your rules.");
}

async function loadPipeline() {
  try { renderPipeline(await api.pipeline()); setError("pipe-error", ""); } catch (e) { setError("pipe-error", e.message); }
}
async function loadDeliveries() {
  try { renderTrace($("del-list"), await api.deliveries(), "Nothing delivered yet."); setError("del-error", ""); } catch (e) { setError("del-error", e.message); }
}

// ---------- New rule form ----------

const form = { vm: "evm", channel: "telegram" };
const TARGET = {
  telegram: { label: "Telegram chat ID", placeholder: "123456789", type: "text", hint: "Open the bot and send /start. It replies with your chat ID." },
  email: { label: "Email address", placeholder: "you@example.com", type: "email", hint: "" },
  webhook: { label: "Webhook URL", placeholder: "https://…", type: "text", hint: "" },
};

function syncForm() {
  for (const group of ["vm", "channel"]) {
    document.querySelectorAll('[data-group="' + group + '"] .opt').forEach((b) => b.setAttribute("aria-checked", String(b.dataset.value === form[group])));
  }
  document.querySelectorAll("[data-for]").forEach((n) => show(n, n.dataset.for.split(" ").includes(form.vm)));
  const t = TARGET[form.channel];
  $("target-label").textContent = t.label;
  $("f-target").placeholder = t.placeholder;
  $("f-target").type = t.type;
  $("target-hint").textContent = t.hint;
  $("f-field").placeholder = form.vm === "evm" ? "value" : "amount";
}

function resetForm() {
  form.vm = "evm"; form.channel = "telegram";
  $("form").reset();
  setError("form-error", "");
  $("submit").disabled = false;
  $("submit").textContent = "Create rule";
  syncForm();
}

function buildBody() {
  const v = (id) => $(id).value.trim();
  const conditions = v("f-field") && v("f-value") ? [{ field: v("f-field"), op: $("f-op").value, value: v("f-value") }] : [];
  let body;
  if (form.vm === "native") {
    const eventType = v("f-eventType");
    const address = v("f-nAddress");
    if (!eventType && !address) throw new Error("Enter an event type, an address, or both.");
    const name = address
      ? (eventType === "transfer" ? "Transfers to or from" : eventType ? eventType + " events for" : "All activity for") + " " + shorten(address)
      : eventType + " events";
    body = { vm: "native", name, spec: { conditions, ...(eventType ? { eventType } : {}), ...(address ? { address } : {}) } };
  } else if (form.vm === "evm") {
    const address = v("f-address");
    const involves = v("f-involves");
    const evName = v("f-event").split("(")[0].trim();
    const onWhere = address ? " on " + shorten(address) : " on any contract";
    const name = involves
      ? (evName === "Transfer" ? "Transfers to or from " : evName + " events for ") + shorten(involves) + (address ? onWhere : "")
      : evName + onWhere;
    body = { vm: "evm", name, spec: { event: v("f-event"), conditions, ...(address ? { address } : {}), ...(involves ? { involves } : {}) } };
  } else {
    const spec = {};
    if (v("f-programId")) spec.programId = v("f-programId");
    if (v("f-contains")) spec.contains = v("f-contains");
    body = { vm: "svm", name: v("f-programId") ? "Program " + shorten(v("f-programId")) : 'Logs containing "' + v("f-contains") + '"', spec };
  }
  return { ...body, channel: form.channel, target: v("f-target") };
}

async function submitForm(e) {
  e.preventDefault();
  setError("form-error", "");
  const btn = $("submit");
  btn.disabled = true;
  btn.textContent = "Creating…";
  try {
    await api.createRule(buildBody());
    location.hash = "#/";
  } catch (err) {
    setError("form-error", err.message);
    btn.disabled = false;
    btn.textContent = "Create rule";
  }
}

function wireForm() {
  if (formReady) return;
  formReady = true;
  document.querySelectorAll(".seg .opt").forEach((b) =>
    b.addEventListener("click", () => { form[b.parentElement.dataset.group] = b.dataset.value; syncForm(); }));
  $("form").addEventListener("submit", submitForm);
  syncForm();
}

// ---------- Channels ----------

function channelCard(name, ready, lines) {
  return el("div", { class: "card" },
    el("div", { class: "row" }, el("b", {}, name), el("span", { class: "bd " + (ready ? "ok" : "q") }, ready ? "Ready" : "Not set up")),
    ...lines.map((t) => el("small", {}, t)));
}

async function loadChannels() {
  try {
    const c = await api.channels();
    $("chan-cards").replaceChildren(
      channelCard("Telegram", c.telegram.ready, c.telegram.ready
        ? ["Bot token is set.", "Each person presses Start on the bot to get their chat ID."]
        : ["Set TELEGRAM_BOT_TOKEN on the server, then restart it."]),
      channelCard("Email", c.email.ready, c.email.ready
        ? ["Sent through " + c.email.provider + ".", "From " + c.email.from + "."]
        : ["Set BREVO_API_KEY, SMTP_HOST or RESEND_API_KEY on the server."]),
      channelCard("Webhook", c.webhook.ready, ["Signed with " + c.webhook.signing + ".", "Headers: " + c.webhook.headers.join(", ") + "."]));
    setError("chan-error", "");
  } catch (e) { setError("chan-error", e.message); }
}

// ---------- API keys ----------

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  return Math.floor(s / 86400) + " d ago";
}

function keyRow(k) {
  return el("div", { class: "kr" },
    el("div", {}, el("b", {}, k.name), el("small", {}, k.prefix + "…  ·  created " + ago(k.createdAt) + "  ·  " + (k.lastUsedAt ? "last used " + ago(k.lastUsedAt) : "never used"))),
    el("button", { class: "btn danger", type: "button", onclick: () => revokeKey(k) }, "Revoke"));
}

async function loadKeys() {
  try {
    const list = await api.keys();
    const box = $("keys-list");
    box.replaceChildren();
    $("keys-count").textContent = list.length ? list.length + (list.length === 1 ? " key" : " keys") : "";
    if (list.length === 0) box.append(el("p", { class: "none" }, "No keys yet. Create one below."));
    for (const k of list) box.append(keyRow(k));
    setError("keys-error", "");
  } catch (e) { setError("keys-error", e.message); }
}

async function revokeKey(k) {
  if (!confirm('Revoke "' + k.name + '"? Anything using it will stop working.')) return;
  try { await api.revokeKey(k.id); loadKeys(); } catch (e) { setError("keys-error", e.message); }
}

async function createKey(e) {
  e.preventDefault();
  setError("keys-error", "");
  const name = $("k-name").value.trim();
  if (!name) return setError("keys-error", "Give the key a name.");
  $("k-submit").disabled = true;
  try {
    const k = await api.createKey(name);
    $("k-name").value = "";
    $("key-value").textContent = k.key;
    $("key-example").textContent = 'curl -H "Authorization: Bearer ' + k.key + '" \\\n  ' + location.origin + "/api/rules";
    show($("key-new"), true);
    loadKeys();
  } catch (err) { setError("keys-error", err.message); }
  $("k-submit").disabled = false;
}

async function copyKey() {
  const btn = $("key-copy");
  try { await navigator.clipboard.writeText($("key-value").textContent); btn.textContent = "Copied"; }
  catch { btn.textContent = "Select it and copy"; }
  setTimeout(() => { btn.textContent = "Copy"; }, 2000);
}

let keysReady = false;
function wireKeys() {
  if (keysReady) return;
  keysReady = true;
  $("keys-form").addEventListener("submit", createKey);
  $("key-copy").addEventListener("click", copyKey);
}

// ---------- routing ----------

const ROUTES = { "#/": "pipe", "#/deliveries": "del", "#/channels": "chan", "#/keys": "keys", "#/new": "new" };

function route() {
  const view = ROUTES[location.hash] || "pipe";
  for (const v of ["pipe", "del", "chan", "keys", "new"]) show($("view-" + v), v === view);
  const tab = view === "new" ? "pipe" : view;
  for (const t of ["pipe", "del", "chan", "keys"]) $("tab-" + t).classList.toggle("on", t === tab);
  clearInterval(pollTimer);
  if (view === "new") resetForm();
  else if (view === "del") { loadDeliveries(); pollTimer = setInterval(loadDeliveries, 8000); }
  else if (view === "chan") loadChannels();
  else if (view === "keys") { show($("key-new"), false); loadKeys(); }
  else { loadPipeline(); pollTimer = setInterval(loadPipeline, 5000); } // keeps rates and the trace live
}

// ---------- start-up ----------

function showApp(email, network) {
  show($("boot"), false);
  show($("login"), false);
  show($("app"), true);
  $("who").textContent = email || "";
  $("net").textContent = network || "";
  wireForm();
  wireKeys();
  window.addEventListener("hashchange", route);
  route();
}

function showLogin(message) {
  show($("boot"), false);
  show($("app"), false);
  show($("login"), true);
  setError("login-error", message);
  $("signin").onclick = () => auth0Client.loginWithRedirect();
}

async function init() {
  let cfg;
  try { cfg = await (await fetch("/config.json")).json(); }
  catch { $("boot").textContent = "Could not reach the server."; return; }

  $("signout").onclick = () => { if (auth0Client) auth0Client.logout({ logoutParams: { returnTo: location.origin } }); };

  if (cfg.authDisabled) {
    $("signout").hidden = true; // nothing to sign out of in local mode
    showApp("dev@local", cfg.network);
    return;
  }

  auth0Client = await auth0.createAuth0Client({
    domain: cfg.auth0Domain,
    clientId: cfg.auth0ClientId,
    authorizationParams: { redirect_uri: location.origin, audience: cfg.auth0Audience },
    cacheLocation: "localstorage",
  });

  if (location.search.includes("code=") && location.search.includes("state=")) {
    try { await auth0Client.handleRedirectCallback(); }
    catch (e) { history.replaceState({}, "", location.pathname); return showLogin("Sign-in failed: " + e.message); }
    history.replaceState({}, "", location.pathname);
  }

  if (!(await auth0Client.isAuthenticated())) return showLogin("");
  const user = await auth0Client.getUser();
  showApp(user && user.email, cfg.network);
}

init();