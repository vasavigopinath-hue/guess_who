// Everything is saved in the browser (IndexedDB), so boards are still there after a refresh.
//   boards: { id, name, bg, slots: [ null | { photo, blurred } ] }   one record per board
//   photos: { id, src }                                               the actual images
// A fresh database name, so opening it never has to wait for an old tab that still
// has the previous version's database open. Old boards are copied over once.
const DB_NAME = "guess-who-boards";
const DB_VERSION = 1;
const OLD_DB_NAME = "guess-who";
const MAX_SIDE = 900; // resize big photos so they load fast and fit in storage
const DEFAULT_SLOTS = 24; // two full rows of 12
const MAX_SLOTS = 240;

const BACKGROUNDS = [
  { id: "scene", label: "Cartoon sky", css: 'url("bg.svg")' },
  { id: "#1e3a8a", label: "Navy" },
  { id: "#6d28d9", label: "Purple" },
  { id: "#be185d", label: "Pink" },
  { id: "#15803d", label: "Green" },
  { id: "#c2410c", label: "Orange" },
  { id: "#111827", label: "Black" },
];

const board = document.getElementById("board");
const bulkInput = document.getElementById("bulk-input");
const slotInput = document.getElementById("slot-input");
const remainingOut = document.getElementById("remaining");
const menu = document.getElementById("menu");
const menuBtn = document.getElementById("menu-btn");
const boardList = document.getElementById("board-list");
const swatches = document.getElementById("swatches");
const bgBtn = document.getElementById("bg-btn");

let db;
let boards = [];
let current; // the board on screen
const photoSrc = new Map(); // photo id -> data URL
let pickingSlot = null;

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

// ---------- storage ----------

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("boards")) d.createObjectStore("boards", { keyPath: "id" });
      if (!d.objectStoreNames.contains("photos")) d.createObjectStore("photos", { keyPath: "id" });
    };
    req.onsuccess = () => {
      const d = req.result;
      // If a future version of the game needs to upgrade, step aside instead of blocking it.
      d.onversionchange = () => {
        d.close();
        location.reload();
      };
      resolve(d);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Database is busy in another tab"));
  });
}

// Read what an older version of the game saved, without changing it. Resolves to
// { boards, photos } in the current format, or null if there's nothing to bring over.
function readOldData() {
  return new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(OLD_DB_NAME); // no version: never triggers an upgrade
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => req.transaction.abort(); // it didn't exist; don't create it
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
    req.onsuccess = () => {
      const d = req.result;
      const names = ["boards", "photos", "slots", "cards"].filter((n) => d.objectStoreNames.contains(n));
      if (!names.length) {
        d.close();
        return resolve(null);
      }
      const t = d.transaction(names);
      const got = {};
      names.forEach((n) => (t.objectStore(n).getAll().onsuccess = (e) => (got[n] = e.target.result)));
      t.onerror = () => {
        d.close();
        resolve(null);
      };
      t.oncomplete = () => {
        d.close();
        resolve(convertOld(got));
      };
    };
  });
}

function convertOld(got) {
  // The short-lived multi-board version already used the current format.
  if (got.boards && got.boards.length) return { boards: got.boards, photos: got.photos || [] };

  // Single-board versions: one photo per slot.
  let slots = [];
  if (got.slots) got.slots.forEach((r) => (slots[r.slot] = r));
  else if (got.cards) slots = got.cards.sort((a, b) => a.order - b.order);
  if (!slots.length) return null;

  let count = 0;
  try { count = Number(localStorage.getItem("guess-who-slots")) || 0; } catch {}
  const b = makeBoard("My Board");
  const photos = [];
  b.slots = Array.from({ length: Math.max(count || DEFAULT_SLOTS, slots.length) }, (_, i) => {
    const p = slots[i];
    if (!p || !p.src) return null;
    const id = newId();
    photos.push({ id, src: p.src });
    return { photo: id, blurred: !!p.blurred };
  });
  return { boards: [b], photos };
}

// Runs until it has finished once, so a slow first try is retried on the next visit.
async function importOldData() {
  try {
    if (localStorage.getItem("guess-who-imported")) return [];
  } catch {}
  const done = () => {
    try { localStorage.setItem("guess-who-imported", "1"); } catch {}
  };
  const old = await readOldData();
  if (!old) {
    done();
    return [];
  }
  await write("photos", (s) => old.photos.forEach((p) => s.put(p)));
  await write("boards", (s) => old.boards.forEach((b) => s.put(b)));
  done();
  old.photos.forEach((p) => photoSrc.set(p.id, p.src));
  return old.boards;
}

// Give up waiting on storage after a few seconds so the board always shows.
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out")), ms))]);
}

function write(storeName, fn) {
  if (!db) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeName, "readwrite");
    fn(t.objectStore(storeName));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  }).catch((err) => console.warn(err));
}

function readAll(storeName) {
  if (!db) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName).objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const saveBoard = (b = current) => write("boards", (s) => s.put(b));
const savePhoto = (id, src) => write("photos", (s) => s.put({ id, src }));
const deletePhotos = (ids) => ids.length && write("photos", (s) => ids.forEach((id) => s.delete(id)));

function rememberCurrent() {
  try { localStorage.setItem("guess-who-board", current.id); } catch {}
}

// ---------- images ----------

function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read " + file.name));
    };
    img.src = url;
  });
}

