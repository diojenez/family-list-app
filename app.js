// Family shopping list, phone app. Talks to Supabase directly: the database's access rules and triggers
// decide who may do what and fill in who/when/how. Changes made offline wait in a queue and go out when
// the phone is back online; every phone gets live updates.
"use strict";

const cfg = window.LIST_CONFIG;
const sb = supabase.createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true } });
const $ = (id) => document.getElementById(id);
const CLEARED_DAYS = 3;

const state = {
  me: null, lists: [], sections: [], items: [], cleared: [],
  listId: Number(localStorage.getItem("listId")) || null,
  queue: JSON.parse(localStorage.getItem("queue") || "[]"),
  showAllCleared: false, trash: [], showTrash: false,
};

// ---------------------------------------------------------------- start

async function start() {
  // Joined before and offline now (a store with no signal): work from the last copy.
  const known = localStorage.getItem("me");
  if (known && !navigator.onLine) return run(known);
  let { data: { session } } = await sb.auth.getSession();
  if (!session) {
    const r = await sb.auth.signInAnonymously();
    if (r.error) return known ? run(known) : fatal("Couldn't reach the list: " + r.error.message);
    session = r.data.session;
  }
  const { data: me, error } = await sb.from("members").select("name").eq("user_id", session.user.id).maybeSingle();
  if (error && known) return run(known);
  if (!me) return showJoin();
  localStorage.setItem("me", me.name);
  run(me.name);
}

async function run(name) {
  state.me = name;
  $("app").hidden = false;
  renderFromCache();
  sendShared();
  await refresh();
  listen();
  flush();
}

// ---------------------------------------------------------------- share to the kitchen display

// Opened from the phone's share menu (manifest share_target), or from an iPhone Shortcut that opens
// ./?share_url=<link>: put the shared page on the kitchen display's Cooking screen. Android sometimes sends
// the link inside the text, so look there too.
async function sendShared() {
  const q = new URLSearchParams(location.search);
  if (!q.has("share_url") && !q.has("share_text")) return;
  history.replaceState(null, "", location.pathname);
  const text = q.get("share_text") || "";
  const link = (q.get("share_url") || "").trim() || (text.match(/https?:\/\/\S+/) || [""])[0];
  if (!link) return setStatus("Nothing to send: that share had no web link.");
  sendToDisplay(link, q.get("share_title") || text.replace(link, ""));
}

// "Send link to Portal": paste a link to put it on the kitchen display. Any phone, iPhones included (they have no
// share menu for web apps).
$("send-open").onclick = () => { $("send-url").value = ""; $("send").showModal(); };
$("send-paste").onclick = async (e) => {
  e.preventDefault();
  try { $("send-url").value = (await navigator.clipboard.readText()).trim(); }
  catch { $("send-url").focus(); }   // no clipboard access: paste by hand
};
$("send").onclose = () => {
  const text = $("send-url").value, link = (text.match(/https?:\/\/\S+/) || [""])[0];
  if ($("send").returnValue !== "ok" || !text.trim()) return;
  if (!link) return setStatus("That isn't a web link.");
  sendToDisplay(link, text.replace(link, ""));
};

// Puts a page on the kitchen display's Cooking screen. With no title, the display names it after the page.
async function sendToDisplay(link, title) {
  title = (title || "").replace(/\s+/g, " ").trim().slice(0, 200);
  setStatus("Sending to the kitchen display…");
  const { error } = await sb.rpc("add_pin", { p_url: link, p_title: title });
  if (error) return setStatus(navigator.onLine ? "Couldn't send it: " + error.message : "Offline: share it again when connected");
  setStatus("On the kitchen display: " + (title || new URL(link).hostname) + ". Open Cooking there.");
  setTimeout(() => setStatus(""), 6000);
}

function showJoin() {
  $("join").hidden = false;
  $("join-go").onclick = async () => {
    const name = $("join-name").value.trim(), code = $("join-code").value.trim();
    if (!name || !code) return ($("join-error").textContent = "Enter your name and the household code.");
    $("join-go").disabled = true;
    const { data, error } = await sb.rpc("join_household", { code, display_name: name });
    $("join-go").disabled = false;
    if (error) return ($("join-error").textContent = error.message);
    if (!data) return ($("join-error").textContent = "That code isn't right.");
    $("join").hidden = true;
    start();
  };
}

function fatal(msg) { document.body.innerHTML = `<p class="screen error">${esc(msg)}</p>`; }