// A friendly name from a file name. Camera names like "IMG_1234" aren't names.
function nameFromFile(file) {
  const base = String(file.name || "").replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
  const cameraName = /^(img|image|photo|pxl|dsc|dscn|mvimg|screenshot|screen shot|whatsapp image)\b[\s\d.:at-]*$/i;
  if (!base || cameraName.test(base) || /^[\d\s.]+$/.test(base)) return "";
  return base.slice(0, 40);
}

// The name shown for a card: its own name, or "Person 5" by position.
const nameOf = (s, i) => (s && s.name) || `Person ${i + 1}`;

async function putPhoto(b, i, file) {
  try {
    const src = await resizeImage(file);
    const id = newId();
    photoSrc.set(id, src);
    savePhoto(id, src);
    while (b.slots.length <= i) b.slots.push(null);
    if (b.slots[i]) deletePhotos([b.slots[i].photo]);
    b.slots[i] = { photo: id, blurred: false };
    const name = nameFromFile(file);
    if (name) b.slots[i].name = name;
    saveBoard(b);
    markDirty();
    if (b === current) render();
  } catch (err) {
    console.warn(err);
  }
}

// Fill blank slots in order (starting at startAt), adding more slots if needed.
async function fillBlank(files, startAt = 0) {
  if (!editing) return;
  const b = current;
  const images = [...files].filter((f) => f.type.startsWith("image/"));
  let i = startAt;
  for (const file of images) {
    while (b.slots[i]) i++;
    if (i >= MAX_SLOTS) break;
    await putPhoto(b, i, file);
    i++;
  }
}

// ---------- slots ----------

function addSlot() {
  if (!editing || current.slots.length >= MAX_SLOTS) return;
  current.slots.push(null);
  saveBoard();
  markDirty();
  render();
}

// Delete one slot; the ones after it slide back to fill the gap.
function deleteSlot(i) {
  if (!editing) return;
  const [gone] = current.slots.splice(i, 1);
  if (gone) deletePhotos([gone.photo]);
  saveBoard();
  markDirty();
  render();
}

// ---------- boards ----------

function makeBoard(name) {
  return { id: newId(), name, bg: "scene", slots: Array.from({ length: DEFAULT_SLOTS }, () => null), created: Date.now() };
}

function switchTo(b) {
  current = b;
  rememberCurrent();
  applyBackground();
  render();
}

function addBoard() {
  if (!editing) return;
  const name = prompt("Name your new board", `Board ${boards.length + 1}`);
  if (name === null) return;
  const b = makeBoard(name.trim() || `Board ${boards.length + 1}`);
  boards.push(b);
  saveBoard(b);
  markDirty();
  switchTo(b);
  toggleMenu(false);
}

function renameBoard() {
  if (!editing) return;
  const name = prompt("Rename this board", current.name);
  if (name === null || !name.trim()) return;
  current.name = name.trim();
  saveBoard();
  markDirty();
  render();
}

function deleteBoard() {
  if (!editing) return;
  if (!confirm(`Delete "${current.name}" and all its photos?`)) return;
  const gone = current;
  deletePhotos(gone.slots.filter(Boolean).map((s) => s.photo));
  write("boards", (s) => s.delete(gone.id));
  boards = boards.filter((b) => b !== gone);
  if (!boards.length) {
    boards.push(makeBoard("My Board"));
    saveBoard(boards[0]);
  }
  markDirty();
  switchTo(boards[0]);
  toggleMenu(false);
}

function applyBackground() {
  const bg = current.bg || "scene";
  const solid = bg !== "scene";
  document.body.classList.toggle("solid-bg", solid);
  document.body.style.background = solid ? bg : "";
}

// ---------- rendering ----------

function render() {
  document.title = boards.length > 1 ? `${current.name} · Guess Who` : "Guess Who";
  board.innerHTML = "";
  current.slots.forEach((s, i) => board.appendChild(slotEl(s, i)));
  if (editing && current.slots.length < MAX_SLOTS) board.appendChild(addTile());

  // Every slot counts; blurring one knocks it out.
  const left = current.slots.filter((s) => !(s && s.blurred)).length;
  remainingOut.textContent = `${left} of ${current.slots.length} remaining`;
  renderMenu();
  renderPick();
}

function renderMenu() {
  boardList.innerHTML = "";
  for (const b of boards) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "menu-item";
    item.textContent = b.name;
    if (b === current) {
      item.disabled = true;
      item.setAttribute("aria-current", "true");
    } else {
      item.addEventListener("click", () => {
        switchTo(b);
        toggleMenu(false);
      });
    }
    boardList.appendChild(item);
  }

  swatches.innerHTML = "";
  for (const bg of BACKGROUNDS) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch";
    sw.title = bg.label;
    sw.setAttribute("aria-label", bg.label);
    sw.setAttribute("aria-pressed", String((current.bg || "scene") === bg.id));
    sw.style.background = bg.css ? `${bg.css} center / cover` : bg.id;
    sw.addEventListener("click", () => {
      if (!editing) return;
      current.bg = bg.id;
      saveBoard();
      markDirty();
      applyBackground();
      renderMenu();
    });
    swatches.appendChild(sw);
  }
}

function addTile() {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "add-slot";
  el.innerHTML = '<span aria-hidden="true">+</span>Add slot';
  el.addEventListener("click", addSlot);
  return el;
}

// A div rather than a <button>: inside a button, phones won't treat the photo as a
// real picture, so press-and-hold wouldn't offer Save to Photos / Copy / Share.
function slotEl(s, i) {
  const el = document.createElement("div");
  el.setAttribute("role", "button");
  el.tabIndex = 0;
  el.className = "slot" + (s ? (s.blurred ? " blurred" : "") : " empty");
  el.dataset.slot = i;

  const remove = document.createElement("span");
  remove.className = "remove";
  remove.setAttribute("role", "button");
  remove.textContent = "−";
  remove.title = "Delete this slot";
  remove.setAttribute("aria-label", "Delete this slot");

  if (!s) {
    el.setAttribute("aria-label", editing ? `Blank slot ${i + 1}: add a photo` : `Blank slot ${i + 1}`);
    if (editing) el.append(remove);
    else {
      el.setAttribute("aria-disabled", "true");
      el.tabIndex = -1;
    }
    return el;
  }

  el.setAttribute("aria-label", `${nameOf(s, i)}${s.blurred ? " (knocked out)" : ""}`);
  el.setAttribute("aria-pressed", String(s.blurred));

  const img = document.createElement("img");
  img.src = srcOf(s.photo);
  img.alt = "";
  applyFrame(img, s);
  img.draggable = !editing;
  // The photo sits in its own clipped box so the edit badges can hang over the corners.
  const photo = document.createElement("span");
  photo.className = "photo";
  photo.append(img);
  el.append(photo);
  if (editing) {
    const edit = document.createElement("span");
    edit.className = "edit-photo";
    edit.setAttribute("role", "button");
    edit.title = "Edit this photo";
    edit.setAttribute("aria-label", "Edit this photo");
    edit.textContent = "✎";
    el.append(edit, remove);
  }
  return el;
}

// Keyboard: Enter or Space acts like a click on the focused card.
board.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("slot")) {
    e.preventDefault();
    e.target.click();
  }
});

board.addEventListener("click", (e) => {
  const el = e.target.closest(".slot");
  if (!el || performance.now() < suppressClickUntil) return;
  const i = Number(el.dataset.slot);
  const s = current.slots[i];

  if (e.target.closest(".remove")) {
    deleteSlot(i);
    return;
  }
  if (e.target.closest(".edit-photo")) {
    openEditor(i);
    return;
  }
  if (!s) {
    if (!editing) return;
    pickingSlot = i;
    slotInput.click();
    return;
  }
  s.blurred = !s.blurred;
  saveBoard();
  render();
});

slotInput.addEventListener("change", () => {
  if (pickingSlot !== null && slotInput.files[0]) putPhoto(current, pickingSlot, slotInput.files[0]);
  pickingSlot = null;
  slotInput.value = "";
});

// ---------- menu ----------

function toggleMenu(open = menu.hidden) {
  menu.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
  if (!open) {
    swatches.hidden = true;
    bgBtn.setAttribute("aria-expanded", "false");
  }
}

menuBtn.addEventListener("click", () => toggleMenu());
document.addEventListener("click", (e) => {
  // e.target may have been re-rendered away (e.g. a swatch), so check it is still on the page
  if (!menu.hidden && e.target.isConnected && !menu.contains(e.target) && !menuBtn.contains(e.target)) toggleMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") toggleMenu(false);
});

document.getElementById("new-board").addEventListener("click", addBoard);
document.getElementById("rename-board").addEventListener("click", renameBoard);
document.getElementById("delete-board").addEventListener("click", deleteBoard);

bgBtn.addEventListener("click", () => {
  swatches.hidden = !swatches.hidden;
  bgBtn.setAttribute("aria-expanded", String(!swatches.hidden));
});

bulkInput.addEventListener("change", () => {
  fillBlank(bulkInput.files);
  bulkInput.value = "";
  toggleMenu(false);
});

document.getElementById("reset").addEventListener("click", () => {
  current.slots.forEach((s) => s && (s.blurred = false));
  pref(pickKey(), null); // a new round: pick again
  saveBoard();
  render();
  toggleMenu(false);
});

// ---------- drag and drop ----------

let dragDepth = 0;
const hasFiles = (e) => [...e.dataTransfer.types].includes("Files");

window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e) || !editing) return;
  e.preventDefault();
  dragDepth++;
  document.body.classList.add("dragging");
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove("dragging");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  // Dropping on a slot starts filling from that slot.
  const target = document.elementsFromPoint(e.clientX, e.clientY).find((n) => n.classList && n.classList.contains("slot"));
  fillBlank(e.dataTransfer.files, target ? Number(target.dataset.slot) : 0);
});

// ---------- saving to the website ----------
// Save uploads every board and photo, so the site shows them on any device.
// Blur state isn't saved: each device plays its own round.

const saveBtn = document.getElementById("save-btn");
const saveLabel = document.getElementById("save-label");
const pref = (key, value) => {
  try {
    if (value === undefined) return localStorage.getItem("guess-who-" + key);
    if (value === null) localStorage.removeItem("guess-who-" + key);
    else localStorage.setItem("guess-who-" + key, value);
  } catch {}
  return null;
};
let dirty = pref("dirty") === "1";
let saving = false;

// After saving, the board is locked: you can still knock people out and switch
// boards, but adding, deleting and changing things waits until you press Edit.
// A device that has never saved starts in edit mode so you can build a board.
let editing = pref("editing") !== null ? pref("editing") === "1" : !pref("synced");
document.body.classList.toggle("locked", !editing);

function setEditing(on) {
  editing = on;
  pref("editing", on ? "1" : "0");
  document.body.classList.toggle("locked", !on);
  toggleMenu(false);
  render();
  showSaveState();
}