// ---------------------------------------------------------------- data

async function refresh() {
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const [l, s, o, c, t] = await Promise.all([
    sb.from("lists").select("*").order("sort").order("id"),
    sb.from("sections").select("*").order("sort"),
    sb.from("items").select("*").eq("checked", false),
    sb.from("items").select("*").eq("checked", true).gte("checked_at", since).order("checked_at", { ascending: false }).limit(200),
    sb.rpc("trash", { p_days: 14 }),
  ]);
  const err = l.error || s.error || o.error || c.error;
  if (err) return setStatus(navigator.onLine ? "Couldn't refresh: " + err.message : "Offline: showing the last copy");
  Object.assign(state, { lists: l.data, sections: s.data, items: o.data, cleared: c.data, trash: t.error ? [] : t.data });
  if (!state.lists.some((x) => x.id === state.listId)) state.listId = state.lists.find((x) => x.is_main)?.id;
  localStorage.setItem("cache", JSON.stringify({ lists: l.data, sections: s.data, items: o.data, cleared: c.data }));
  setStatus("");
  render();
}

function renderFromCache() {
  const c = JSON.parse(localStorage.getItem("cache") || "null");
  if (!c) return;
  Object.assign(state, c);
  if (!state.lists.some((x) => x.id === state.listId)) state.listId = state.lists.find((x) => x.is_main)?.id;
  render();
}

let refreshTimer;
function soon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 250); }

function listen() {
  sb.channel("list")
    .on("postgres_changes", { event: "*", schema: "public", table: "items" }, soon)
    .on("postgres_changes", { event: "*", schema: "public", table: "lists" }, soon)
    .subscribe();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { refresh(); flush(); } });
  window.addEventListener("online", () => { flush(); refresh(); });
  window.addEventListener("offline", () => setStatus("Offline: changes will sync when you're back online"));
}

// Changes go into a queue first (so nothing is lost offline), are shown at once, then sent in order.
function enqueue(op) {
  state.queue.push(op);
  localStorage.setItem("queue", JSON.stringify(state.queue));
  applyLocal(op);
  render();
  flush();
}

let flushing = false;
async function flush() {
  if (flushing || !state.queue.length || !navigator.onLine) return;
  flushing = true;
  try {
    while (state.queue.length) {
      const op = state.queue[0];
      const { error } = await send(op);
      if (error && isNetwork(error)) { setStatus("Offline: changes will sync when you're back online"); break; }
      if (error) setStatus("A change didn't go through: " + error.message);
      state.queue.shift();
      localStorage.setItem("queue", JSON.stringify(state.queue));
    }
  } finally { flushing = false; }
  if (!state.queue.length) refresh();
}

const isNetwork = (e) => /fetch|network|Failed to|Load failed/i.test(e.message || "");

function send(op) {
  switch (op.type) {
    case "add": return sb.rpc("add_item", { p_list: op.listId, p_name: op.name });
    case "check": return sb.from("items").update({ checked: op.checked }).eq("id", op.id);
    case "edit": return sb.from("items").update(op.patch).eq("id", op.id);
    case "remove": return sb.from("items").delete().eq("id", op.id);
    case "addList": return sb.from("lists").insert({ name: op.name, sort: state.lists.length });
    case "renameList": return sb.from("lists").update({ name: op.name }).eq("id", op.id);
    case "removeList": return sb.from("lists").delete().eq("id", op.id);
  }
}

// The same change, applied to what's on screen right away.
function applyLocal(op) {
  const now = new Date().toISOString();
  const all = () => state.items.concat(state.cleared);
  if (op.type === "add") {
    state.items.push({ id: "tmp-" + Math.random(), list_id: op.listId, name: op.name, section_id: null, checked: false,
                       added_at: now, added_by: state.me, added_via: "phone app", pending: true });
  } else if (op.type === "check") {
    const it = all().find((i) => i.id === op.id);
    if (!it) return;
    state.items = state.items.filter((i) => i !== it);
    state.cleared = state.cleared.filter((i) => i !== it);
    Object.assign(it, op.checked ? { checked: true, checked_at: now, checked_by: state.me, checked_via: "phone app" } : { checked: false });
    (op.checked ? state.cleared.unshift(it) : state.items.push(it));
  } else if (op.type === "edit") {
    Object.assign(all().find((i) => i.id === op.id) || {}, op.patch);
  } else if (op.type === "remove") {
    state.items = state.items.filter((i) => i.id !== op.id);
  } else if (op.type === "addList") {
    state.lists.push({ id: "tmp", name: op.name });
  } else if (op.type === "renameList") {
    Object.assign(state.lists.find((l) => l.id === op.id) || {}, { name: op.name });
  } else if (op.type === "removeList") {
    state.lists = state.lists.filter((l) => l.id !== op.id);
    state.listId = state.lists.find((l) => l.is_main)?.id;
  }
}