function markDirty() {
  dirty = true;
  pref("dirty", "1");
  showSaveState();
}

function showSaveState(text) {
  saveLabel.textContent = text || (saving ? "Saving…" : !editing ? "Edit" : "Save");
  saveBtn.classList.toggle("unsaved", editing && dirty && !saving);
  saveBtn.title = editing ? "Save your boards to the website and lock them" : "Unlock the board to add, delete or change things";
  saveBtn.disabled = saving;
}

async function sha256(buffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// fetch() that asks for the save password once if the site has one set.
async function sendWithPassword(url, options) {
  for (let tries = 0; tries < 3; tries++) {
    const res = await fetch(url, { ...options, headers: { ...options.headers, "X-Save-Password": pref("pw") || "" } });
    if (res.status !== 401) return res;
    const pw = prompt(tries ? "That password didn't work. Try again:" : "Enter the save password:");
    if (pw === null) throw new Error("cancelled");
    pref("pw", pw);
  }
  throw new Error("wrong-password");
}

async function uploadPhoto(src) {
  const bytes = await (await fetch(src)).arrayBuffer();
  const name = (await sha256(bytes)) + ".jpg";
  const res = await sendWithPassword(`/api/photo?name=${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes,
  });
  if (!res.ok) throw await httpError("upload failed", res);
  return (await res.json()).url;
}

async function saveToSite() {
  if (saving) return;
  // Nothing new since the last save: just lock.
  if (!dirty && pref("synced")) return setEditing(false);
  saving = true;
  showSaveState();
  try {
    // 1. Upload photos that only exist on this device.
    const local = new Set();
    for (const b of boards) for (const s of b.slots) if (s && (photoSrc.get(s.photo) || "").startsWith("data:")) local.add(s.photo);
    let done = 0;
    for (const id of local) {
      showSaveState(`Saving ${++done}/${local.size}…`);
      const url = await uploadPhoto(photoSrc.get(id));
      for (const b of boards) {
        for (const s of b.slots) if (s && s.photo === id) s.photo = url;
        repointPick(b, id, url);
      }
      photoSrc.set(url, url);
      photoSrc.delete(id);
      await write("photos", (st) => {
        st.delete(id);
        st.put({ id: url, src: url });
      });
    }
    await write("boards", (st) => boards.forEach((b) => st.put(b)));

    // 2. Save the boards themselves.
    showSaveState("Saving…");
    const res = await sendWithPassword("/api/board", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boards: boards.map((b) => ({ id: b.id, name: b.name, bg: b.bg, created: b.created, slots: b.slots.map((s) => s && { photo: s.photo, ...(s.name ? { name: s.name } : {}), ...frameOf(s) }) })),
      }),
    });
    if (!res.ok) throw await httpError("save failed", res);
    pref("synced", (await res.json()).savedAt);
    dirty = false;
    pref("dirty", null);
    editing = false; // locked until Edit is pressed (setEditing runs below, after rendering)
  } catch (err) {
    console.warn(err);
    if (err.message !== "cancelled") alert(saveErrorMessage(err));
  } finally {
    saving = false;
    setEditing(editing); // re-renders: photos may now point at their saved copies
  }
}

async function httpError(message, res) {
  let body = {};
  try { body = await res.json(); } catch {}
  return Object.assign(new Error(message), { status: res.status, code: body.error, detail: body.detail });
}

function saveErrorMessage(err) {
  if (err.status === 503) return "Saving isn't set up yet: connect a Blob store to this project in Vercel (Storage → Blob), then redeploy.";
  if (err.status === 404) return "Saving only works on the Vercel site, not on a local copy.";
  if (err.message === "wrong-password") return "Wrong save password, so nothing was saved.";
  if (err.status) return `Couldn't save (error ${err.status}${err.code ? " " + err.code : ""}).${err.detail ? "\n\n" + err.detail : ""}`;
  return `Couldn't save: ${err.message || err}. Check your internet connection and try again.`;
}

// Load the boards saved on the site if they're newer than what this device has.
async function loadFromSite() {
  let data;
  try {
    const res = await withTimeout(fetch("/api/board", { cache: "no-store" }), 6000);
    if (!res.ok) return;
    data = await res.json();
  } catch {
    return; // offline or not on Vercel: keep using what's on this device
  }
  if (!data.savedAt || !Array.isArray(data.boards) || !data.boards.length) return;
  if (data.savedAt === pref("synced")) return;
  if (dirty && !confirm("There's a newer saved version of the boards on the website. Load it?\n\nChanges on this device that weren't saved will be replaced.")) {
    pref("synced", data.savedAt); // don't ask again for this version; saving will overwrite it
    return;
  }

  // Keep this device's blur state for photos that are still in the same spot.
  const blurredBefore = new Set();
  for (const b of boards) b.slots.forEach((s, i) => s && s.blurred && blurredBefore.add(`${b.id}|${i}|${s.photo}`));
  boards = data.boards.map((b) => ({
    ...b,
    slots: b.slots.map((s, i) => s && { photo: s.photo, ...(s.name ? { name: s.name } : {}), ...frameOf(s), blurred: blurredBefore.has(`${b.id}|${i}|${s.photo}`) }),
  }));
  photoSrc.clear();
  for (const b of boards) for (const s of b.slots) if (s) photoSrc.set(s.photo, s.photo);
  await write("photos", (st) => {
    st.clear();
    for (const id of photoSrc.keys()) st.put({ id, src: id });
  });
  await write("boards", (st) => {
    st.clear();
    boards.forEach((b) => st.put(b));
  });
  pref("synced", data.savedAt);
  dirty = false;
  pref("dirty", null);
  editing = false;
  pref("editing", "0");
  document.body.classList.add("locked");
  switchTo(boards.find((b) => current && b.id === current.id) || boards[0]);
  showSaveState();
}

saveBtn.addEventListener("click", () => (editing ? saveToSite() : setEditing(true)));

// Coming back to the tab picks up anything saved from another device meanwhile.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && current && !saving) loadFromSite();
});
showSaveState();

// ---------- photo framing (zoom and position) ----------
// A photo can be zoomed (1–4×) and moved; tx/ty are a percentage of the card.

const srcOf = (id) => photoSrc.get(id) || (id && id.startsWith("/api/") ? id : "");
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function frameOf(s) {
  return s && s.zoom > 1 ? { zoom: s.zoom, tx: s.tx || 0, ty: s.ty || 0 } : {};
}

function applyFrame(img, f) {
  const z = f && f.zoom > 1 ? f.zoom : 1;
  img.style.transform = z > 1 ? `scale(${z}) translate(${f.tx || 0}%, ${f.ty || 0}%)` : "";
}

// Keep the zoomed photo covering the whole card.
function clampFrame(f) {
  f.zoom = clamp(f.zoom, 1, 4);
  const max = ((f.zoom - 1) / (2 * f.zoom)) * 100;
  f.tx = clamp(f.tx, -max, max);
  f.ty = clamp(f.ty, -max, max);
}

// ---------- sheets (pop-up panels) ----------

function showSheet(sheet) {
  sheet.hidden = false;
  toggleMenu(false);
  const first = sheet.querySelector("button, input, [tabindex]");
  if (first) first.focus({ preventScroll: true });
}
function closeSheet(sheet) {
  sheet.hidden = true;
}
for (const sheet of document.querySelectorAll(".sheet")) {
  sheet.addEventListener("click", (e) => {
    if (e.target === sheet || e.target.closest("[data-close]")) closeSheet(sheet);
  });
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.querySelectorAll(".sheet:not([hidden])").forEach(closeSheet);
});

// ---------- my character for the round ----------
// A dropdown of everyone's names; hovering (or arrowing to) a name shows that
// character. Kept on this device only, one per board, so the other player
// can't see it.

const pickWrap = document.getElementById("my-pick");
const pickBtn = document.getElementById("pick-btn");
const pickImg = document.getElementById("pick-img");
const pickQ = document.getElementById("pick-q");
const pickName = document.getElementById("pick-name");
const pickReset = document.getElementById("pick-reset");
const pickPop = document.getElementById("pick-pop");
const pickList = document.getElementById("pick-list");
const pickPreview = document.getElementById("pick-preview");
const previewImg = document.getElementById("preview-img");
const previewName = document.getElementById("preview-name");

const pickKey = () => "pick-" + current.id;
let options = []; // [{ s, i }] for the open list
let active = -1;

// Everyone on the board, in board order.
const people = () => current.slots.map((s, i) => ({ s, i })).filter((p) => p.s);

// The pick is remembered as its photo plus name, so two cards that share a
// picture stay distinct; older saved picks are just the photo.
const pickId = (s) => s.photo + "|" + (s.name || "");
const isPicked = (s, id) => id === pickId(s) || id.split("|")[0] === s.photo; // survives renames

// A card's photo got a new id (saved online, or replaced): keep the pick on it.
function repointPick(b, from, to) {
  const v = pref("pick-" + b.id);
  if (v && v.split("|")[0] === from) pref("pick-" + b.id, to + v.slice(from.length));
}

function myPick() {
  const id = pref(pickKey());
  if (!id) return null;
  const all = people();
  return all.find((p) => id === pickId(p.s)) || all.find((p) => isPicked(p.s, id)) || null;
}

function renderPick() {
  const p = myPick();
  pickImg.hidden = !p;
  pickQ.hidden = !!p;
  pickReset.hidden = !p;
  pickName.textContent = p ? nameOf(p.s, p.i) : "Choose…";
  if (p) {
    pickImg.src = srcOf(p.s.photo);
    applyFrame(pickImg, p.s);
  }
  if (!pickPop.hidden) buildList();
}

function buildList() {
  options = people();
  pickList.innerHTML = "";
  pickList.removeAttribute("aria-activedescendant");
  if (!options.length) {
    const li = document.createElement("li");
    li.className = "pick-empty";
    li.textContent = "Add photos to the board first.";
    pickList.append(li);
    return;
  }
  const chosenP = myPick();
  options.forEach((p, n) => {
    const li = document.createElement("li");
    li.id = "pick-opt-" + n;
    li.className = "pick-option";
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(!!chosenP && chosenP.s === p.s));
    // The picture sits in a clipped frame so a zoomed photo can't spill over the name.
    const thumb = document.createElement("span");
    thumb.className = "opt-thumb";
    const img = document.createElement("img");
    img.src = srcOf(p.s.photo);
    img.alt = "";
    applyFrame(img, p.s);
    thumb.append(img);
    const label = document.createElement("span");
    label.textContent = nameOf(p.s, p.i);
    li.append(thumb, label);
    li.addEventListener("pointerenter", () => setActive(n, false));
    li.addEventListener("click", () => choose(n));
    pickList.append(li);
  });
}