// ---------------------------------------------------------------- screen

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function when(iso) {
  if (!iso) return "";
  const d = new Date(iso), now = new Date();
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const days = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
  if (days === 0) return "today " + t;
  if (days === 1) return "yesterday " + t;
  if (days < 7) return d.toLocaleDateString([], { weekday: "short" }) + " " + t;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function setStatus(msg) { $("status").textContent = msg; $("status").hidden = !msg; }

function render() {
  localStorage.setItem("listId", state.listId);
  const open = (l) => state.items.filter((i) => i.list_id === l.id).length;
  $("tabs").innerHTML = state.lists.map((l) =>
    `<button class="tab${l.id === state.listId ? " on" : ""}" data-list="${l.id}">${esc(l.name)}${open(l) ? ` <span>${open(l)}</span>` : ""}</button>`
  ).join("") + `<button class="tab add" id="tab-add" aria-label="New list">+</button>`;

  const secName = (id) => state.sections.find((s) => s.id === id)?.name ?? "Sorting…";
  const secSort = (id) => state.sections.find((s) => s.id === id)?.sort ?? 98;
  const mine = state.items.filter((i) => i.list_id === state.listId)
    .sort((a, b) => secSort(a.section_id) - secSort(b.section_id) || a.added_at.localeCompare(b.added_at));
  let html = "";
  if (!mine.length) html += `<p class="empty">Nothing on this list.</p>`;
  let last;
  for (const i of mine) {
    if (i.section_id !== last) { html += `<h2>${esc(secName(i.section_id))}</h2>`; last = i.section_id; }
    html += `<div class="item${i.pending ? " pending" : ""}" data-id="${i.id}">
      <button class="box" aria-label="Got it: ${esc(i.name)}"></button>
      <span class="name">${esc(i.name)}</span>
      <button class="more" aria-label="Details for ${esc(i.name)}">⋯</button></div>`;
  }

  const cutoff = Date.now() - CLEARED_DAYS * 864e5;
  const cleared = state.cleared.filter((i) => i.list_id === state.listId);
  const shown = state.showAllCleared ? cleared : cleared.filter((i) => new Date(i.checked_at) >= cutoff);
  if (cleared.length) {
    html += `<h2 class="cleared-head">Recently cleared</h2>`;
    for (const i of shown) {
      html += `<div class="item done" data-id="${i.id}">
        <button class="box" aria-label="Put back: ${esc(i.name)}">✓</button>
        <span class="name"><s>${esc(i.name)}</s><small>${esc(when(i.checked_at))}${i.checked_by ? " · " + esc(i.checked_by) : ""}</small></span>
        <button class="more" aria-label="Details for ${esc(i.name)}">⋯</button></div>`;
    }
    if (!state.showAllCleared && shown.length < cleared.length)
      html += `<button class="link" id="more-cleared">Show the last two weeks (${cleared.length})</button>`;
  }

  // Removed by mistake? Two weeks of the trash for this list, folded away until asked for.
  const list = state.lists.find((x) => x.id === state.listId);
  const trash = state.trash.filter((t) => list && t.list_name === list.name);
  if (trash.length && !state.showTrash)
    html += `<button class="link" id="show-trash">Recently removed (${trash.length})</button>`;
  if (trash.length && state.showTrash) {
    html += `<h2 class="cleared-head">Recently removed</h2>`;
    for (const t of trash)
      html += `<div class="item removed" data-trash="${t.id}">
        <span class="name">${esc(t.name)}<small>${esc(when(t.deleted_at))}${t.deleted_by ? " · " + esc(t.deleted_by) : ""}</small></span>
        <button class="putback">Put back</button></div>`;
  }
  $("items").innerHTML = html;
}

// ---------------------------------------------------------------- actions

$("add").onsubmit = (e) => {
  e.preventDefault();
  // Several at once: "milk, eggs, bread"
  const names = $("add-name").value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  for (const name of names) {
    const dup = state.items.find((i) => i.list_id === state.listId && i.name.toLowerCase() === name.toLowerCase());
    if (dup) { flash(dup.id); continue; }
    enqueue({ type: "add", listId: state.listId, name });
  }
  $("add-name").value = "";
};

// Needs the network: the trash lives only in the database.
async function putBack(id) {
  setStatus("Putting it back…");
  const { error } = await sb.rpc("restore_item", { p_id: id });
  if (error) return setStatus(navigator.onLine ? "Couldn't put it back: " + error.message : "Offline: try again when connected");
  setStatus("");
  await refresh();
}

function flash(id) {
  const el = document.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1200);
  setStatus("Already on the list");
  setTimeout(() => setStatus(""), 1500);
}