function setActive(n, scroll = true) {
  if (!options.length) return;
  active = (n + options.length) % options.length;
  pickList.querySelectorAll(".pick-option").forEach((li, k) => li.classList.toggle("active", k === active));
  const li = document.getElementById("pick-opt-" + active);
  pickList.setAttribute("aria-activedescendant", li.id);
  if (scroll) li.scrollIntoView({ block: "nearest" });
  const p = options[active];
  previewImg.src = srcOf(p.s.photo);
  applyFrame(previewImg, p.s);
  previewName.textContent = nameOf(p.s, p.i);
  pickPreview.hidden = false;
}

function openPickList() {
  toggleMenu(false);
  buildList();
  pickPop.hidden = false;
  pickBtn.setAttribute("aria-expanded", "true");
  const chosenP = myPick();
  const at = chosenP ? options.findIndex((p) => p.s === chosenP.s) : -1;
  pickPreview.hidden = true;
  if (options.length) setActive(at >= 0 ? at : 0);
  pickList.focus({ preventScroll: true });
}

function closePickList(focusButton) {
  if (pickPop.hidden) return;
  pickPop.hidden = true;
  pickPreview.hidden = true;
  pickBtn.setAttribute("aria-expanded", "false");
  if (focusButton) pickBtn.focus();
}

function choose(n) {
  pref(pickKey(), pickId(options[n].s));
  closePickList(true);
  renderPick();
}

pickBtn.addEventListener("click", () => (pickPop.hidden ? openPickList() : closePickList(false)));
pickReset.addEventListener("click", () => {
  pref(pickKey(), null);
  renderPick();
});
pickList.addEventListener("keydown", (e) => {
  const keys = { ArrowDown: active + 1, ArrowUp: active - 1, Home: 0, End: options.length - 1 };
  if (e.key in keys) {
    e.preventDefault();
    setActive(keys[e.key]);
  } else if ((e.key === "Enter" || e.key === " ") && active >= 0) {
    e.preventDefault();
    choose(active);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closePickList(true);
  } else if (e.key === "Tab") {
    closePickList(false);
  }
});
document.addEventListener("click", (e) => {
  if (!pickPop.hidden && e.target.isConnected && !pickWrap.contains(e.target)) closePickList(false);
});

// ---------- photo editor ----------

const editor = document.getElementById("editor");
const editorFrame = document.getElementById("editor-frame");
const editorImg = document.getElementById("editor-img");
const editorZoom = document.getElementById("editor-zoom");
const editorFile = document.getElementById("editor-file");
const editorName = document.getElementById("editor-name");
let ed = null; // { i, photo, newSrc, zoom, tx, ty }

function openEditor(i) {
  const s = current.slots[i];
  if (!editing || !s) return;
  ed = { i, photo: s.photo, newSrc: null, zoom: s.zoom || 1, tx: s.tx || 0, ty: s.ty || 0 };
  editorImg.src = srcOf(s.photo);
  editorName.value = s.name || "";
  editorName.placeholder = `Person ${i + 1}`;
  drawEditor();
  showSheet(editor);
}

function drawEditor() {
  clampFrame(ed);
  editorZoom.value = ed.zoom;
  applyFrame(editorImg, ed);
}

editorZoom.addEventListener("input", () => {
  ed.zoom = Number(editorZoom.value);
  drawEditor();
});

// Drag with one finger (or the mouse) to move; pinch with two to zoom.
const touches = new Map();
let pinch = null;
editorFrame.addEventListener("pointerdown", (e) => {
  editorFrame.setPointerCapture(e.pointerId);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 2) {
    const [a, b] = [...touches.values()];
    pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: ed.zoom };
  }
});
editorFrame.addEventListener("pointermove", (e) => {
  const last = touches.get(e.pointerId);
  if (!last || !ed) return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size >= 2 && pinch) {
    const [a, b] = [...touches.values()];
    ed.zoom = pinch.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist);
  } else if (touches.size === 1) {
    const box = editorFrame.getBoundingClientRect();
    ed.tx += ((e.clientX - last.x) / (box.width * ed.zoom)) * 100;
    ed.ty += ((e.clientY - last.y) / (box.height * ed.zoom)) * 100;
  }
  drawEditor();
});
const releaseTouch = (e) => {
  touches.delete(e.pointerId);
  if (touches.size < 2) pinch = null;
};
editorFrame.addEventListener("pointerup", releaseTouch);
editorFrame.addEventListener("pointercancel", releaseTouch);
editorFrame.addEventListener("wheel", (e) => {
  e.preventDefault();
  ed.zoom *= Math.exp(-e.deltaY * 0.002);
  drawEditor();
}, { passive: false });

editorFile.addEventListener("change", async () => {
  const file = editorFile.files[0];
  editorFile.value = "";
  if (!file || !ed) return;
  try {
    ed.newSrc = await resizeImage(file);
    editorImg.src = ed.newSrc;
    if (!editorName.value.trim()) editorName.value = nameFromFile(file);
    Object.assign(ed, { zoom: 1, tx: 0, ty: 0 });
    drawEditor();
  } catch (err) {
    alert("That file couldn't be opened as a photo.");
  }
});

document.getElementById("editor-reset").addEventListener("click", () => {
  Object.assign(ed, { zoom: 1, tx: 0, ty: 0 });
  drawEditor();
});

document.getElementById("editor-done").addEventListener("click", () => {
  const s = current.slots[ed.i];
  if (s && s.photo === ed.photo) {
    if (ed.newSrc) {
      const id = newId();
      photoSrc.set(id, ed.newSrc);
      savePhoto(id, ed.newSrc);
      s.photo = id;
      // Drop the old picture unless another card still uses it.
      if (!boards.some((b) => b.slots.some((x) => x && x.photo === ed.photo))) {
        deletePhotos([ed.photo]);
        photoSrc.delete(ed.photo);
      }
      repointPick(current, ed.photo, id);
    }
    const name = editorName.value.trim().slice(0, 40);
    if (name) s.name = name;
    else delete s.name;
    delete s.zoom;
    delete s.tx;
    delete s.ty;
    if (ed.zoom > 1.001) Object.assign(s, { zoom: +ed.zoom.toFixed(3), tx: +ed.tx.toFixed(2), ty: +ed.ty.toFixed(2) });
    saveBoard();
    markDirty();
    render();
  }
  closeSheet(editor);
});

// ---------- people & names ----------
// Everyone in board order with a name box, plus adding people and pasting a
// whole list of names at once. Opening it switches to edit mode, like Edit.

const peopleSheet = document.getElementById("people");
const peopleList = document.getElementById("people-list");
const peopleAdd = document.getElementById("people-add");
const pasteToggle = document.getElementById("paste-toggle");
const pasteBox = document.getElementById("paste-box");
const pasteText = document.getElementById("paste-text");
const pasteResult = document.getElementById("paste-result");

function setName(s, value) {
  const name = value.trim().slice(0, 40);
  if (name) s.name = name;
  else delete s.name;
}

function buildPeople(focusIndex) {
  peopleList.innerHTML = "";
  const filled = current.slots.map((s, i) => ({ s, i })).filter((p) => p.s);
  if (!filled.length) {
    peopleList.innerHTML = '<li class="pick-empty">No one yet. Use + Add people.</li>';
    return;
  }
  for (const { s, i } of filled) {
    const li = document.createElement("li");
    li.className = "person-row";
    const thumb = document.createElement("span");
    thumb.className = "person-thumb";
    const img = document.createElement("img");
    img.src = srcOf(s.photo);
    img.alt = "";
    applyFrame(img, s);
    thumb.append(img);
    const num = document.createElement("span");
    num.className = "person-num";
    num.textContent = i + 1;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 40;
    input.value = s.name || "";
    input.placeholder = `Person ${i + 1}`;
    input.setAttribute("aria-label", `Name for card ${i + 1}`);
    input.autocomplete = "off";
    input.spellcheck = false;
    input.addEventListener("input", () => {
      setName(s, input.value);
      saveBoard();
      markDirty();
      renderPick();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const next = li.nextElementSibling && li.nextElementSibling.querySelector("input");
      if (next) next.focus();
      else input.blur();
    });
    li.append(thumb, num, input);
    peopleList.append(li);
    if (i === focusIndex) requestAnimationFrame(() => input.focus());
  }
}

function openPeople() {
  if (!editing) setEditing(true);
  pasteBox.hidden = true;
  pasteToggle.setAttribute("aria-expanded", "false");
  pasteResult.textContent = "";
  buildPeople();
  showSheet(peopleSheet);
}

document.getElementById("people-btn").addEventListener("click", openPeople);
// Closing the panel redraws the board with the new names.
new MutationObserver(() => peopleSheet.hidden && render()).observe(peopleSheet, { attributes: true, attributeFilter: ["hidden"] });

peopleAdd.addEventListener("change", async () => {
  const files = [...peopleAdd.files];
  peopleAdd.value = "";
  const firstBlank = current.slots.findIndex((s) => !s);
  await fillBlank(files);
  buildPeople(firstBlank >= 0 ? firstBlank : current.slots.length - files.length);
});

pasteToggle.addEventListener("click", () => {
  pasteBox.hidden = !pasteBox.hidden;
  pasteToggle.setAttribute("aria-expanded", String(!pasteBox.hidden));
  if (!pasteBox.hidden) pasteText.focus();
});

document.getElementById("paste-apply").addEventListener("click", () => {
  const raw = pasteText.value;
  const names = (raw.includes("\n") ? raw.split("\n") : raw.split(",")).map((n) => n.trim()).filter(Boolean);
  const filled = current.slots.filter(Boolean);
  if (!names.length) {
    pasteResult.textContent = "Paste some names first.";
    return;
  }
  filled.forEach((s, n) => n < names.length && setName(s, names[n]));
  saveBoard();
  markDirty();
  renderPick();
  buildPeople();
  const used = Math.min(names.length, filled.length);
  pasteResult.textContent =
    `Named ${used} ${used === 1 ? "person" : "people"}.` +
    (names.length > filled.length ? ` ${names.length - filled.length} extra name(s) weren't used.` : "") +
    (names.length < filled.length ? ` ${filled.length - names.length} still unnamed at the end.` : "") +
    " Press Save to share them.";
});

// ---------- rearranging cards (edit mode) ----------
// Like moving apps on an iPad: hold a card (touch) or drag it (mouse), and the
// other cards slide out of the way. Dropping saves the new order.

const HOLD_MS = 300;
const MOVE_PX = 8;
let press = null; // a pointer that went down on a card, not yet dragging
let drag = null; // { el, ghost, offX, offY }
let suppressClickUntil = 0;