$("items").onclick = (e) => {
  if (e.target.id === "more-cleared") { state.showAllCleared = true; return render(); }
  if (e.target.id === "show-trash") { state.showTrash = true; return render(); }
  const tr = e.target.closest(".putback") && e.target.closest("[data-trash]");
  if (tr) return putBack(tr.dataset.trash);
  const row = e.target.closest(".item");
  if (!row || row.classList.contains("pending")) return;
  const id = row.dataset.id;
  if (e.target.closest(".more")) return openSheet(id);
  enqueue({ type: "check", id, checked: !row.classList.contains("done") });
};

$("tabs").onclick = (e) => {
  const b = e.target.closest(".tab");
  if (!b) return;
  if (b.id === "tab-add") { $("newlist-name").value = ""; return $("newlist").showModal(); }
  state.listId = Number(b.dataset.list);
  state.showAllCleared = false; state.showTrash = false;
  render();
};

// Long-press a list's name to rename or remove it (not the main list).
let pressTimer;
$("tabs").addEventListener("pointerdown", (e) => {
  const b = e.target.closest(".tab[data-list]");
  if (!b) return;
  pressTimer = setTimeout(() => {
    const l = state.lists.find((x) => x.id === Number(b.dataset.list));
    if (!l) return;
    const name = prompt(l.is_main ? "Rename the main list" : "Rename this list, or clear the name to remove it", l.name);
    if (name === null) return;
    if (name.trim()) enqueue({ type: "renameList", id: l.id, name: name.trim() });
    else if (!l.is_main && confirm(`Remove the ${l.name} list and everything on it?`)) enqueue({ type: "removeList", id: l.id });
  }, 600);
});
["pointerup", "pointerleave", "pointercancel"].forEach((t) => $("tabs").addEventListener(t, () => clearTimeout(pressTimer)));

$("newlist").onclose = () => {
  const name = $("newlist-name").value.trim();
  if ($("newlist").returnValue === "ok" && name) enqueue({ type: "addList", name });
};

let sheetId = null;
function openSheet(id) {
  const it = state.items.concat(state.cleared).find((i) => i.id === id);
  if (!it) return;
  sheetId = id;
  $("sheet-name").value = it.name;
  const how = (by, via) => [by && "by " + by, via && "via " + via].filter(Boolean).join(" ");
  $("sheet-info").textContent = `Added ${when(it.added_at)} ${how(it.added_by, it.added_via)}` +
    (it.checked ? `. Cleared ${when(it.checked_at)} ${how(it.checked_by, it.checked_via)}.` : ".");
  $("sheet-section").innerHTML = state.sections.map((s) => `<option value="${s.id}"${s.id === it.section_id ? " selected" : ""}>${esc(s.name)}</option>`).join("");
  $("sheet-list").innerHTML = state.lists.map((l) => `<option value="${l.id}"${l.id === it.list_id ? " selected" : ""}>${esc(l.name)}</option>`).join("");
  $("sheet-delete").hidden = it.checked;
  $("sheet").showModal();
}

$("sheet").onclose = () => {
  const it = state.items.concat(state.cleared).find((i) => i.id === sheetId);
  if (!it) return;
  if ($("sheet").returnValue === "delete") return enqueue({ type: "remove", id: it.id });
  const patch = {};
  const name = $("sheet-name").value.trim();
  if (name && name !== it.name) patch.name = name;
  const sec = Number($("sheet-section").value), list = Number($("sheet-list").value);
  if (sec !== it.section_id) patch.section_id = sec;
  if (list !== it.list_id) patch.list_id = list;
  if (Object.keys(patch).length) enqueue({ type: "edit", id: it.id, patch });
};

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
start();