board.addEventListener("pointerdown", (e) => {
  if (!editing || drag || e.button > 0) return;
  const el = e.target.closest(".slot");
  if (!el || e.target.closest(".remove, .edit-photo")) return;
  press = { el, id: e.pointerId, x: e.clientX, y: e.clientY, touch: e.pointerType !== "mouse" };
  if (press.touch) press.timer = setTimeout(() => press && startDrag(press.x, press.y), HOLD_MS);
});

window.addEventListener("pointermove", (e) => {
  if (drag) {
    if (e.pointerId === drag.id) moveDrag(e.clientX, e.clientY);
    return;
  }
  if (!press || e.pointerId !== press.id) return;
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < MOVE_PX) return;
  if (press.touch) {
    clearTimeout(press.timer); // moved before the hold finished: it's a scroll
    press = null;
  } else {
    startDrag(press.x, press.y);
    moveDrag(e.clientX, e.clientY);
  }
});

// The browser's own "drag the picture out" would steal the mouse while editing.
board.addEventListener("dragstart", (e) => editing && e.preventDefault());

window.addEventListener("pointerup", (e) => endPress(e, false));
window.addEventListener("pointercancel", (e) => endPress(e, true));
// While dragging, a finger moving must not scroll the page.
document.addEventListener("touchmove", (e) => drag && e.preventDefault(), { passive: false });

function startDrag(x, y) {
  const el = press.el;
  clearTimeout(press.timer);
  const box = el.getBoundingClientRect();
  const ghost = el.cloneNode(true);
  ghost.classList.add("drag-ghost");
  Object.assign(ghost.style, { left: box.left + "px", top: box.top + "px", width: box.width + "px", height: box.height + "px" });
  document.body.append(ghost);
  el.classList.add("drag-source");
  document.body.classList.add("rearranging");
  // `start` is the order when the drag began: every move is worked out from it,
  // so cards the finger passes over spring back instead of staying shuffled.
  drag = { el, ghost, id: press.id, offX: x - box.left, offY: y - box.top, start: [...board.children] };
  if (navigator.vibrate) navigator.vibrate(10);
}

function moveDrag(x, y) {
  drag.ghost.style.left = x - drag.offX + "px";
  drag.ghost.style.top = y - drag.offY + "px";
  if (y < 60) window.scrollBy(0, -12);
  else if (y > window.innerHeight - 60) window.scrollBy(0, 12);

  const under = document.elementFromPoint(x, y);
  const target = under && under.closest(".slot");
  if (!target || target === drag.el || !board.contains(target)) return;
  const order = drag.start.slice();
  const from = order.indexOf(drag.el);
  const to = order.indexOf(target);
  if (target.classList.contains("empty")) {
    // Over a blank spot: the photo goes right there and its old spot becomes
    // the gap, like placing an app icon anywhere on an iPad.
    [order[from], order[to]] = [order[to], order[from]];
  } else {
    // Over another photo: slot in there and the cards in between slide along.
    order.splice(from, 1);
    order.splice(to, 0, drag.el);
  }
  if (order.every((c, n) => board.children[n] === c)) return;
  slide(() => order.forEach((c) => board.append(c)));
}

// Animate cards from where they were to where they end up (FLIP). Uses the
// `translate` property so it doesn't fight the wiggle animation's transform.
function slide(change) {
  const cards = [...board.children];
  const before = new Map(cards.map((c) => [c, c.getBoundingClientRect()]));
  change();
  for (const c of cards) {
    if (c === drag.el) continue;
    const a = before.get(c);
    const b = c.getBoundingClientRect();
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    if (!dx && !dy) continue;
    c.style.transition = "none";
    c.style.translate = `${dx}px ${dy}px`;
    c.getBoundingClientRect();
    requestAnimationFrame(() => {
      c.style.transition = "translate 0.2s ease";
      c.style.translate = "0px 0px";
    });
  }
}

function endPress(e, cancelled) {
  if (press && e.pointerId === press.id) {
    clearTimeout(press.timer);
    press = null;
  }
  if (!drag || e.pointerId !== drag.id) return;
  drag.ghost.remove();
  document.body.classList.remove("rearranging");
  const order = [...board.querySelectorAll(".slot")].map((c) => Number(c.dataset.slot));
  const moved = order.some((n, i) => n !== i);
  drag = null;
  suppressClickUntil = performance.now() + 400; // the drop isn't a tap
  if (!cancelled && moved) {
    current.slots = order.map((n) => current.slots[n]);
    saveBoard();
    markDirty();
  }
  render();
}

// ---------- start up ----------

(async function init() {
  try {
    db = await withTimeout(openDb(), 4000);
    boards = (await readAll("boards")).sort((a, b) => (a.created || 0) - (b.created || 0));
    for (const p of await readAll("photos")) photoSrc.set(p.id, p.src);
    const imported = await withTimeout(importOldData(), 4000).catch(() => []);
    const have = new Set(boards.map((b) => b.id));
    boards = boards.concat(imported.filter((b) => !have.has(b.id))).sort((a, b) => (a.created || 0) - (b.created || 0));
  } catch (err) {
    db = null;
    console.warn("Saving is unavailable right now; changes won't be kept after a refresh.", err);
  }
  if (!boards.length) {
    boards.push(makeBoard("My Board"));
    saveBoard(boards[0]);
  }
  let savedId = null;
  try { savedId = localStorage.getItem("guess-who-board"); } catch {}
  // Photos added before this device ever saved haven't reached the website yet.
  if (!pref("synced") && boards.some((b) => b.slots.some(Boolean))) markDirty();
  switchTo(boards.find((b) => b.id === savedId) || boards[0]);
  loadFromSite();
})();
