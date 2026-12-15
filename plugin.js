// HubDeck plugin for MangoHud: a game's FPS, frame time, CPU power or GPU power on a deck key,
// and the Game dial (see below), which shows them on the round screen with the clock and the
// weather, over a picture, GIF or video of yours if you like, and, if it is turned on, the phone's
// notifications as they come, through KDE Connect.
//
// Reads the log MangoHud writes while it logs (mangohud.js), once a second while a control of the
// plugin is on screen, and starts or stops the logging through MangoHud's control socket. Talks to
// the KDE Connect daemon over the D-Bus session bus with `busctl`, only while a dial on screen has
// phone notifications on. Needs Node 22 or later; no packages. See README.md.

"use strict";

const { execFile, spawn } = require("node:child_process");
const { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { readFile, stat } = require("node:fs/promises");
const { homedir } = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { Worker } = require("node:worker_threads");
const draw = require("./dial.js");
const mangohud = require("./mangohud.js");
const pictures = require("./picture.js");
const videos = require("./video.js");
const scrolling = require("./scroll.js");

process.on("exit", () => (videos.stop(), scrolling.stop(), stopMonitor())); // an ffmpeg at work on a video, or the watch on KDE Connect, does not outlive the plugin

/** Where the picked weather places, the pictures' framing and the debug log are kept. */
const STATE_DIR = process.env.MANGOHUD_STATE_DIR || __dirname;

function run(program, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

// ---------- the game ----------

/** How often the logs are read again, and the keys and the game's value drawn again (ms). */
const READ_EVERY = 1000;
const VALUES = mangohud.VALUES;
/** folder -> what its newest log says (mangohud.js's read): read once a look, however many controls show it. */
const games = new Map();
/** When the logs were last read. */
let readAt = 0;

/** The value a control's settings pick, FPS unless one of the others. */
const valueOf = (settings) => (VALUES.includes(settings?.value) ? settings.value : "fps");

/** The folder a control's settings name: a path as typed or pasted (quotes around it or not), a file:// address, or ~/...; blank is the home folder, as for MangoHud. */
function folderOf(settings) {
  let folder = String(settings?.folder ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  if (folder.startsWith("file://")) {
    try {
      folder = fileURLToPath(folder);
    } catch {
      // not an address of a file: taken as typed
    }
  }
  if (folder === "~" || folder.startsWith("~/")) folder = path.join(homedir(), folder.slice(1));
  // a name that is no full path is taken from the home folder
  return path.resolve(homedir(), folder);
}

/** The control socket a control's settings name: MangoHud's control= setting, with or without its -%p. */
function socketOf(settings) {
  return String(settings?.socket ?? "").trim().replace(/^@/, "").replace(/-?%p$/, "") || "mangohud";
}

/** What the newest log in a folder says: read now if it was not read since the last look. */
function gameIn(folder) {
  let game = games.get(folder);
  if (!game) {
    game = mangohud.read(folder);
    games.set(folder, game);
  }
  return game;
}

const gameOf = (settings) => gameIn(folderOf(settings));

// ---------- the keys ----------

/** context -> { action, settings } of the controls on screen */
const controls = new Map();
/** context -> the title last sent, to send only changes */
const shown = new Map();
/** context -> { text, until } a short message on the key */
const notices = new Map();

/** What a key's title starts with where the unit alone does not say which value it is: both powers are in watts. */
const KEY_NAMES = { cpu_power: "CPU", gpu_power: "GPU" };

/** A key's title: its value ("144 FPS", "CPU 45 W"), or "–" while no game logs. */
function keyTitle(context, { settings }) {
  const notice = notices.get(context);
  if (notice && notice.until > Date.now()) return notice.text;
  const game = gameOf(settings);
  const value = valueOf(settings);
  if (!game.live) return "–";
  const text = mangohud.format(value, game.values[value]);
  return KEY_NAMES[value] ? `${KEY_NAMES[value]} ${text}` : text;
}

function render(context) {
  const control = controls.get(context);
  if (!control) return;
  if (control.action === "dial") return renderDial(context);
  const title = keyTitle(context, control);
  if (shown.get(context) === title) return;
  shown.set(context, title);
  send({ event: "setTitle", context, title });
}

function renderAll() {
  for (const context of controls.keys()) render(context);
}

function notice(context, text, ms = 2000) {
  notices.set(context, { text, until: Date.now() + ms });
  render(context);
  setTimeout(() => {
    notices.delete(context);
    render(context);
  }, ms + 50);
}

async function press(context, { settings }) {
  if ((settings?.press ?? "logging") !== "logging") return;
  const taken = await mangohud.toggleLogging(socketOf(settings));
  debug(`key ${context}: press, logging toggled in ${taken} MangoHud(s)`);
  if (!taken) notice(context, "No game");
}

// ---------- the Game dial ----------
//
// The dial shows a face: one of the game's values (the stat face), the clock or the weather.
// Turning goes through the game's values, or does another job (the volume, the faces, scrolling).
// The weather face works like HubDeck's own weather: turning goes through the next hours, a press
// shows today, tomorrow and three days. A press starts or stops MangoHud's logging, or does
// another job. The game and clock faces can have a picture, GIF or video behind them (see the
// dial's background picture, below).
// With phone notifications on (they are off unless picked), a new message from the phone takes
// the screen: turning goes through the messages, a press dismisses the one shown, and after a
// while untouched the face comes back. The dial holds exactly the notifications the phone still
// has (see the phone's notifications, below).

const FACES = ["stat", "clock", "weather"];
/** How often a dial whose face moves is looked at again: the weather's sky moves at this pace. */
const DIAL_EVERY = 200;
/** context -> { face, value, mode: "idle" | "message", index, touched, overlay: { uri, until }, view, pick, framing: { what, until } } */
const dials = new Map();
/** context -> the picture last sent */
const dialShown = new Map();
/** The setting that says where a value's ring is full, and its default. */
const FULL = { fps: ["fpsmax", 144], frametime: ["frametimemax", 33], cpu_power: ["cpupowermax", 150], gpu_power: ["gpupowermax", 300] };

function dialOf(context, settings) {
  if (!dials.has(context)) {
    const face = FACES.indexOf(settings?.face ?? "stat");
    dials.set(context, { face: face < 0 ? 0 : face, value: valueOf(settings), mode: "idle", index: 0, touched: 0, overlay: null, view: { hour: 0, mode: 0 }, pick: 0, framing: null });
  }
  return dials.get(context);
}

/** Does this dial show the phone's notifications? Off unless picked: then nothing is asked of KDE Connect for it. */
const messagesOn = (settings) => settings?.messages === "on";

/** The phone whose notifications this dial shows: its id, or null (none connected, or notifications off). */
const phoneOf = (settings) => (messagesOn(settings) ? resolve(settings) : null);

/** The phone's notifications this dial shows, oldest first. */
function dialNotes(p, settings) {
  const apps = String(settings?.apps ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
  return [...(p?.notes ?? [])].filter(([, n]) => !apps.length || apps.some((a) => String(n.appName).toLowerCase().includes(a)));
}

const popupMs = (settings) => Math.max(3, Number(settings?.popup ?? 10) || 10) * 1000;
const moves = (settings) => (settings?.motion ?? "yes") !== "no";

/** The values turning goes through: those picked, or only the one the face starts on when none is. */
function cycleOf(settings) {
  const picked = VALUES.filter((v) => (settings?.[`cycle_${v}`] ?? "yes") !== "no");
  return picked.length ? picked : [valueOf(settings)];
}

/** Where the ring of a value is full. */
function fullAt(settings, value) {
  const [key, otherwise] = FULL[value];
  const n = Number(settings?.[key]);
  return Number.isFinite(n) && n > 0 ? n : otherwise;
}

/** The value next to `value` among those turning goes through, the next or the one before; round and round. */
function stepValue(value, way, cycle) {
  let at = VALUES.indexOf(value);
  for (let i = 0; i < VALUES.length; i++) {
    at = around(at + way, VALUES.length);
    if (cycle.includes(VALUES[at])) return VALUES[at];
  }
  return value;
}

/** `waiting`: the phone's messages waiting, as a badge. */
function statFace(d, settings, waiting = 0) {
  const game = gameOf(settings);
  const cycle = cycleOf(settings);
  const v = game.values?.[d.value];
  return draw.stat(
    { live: game.live, program: game.program, text: mangohud.shown(d.value, v), label: mangohud.label(d.value), fill: Number.isFinite(v) ? v / fullAt(settings, d.value) : 0 },
    { index: cycle.indexOf(d.value), count: cycle.length, waiting },
  );
}

function dialPicture(context, { settings }) {
  const d = dialOf(context, settings);
  const now = Date.now();
  if (d.overlay && d.overlay.until > now) return d.overlay.uri;
  dress(settings);
  const id = phoneOf(settings);
  const p = id ? phone(id) : null;
  const notes = dialNotes(p, settings);
  const stays = popupMs(settings);
  if (d.mode === "message" && notes.length && now - d.touched < stays) {
    d.index = Math.min(Math.max(0, d.index), notes.length - 1);
    // the ring of time left moves in half-second steps
    const left = 1 - (Math.floor((now - d.touched) / 500) * 500) / stays;
    return draw.message(notes[d.index][1], d.index, notes.length, { left, now });
  }
  if (d.mode !== "idle") debug(`dial ${context}: mode ${d.mode} -> idle (${notes.length ? `shown ${Math.round((now - d.touched) / 1000)} s of ${stays / 1000}` : "no messages left"})`);
  d.mode = "idle";
  // the picture being zoomed or moved: shown as it sits, for a moment after the last turn
  if (d.framing && d.framing.until > now && FACES[d.face] !== "weather") return draw.framing(d.framing.what);
  const waiting = notes.length;
  switch (FACES[d.face]) {
    case "weather": {
      const w = weatherFor(settings);
      if (w.choose) {
        d.pick = Math.min(d.pick, w.choose.length - 1);
        return draw.places(w.typed, w.choose[d.pick], d.pick, w.choose.length);
      }
      if (!w.current) return draw.weatherNote(w.error, { waiting });
      return draw.scene(w, d.view, moves(settings) ? (Math.round(now / DIAL_EVERY) * DIAL_EVERY) / 1000 % 3600 : 0.4, { waiting });
    }
    case "clock":
      return draw.clock(new Date(now), { waiting, seconds: moves(settings), hour12: settings?.clock === "12" ? true : settings?.clock === "24" ? false : undefined });
    default:
      return statFace(d, settings, waiting);
  }
}

function renderDial(context) {
  const control = controls.get(context);
  if (!control) return;
  const uri = dialPicture(context, control);
  if (dialShown.get(context) === uri) return;
  if (!dialShown.has(context)) send({ event: "setTitle", context, title: "" }); // no label over the picture
  dialShown.set(context, uri);
  send({ event: "setImage", context, image: uri });
}

/**
 * Shows a picture over the dial's face for a moment. `picture` draws it: it is called once the
 * dial's own font and colours are set, which another dial may have changed while this one waited.
 */
function dialOverlay(context, picture, ms = 1500) {
  const d = dials.get(context);
  if (!d) return;
  dress(controls.get(context)?.settings);
  d.overlay = { uri: picture(), until: Date.now() + ms };
  renderDial(context);
  setTimeout(() => renderDial(context), ms + 20); // the face again on time, between two looks
}

/** The dials on screen that show this phone's notifications. */
function* dialsOf(id) {
  for (const [context, control] of controls) if (control.action === "dial" && phoneOf(control.settings) === id) yield [context, control];
}

/** A new notification arrived: dials that show its app switch to it. */
function dialsOnNew(id, noteId) {
  for (const [context, { settings }] of dialsOf(id)) {
    const notes = dialNotes(phone(id), settings);
    const at = notes.findIndex(([n]) => n === noteId);
    if (at < 0) continue;
    debug(`dial ${context}: a new message takes it (${at + 1} of ${notes.length})`);
    Object.assign(dialOf(context, settings), { mode: "message", index: at, touched: Date.now(), overlay: null });
    renderDial(context);
  }
  lookAgain(); // a message's ring of time left moves, and it ends on time
}

const around = (i, n) => ((i % n) + n) % n;

async function dialTurn(context, control, ticks) {
  if (DEBUG) debug(`dial ${context}: turn ${ticks}, before: ${debugDial(context, control.settings)}`);
  try {
    await dialTurned(context, control, ticks);
  } finally {
    if (DEBUG) debug(`dial ${context}: turn done, after: ${debugDial(context, control.settings)}`);
  }
}

async function dialTurned(context, { settings }, ticks) {
  if (!ticks) return;
  const d = dialOf(context, settings);
  dress(settings);
  const id = phoneOf(settings);
  const p = id ? phone(id) : null;
  const notes = dialNotes(p, settings);
  // a message on the screen: turning goes through the messages, whatever else it does
  if (d.mode === "message" && notes.length) {
    d.index = around(d.index + Math.sign(ticks), notes.length);
    d.touched = Date.now();
    return renderDial(context);
  }
  if (FACES[d.face] === "weather") {
    const w = weatherFor(settings);
    if (w.choose) {
      d.pick = around(d.pick + Math.sign(ticks), w.choose.length);
      return renderDial(context);
    }
    if ((settings?.weatherturn ?? "hours") === "hours") {
      if (!w.current) return;
      d.view = { mode: 0, hour: Math.min(Math.max(0, d.view.hour + ticks), Math.max(0, (w.hours?.length ?? 1) - 1)) };
      return renderDial(context);
    }
  }
  // the picture is being set up: turning zooms or moves it, on the faces that show it; the dial
  // is looked at more often meanwhile, as a face that moves is
  if (ADJUSTS.includes(settings?.adjust) && FACES[d.face] !== "weather") {
    adjustPicture(context, d, settings, ticks);
    return lookAgain();
  }
  switch (settings?.turn ?? "values") {
    case "values":
      // the clock and the weather have no values to go through
      if (FACES[d.face] !== "stat") return;
      d.value = stepValue(d.value, Math.sign(ticks), cycleOf(settings));
      return renderDial(context);
    case "volume":
      return systemVolume(context, ticks);
    case "scroll":
      return scrollWindow(context, settings, ticks);
    case "faces":
      d.face = around(d.face + Math.sign(ticks), FACES.length);
      d.view = { hour: 0, mode: 0 };
      renderDial(context);
      return lookAgain(); // a face that moves is looked at more often
    case "messages":
      if (!notes.length) return dialOverlay(context, () => draw.notice("No messages"));
      Object.assign(d, { mode: "message", index: notes.length - 1, touched: Date.now() });
      renderDial(context);
      return lookAgain(); // a message is looked at more often
  }
}

function nextFace(context, d) {
  d.face = (d.face + 1) % FACES.length;
  d.view = { hour: 0, mode: 0 };
  renderDial(context);
  lookAgain();
}

/** A press on the weather face. True when it was handled here. */
function weatherPress(context, d, settings) {
  const w = weatherFor(settings);
  if (w.choose) {
    pickPlace(w.typed, w.choose[Math.min(d.pick, w.choose.length - 1)]);
    d.pick = 0;
    renderAll();
    return true;
  }
  switch (settings?.weatherpress ?? "view") {
    case "view":
      if (!w.current) return false;
      // now, today, tomorrow, three days; then on to the next face when a press changes faces
      if (d.view.mode === 3 && (settings?.press ?? "logging") === "face") return false;
      d.view = { hour: 0, mode: (d.view.mode + 1) % 4 };
      renderDial(context);
      return true;
    case "forecast":
      if (!w.where) return false;
      // the page HubDeck's own weather opens
      send({ event: "openUrl", url: `https://www.meteoblue.com/en/weather/week/${w.where.latitude.toFixed(3)}N${w.where.longitude.toFixed(3)}E` });
      return true;
    case "refresh":
      weatherFor(settings, true);
      d.view = { hour: 0, mode: 0 };
      dialOverlay(context, () => draw.notice("Refreshing the weather…"), 900);
      return true;
  }
  return false;
}

async function dialPress(context, control) {
  if (DEBUG) debug(`dial ${context}: press, before: ${debugDial(context, control.settings)}`);
  try {
    await dialPressed(context, control);
  } finally {
    if (DEBUG) debug(`dial ${context}: press done, after: ${debugDial(context, control.settings)}`);
  }
}

async function dialPressed(context, { settings }) {
  const d = dialOf(context, settings);
  dress(settings);
  const id = phoneOf(settings);
  const p = id ? phone(id) : null;
  const notes = dialNotes(p, settings);
  try {
    if (d.mode === "message" && notes.length) {
      const [noteId, note] = notes[Math.min(d.index, notes.length - 1)];
      debug(`dial ${context}: press dismisses message ${Math.min(d.index, notes.length - 1) + 1} of ${notes.length} (dismissable: ${!!note.dismissable})`);
      if (!note.dismissable) return dialOverlay(context, () => draw.notice("The phone keeps this one"));
      await call(`${devicePath(id, "notifications")}/${noteId}`, `${IFACE}.notifications.notification`, "dismiss");
      phone(id).notes.delete(noteId);
      d.touched = Date.now();
      d.index = Math.max(0, d.index - 1);
      return renderAll();
    }
    // a place to pick comes first: there is no weather to show until then
    if (FACES[d.face] === "weather" && weatherFor(settings).choose) {
      debug(`dial ${context}: press picks a place`);
      return void weatherPress(context, d, settings);
    }
    // messages waiting: a press shows them, newest first
    if (notes.length) {
      debug(`dial ${context}: press shows the messages (${notes.length})`);
      Object.assign(d, { mode: "message", index: notes.length - 1, touched: Date.now() });
      renderDial(context);
      return lookAgain(); // a message is looked at more often
    }
    if (FACES[d.face] === "weather" && weatherPress(context, d, settings)) return void debug(`dial ${context}: press handled by the weather face`);
    debug(`dial ${context}: press does its own job (${String(settings?.press ?? "logging").slice(0, 20)})`);
    switch (settings?.press ?? "logging") {
      case "logging":
        return await loggingPress(context, settings);
      case "face":
        return nextFace(context, d);
      case "playpause":
        return await playPause(context);
    }
  } catch (e) {
    log(`dial: ${e.message}`);
    debugFile(`dial ${context}: press failed: ${e?.stack ?? e}`);
    dialOverlay(context, () => draw.notice("That didn't work"));
  }
}

/** Starts or stops MangoHud's logging, and says which it was: off if the log was being written just before. */
async function loggingPress(context, settings) {
  const folder = folderOf(settings);
  games.delete(folder); // how the log is now, not at the last look
  const was = gameIn(folder).live;
  const taken = await mangohud.toggleLogging(socketOf(settings));
  debug(`dial ${context}: logging toggled in ${taken} MangoHud(s); the log was ${was ? "live" : "not live"}`);
  if (!taken) return dialOverlay(context, () => draw.notice("MangoHud not found"));
  dialOverlay(context, () => draw.notice(was ? "Logging off" : "Logging on"));
}

// turns come faster than wpctl answers: add them up and send one change at a time
let volumeBusy = false;
let volumeTicks = 0;
async function systemVolume(context, ticks) {
  volumeTicks += ticks;
  if (volumeBusy) return;
  volumeBusy = true;
  try {
    while (volumeTicks) {
      const t = volumeTicks;
      volumeTicks = 0;
      const step = `${Math.abs(t) * 2}%${t > 0 ? "+" : "-"}`;
      await run("wpctl", ["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", step]);
    }
    const out = await run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"]);
    const v = Number(out.match(/([\d.]+)/)?.[1] ?? 0);
    const muted = /MUTED/.test(out);
    dialOverlay(context, () => draw.value(v, muted ? "Muted" : "Volume", { muted }));
  } catch (e) {
    logOnce(`volume: ${e.message}`);
    dialOverlay(context, () => draw.notice("Can't change the volume (wpctl)"));
  } finally {
    volumeBusy = false;
  }
}

/** Scrolls the window under the mouse: clockwise is up (or right) as HubDeck's own Scroll, or the other way round if picked. */
async function scrollWindow(context, settings, ticks) {
  const clicks = Math.min(10, Math.max(1, Math.round(Number(settings?.scrollamount) || 1)));
  const way = settings?.scrollway === "down" ? -1 : 1;
  try {
    await scrolling.scroll(way * ticks * clicks, settings?.scrollaxis === "horizontal");
  } catch (e) {
    logOnce(`scroll: ${e.message}`);
    dialOverlay(context, () => draw.notice(/python3/.test(e.message) ? "Can't scroll: python3 is missing" : "Can't scroll (see HubDeck's log)"));
  }
}

/** Play/pause the computer's player: the one playing, else the first. */
async function playPause(context) {
  const list = await run("busctl", ["--user", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames"]).catch(() => "");
  const names = list ? JSON.parse(list).data[0] : [];
  const players = names.filter((n) => n.startsWith("org.mpris.MediaPlayer2.") && !n.includes("kdeconnect"));
  if (!players.length) return dialOverlay(context, () => draw.notice("Nothing to play"));
  let chosen = players[0];
  for (const name of players) {
    const out = await run("busctl", ["--user", "--json=short", "get-property", name, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "PlaybackStatus"]).catch(() => "");
    if (out.includes('"Playing"')) {
      chosen = name;
      break;
    }
  }
  await run("busctl", ["--user", "call", chosen, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "PlayPause"]);
}

// ---------- the dial's background picture ----------
//
// A file named in the dial's settings by its path, behind the game and clock faces. (HubDeck
// 0.2.5 gives a plugin no setting that picks a file; its "target" one is made for apps.) It is only ever read:
// looked at again every couple of seconds, read again when it changed, never when it is too big.
// A PNG or JPEG is read into pixels and shrunk on a thread of its own (picture-worker.js), and
// the square the dial shows is cut out of that here, as a small PNG, each time the picture is
// zoomed or moved. A WebP goes to HubDeck as it is. A GIF that moves is read on that thread into
// the dial's squares, each with how long the file shows it; a timer of its own (playMoving) puts
// the next one on the dial when it is due. It is read again once it was zoomed or moved; until
// then its first picture stands still, as any still picture would. A video (video.js) is played
// the same way: ffmpeg is run on it once and ends, and what it made of the video's first seconds
// goes round as a GIF's pictures do.
// How each picture was zoomed and moved with the dial is remembered in pictures.json.

const PICTURES_FILE = path.join(STATE_DIR, "pictures.json");
const PICTURES_KEPT = 50;
const PICTURE_LOOK_EVERY = 2000;
/** A file that takes longer than this to read is given up. */
const PICTURE_READ_AT_MOST = 30_000;
/** A moving picture is cut anew this long after the dial last zoomed or moved it. */
const PICTURE_SETTLES = 1000;
/** How many squares cut out of one picture are kept: the one shown, and the ones just before. */
const CUTS_KEPT = 3;
/** What the "Picture: turning the dial" setting can be, besides off. */
const ADJUSTS = ["zoom", "x", "y"];
const [ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, MOVE_STEP] = [100, 400, 5, 4];
const within = (v, low, high) => Math.min(high, Math.max(low, v));
/** file -> { zoom (per cent), x, y (-100..100) }: how the picture was zoomed and moved. */
let framings = {};
try {
  const saved = JSON.parse(readFileSync(PICTURES_FILE, "utf8"));
  for (const [file, f] of Object.entries(saved)) {
    if ([f?.zoom, f?.x, f?.y].every(Number.isFinite)) framings[file] = { zoom: within(Math.round(f.zoom), ZOOM_MIN, ZOOM_MAX), x: within(Math.round(f.x), -100, 100), y: within(Math.round(f.y), -100, 100) };
  }
} catch {
  // none set up yet
}
/**
 * file -> { at, mtime, size, picture, why, loading, turned }: the files looked at, and why one is
 * not shown; `turned`: when the dial last zoomed or moved it. `picture`: { id, mime, data, width,
 * height } to go as it is, or { pixels, width, height, cuts } for one that was shrunk: its pixels,
 * and the squares cut out of it for the dial. A GIF that moves, or a video, has `moving` too: { key, frames,
 * lasts, at, until }: the framing its squares were cut for, the squares in the order they show
 * ({ id, mime, data }), how long each stays (ms), which one shows now and until when.
 */
const pictureFiles = new Map();
let pictureSerial = 0;

/** How a file's picture is zoomed and moved, as dial.js and picture.js take it. */
function framingOf(file) {
  const f = framings[file];
  return { zoom: (f?.zoom ?? 100) / 100, x: f?.x ?? 0, y: f?.y ?? 0 };
}
const framingKey = (framing) => `${framing.zoom} ${framing.x} ${framing.y}`;

/** A moving picture that was zoomed or moved since its squares were cut, and then left alone a moment. */
function toCutAnew(file, entry) {
  const moving = entry.picture?.moving;
  return !!moving && moving.key !== framingKey(framingOf(file)) && Date.now() - (entry.turned ?? 0) >= PICTURE_SETTLES;
}

/** The file the dial's settings name: a path as typed or pasted (quotes around it or not), a file:// address, or ~/... */
function pictureFile(settings) {
  let file = String(settings?.picture ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  if (file.startsWith("file://")) {
    try {
      file = fileURLToPath(file);
    } catch {
      // not an address of a file: said below, as any other name that is no full path
    }
  }
  if (file === "~" || file.startsWith("~/")) file = path.join(homedir(), file.slice(1));
  return file;
}

/** The dial's background picture with its framing, or null: none picked, not read yet, or not usable. */
function pictureOf(settings) {
  const file = pictureFile(settings);
  if (!file) return null;
  let entry = pictureFiles.get(file);
  if (!entry) {
    entry = { at: 0, mtime: -1, size: -1, picture: null, why: "", loading: false };
    pictureFiles.set(file, entry);
    if (pictureFiles.size > 8) pictureFiles.delete(pictureFiles.keys().next().value);
  }
  if (!entry.loading && (Date.now() - entry.at >= PICTURE_LOOK_EVERY || toCutAnew(file, entry))) {
    lookAtPicture(file, entry).catch((e) => {
      entry.loading = false;
      logOnce(`the dial's background picture: ${e.message}`);
    });
  }
  if (!entry.picture) return null;
  const framing = framingOf(file);
  const { pixels, width, height, moving } = entry.picture;
  if (moving && moving.key === framingKey(framing)) {
    // with motion off, the first picture stays
    return { ...moving.frames[moves(settings) ? moving.at : 0], width, height, ...framing, fitted: true };
  }
  return pixels ? { ...dialCut(entry.picture, framing), width, height, ...framing, fitted: true } : { ...entry.picture, ...framing };
}

/** The square of a shrunk picture that the dial shows when it is zoomed and moved so: { id, mime, data }. */
function dialCut(picture, framing) {
  const key = framingKey(framing);
  let cut = picture.cuts.get(key);
  if (!cut) {
    cut = { id: ++pictureSerial, mime: "image/png", data: pictures.dialCut(picture.pixels, pictures.seen(picture.width, picture.height, framing)).toString("base64") };
    if (picture.cuts.size >= CUTS_KEPT) picture.cuts.delete(picture.cuts.keys().next().value);
    picture.cuts.set(key, cut);
  }
  return cut;
}

/** The timer that waits for the next picture of a moving one to be due; null when none is waited for. */
let movingTimer = null;

/**
 * Moves a moving picture on to what shows at `now`; true when that is another one than before.
 * Pictures that were due while the plugin was busy are left out, so a round keeps its length;
 * after a long halt (the computer slept) it goes on from where it stood.
 */
function moveOn(moving, now) {
  if (!moving.until) {
    moving.until = now + moving.lasts[moving.at]; // just read: its first picture's time starts
    return false;
  }
  if (now < moving.until) return false;
  for (let i = 0; i < moving.frames.length && now >= moving.until; i++) {
    moving.at = (moving.at + 1) % moving.frames.length;
    moving.until += moving.lasts[moving.at];
  }
  if (now >= moving.until) moving.until = now + moving.lasts[moving.at];
  return true;
}

/**
 * The moving pictures' own clock: puts the picture that is due on each dial that shows one and
 * has motion on, and waits for the next. With no such dial it stops; the dial's regular look
 * starts it again.
 */
function playMoving() {
  clearTimeout(movingTimer);
  movingTimer = null;
  const now = Date.now();
  const moved = new Map(); // a moving picture -> did it change (two dials may show the same file)
  let next = Infinity;
  for (const [context, control] of controls) {
    if (control.action !== "dial" || !moves(control.settings)) continue;
    const moving = pictureFiles.get(pictureFile(control.settings))?.picture?.moving;
    if (!moving) continue;
    if (!moved.has(moving)) moved.set(moving, moveOn(moving, now));
    // a message shown in its place: the picture goes on in time, unseen; the message is drawn at the look
    if (moved.get(moving) && dials.get(context)?.mode !== "message") renderDial(context);
    next = Math.min(next, moving.until);
  }
  if (next < Infinity) movingTimer = setTimeout(playMoving, Math.max(1, next - Date.now()));
}

/** One file is read at a time: the next waits for this. */
let pictureQueue = Promise.resolve();

/**
 * Reads a picture file on a thread of its own: { pixels } (shrunk; with { moving } for a GIF that
 * moves, cut for `framing`), { picture } (as it is) or { why }, as picture.js's load() gives
 * them. Rejects when the file can't be read (the error then has `file` set) or when there is no
 * thread to read it on.
 */
function loadPicture(file, framing) {
  const job = pictureQueue.then(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, "picture-worker.js"), { workerData: { file, framing } });
        const timer = setTimeout(() => {
          worker.terminate();
          resolve({ why: "took too long to read" });
        }, PICTURE_READ_AT_MOST);
        const end = (settle, with_) => {
          clearTimeout(timer);
          settle(with_);
        };
        worker.once("message", (m) => (m?.failed ? end(reject, Object.assign(new Error(m.failed.message), { code: m.failed.code, file: true })) : end(resolve, m)));
        worker.once("error", (e) => end(reject, e));
        worker.once("exit", () => end(reject, new Error("the picture's reader stopped"))); // after an answer this changes nothing
      }),
  );
  pictureQueue = job.catch(() => {});
  return job;
}

/** The same for a video, which ffmpeg reads: one at a time too, in its turn among the pictures. */
function loadVideo(file, reader, framing, shown) {
  const job = pictureQueue.then(() => videos.load(file, reader, framing, shown));
  pictureQueue = job.catch(() => {});
  return job;
}

/** Draw what follows as this dial's settings ask, its background picture included. */
function dress(settings) {
  draw.look(settings, pictureOf(settings));
}

/** Reads the file if it is new or has changed. The plugin goes on meanwhile: a slow disk holds nothing up. */
async function lookAtPicture(file, entry) {
  entry.loading = true;
  let [picture, why, changed, note, video, remark] = [null, "", true, "", null, ""];
  // a video's first picture shows while ffmpeg cuts its squares, which takes some seconds
  const meanwhile = (pixels) => {
    if (entry.picture) return; // what was there stays until the new one is whole
    [entry.picture, entry.why] = [{ pixels, width: pixels.width, height: pixels.height, cuts: new Map(), id: ++pictureSerial }, ""];
    for (const [context, control] of controls) if (control.action === "dial" && pictureFile(control.settings) === file) renderDial(context);
  };
  const began = Date.now();
  try {
    if (!path.isAbsolute(file)) why = "needs its full path";
    else {
      const s = await stat(file);
      if (s.mtimeMs === entry.mtime && s.size === entry.size && !toCutAnew(file, entry)) changed = false;
      else {
        // a video may be any size: only its first seconds are read, and by ffmpeg
        video = s.isFile() ? await videos.formatOf(file) : null;
        if (!s.isFile()) why = "is not a file";
        else if (!video && s.size > pictures.MAX_FILE) why = pictures.tooBig(s.size);
        else {
          let found;
          const framing = framingOf(file);
          try {
            found = video ? await loadVideo(file, video, framing, meanwhile) : await loadPicture(file, framing);
          } catch (e) {
            if (e?.file) throw e; // the file can't be read: said below
            // no thread to be had: as the file is, when it is small enough for that
            logOnce(`the dial's background picture can't be shrunk here: ${e.message}`);
            found = s.size > pictures.MAX_BYTES ? { why: pictures.tooBig(s.size, pictures.MAX_BYTES) } : pictures.read(await readFile(file));
          }
          ({ picture = null, why = "", note = "", remark = "" } = found);
          if (found.pixels) picture = { pixels: found.pixels, width: found.pixels.width, height: found.pixels.height, cuts: new Map() };
          if (found.pixels && found.moving) {
            const { frames, lasts, cut, mime = "image/png" } = found.moving;
            picture.moving = { key: framingKey(framing), lasts, at: 0, until: 0, frames: frames.map((data) => ({ id: ++pictureSerial, mime, data })) };
            note = `${video ? "a video, " : ""}moving: ${frames.length} pictures for ${lasts.reduce((sum, ms) => sum + ms, 0) / 1000} s${cut ? `, the file's first ${pictures.PLAYED / 1000} s` : ""}`;
          } else if (found.pixels && video) {
            note = `a video${note ? `; ${note}` : ""}`;
          }
        }
        [entry.mtime, entry.size] = [s.mtimeMs, s.size];
      }
    }
  } catch (e) {
    why = e?.code === "ENOENT" ? "was not found" : `cannot be read (${String(e?.code ?? "error").slice(0, 20)})`;
    [entry.mtime, entry.size] = [-1, -1];
  }
  entry.at = Date.now();
  entry.loading = false;
  if (!changed || (!picture && !entry.picture && why === entry.why)) return;
  if (picture) picture.id = ++pictureSerial;
  const said = entry.why || entry.remark;
  [entry.picture, entry.why, entry.remark] = [picture, why, remark];
  why ||= remark; // said as a file that can't be used is, though the picture shows
  // what became of it, for the debug log: now, and again when the log is switched on later
  entry.said = picture ? (picture.pixels ? `kept at ${picture.width}x${picture.height}${picture.moving || video ? `, ${note}` : ""}` : `${picture.mime} ${picture.width}x${picture.height}, as it is${note ? ` (${note})` : ""}`) : `not shown: it ${why}`;
  debug(`background picture: ${picture ? `read in ${Date.now() - began} ms, ${Math.ceil(entry.size / 1024)} KB, ` : ""}${entry.said}`);
  // pictures no dial names any more are let go: a shrunk one is a few megabytes
  for (const other of pictureFiles.keys()) {
    if (other !== file && ![...controls.values()].some((c) => c.action === "dial" && pictureFile(c.settings) === other)) pictureFiles.delete(other);
  }
  if (why && why !== said) logOnce(`the dial's background picture ${why}`);
  for (const [context, control] of controls) {
    if (control.action !== "dial" || pictureFile(control.settings) !== file) continue;
    // said on the dial too, once: a plain background with no word why would be a riddle
    if (why && why !== said) dialOverlay(context, () => draw.notice(`The picture ${why}`), 5000);
    else renderDial(context);
  }
  // a moving picture plays from now, not from the next look, which may be a second away
  if (!movingTimer) playMoving();
}

let framingsTimer = null;
function saveFramings() {
  clearTimeout(framingsTimer);
  framingsTimer = null;
  try {
    writeFileSync(PICTURES_FILE, JSON.stringify(framings, null, 2));
  } catch (e) {
    logOnce(`cannot save the picture's place: ${e.message}`);
  }
}

/**
 * The dial turned while its settings say turning zooms or moves the picture. The new framing is
 * drawn at the dial's next look (DIAL_EVERY), not at every tick: each new framing is a new
 * picture to cut and to send.
 */
function adjustPicture(context, d, settings, ticks) {
  const file = pictureFile(settings);
  const entry = pictureFiles.get(file);
  if (!entry?.picture) return dialOverlay(context, () => draw.notice(file ? "No picture to adjust" : "Name a picture in the settings first"));
  entry.turned = Date.now();
  const what = settings.adjust;
  const by = Math.trunc(Number(ticks)) || 0;
  const f = { zoom: 100, x: 0, y: 0, ...framings[file] };
  if (what === "zoom") f.zoom = within(f.zoom + by * ZOOM_STEP, ZOOM_MIN, ZOOM_MAX);
  else f[what] = within(f[what] + by * MOVE_STEP, -100, 100);
  delete framings[file]; // the one set up last is kept longest
  framings[file] = f;
  for (const old of Object.keys(framings).slice(0, -PICTURES_KEPT)) delete framings[old];
  framingsTimer ??= setTimeout(saveFramings, 600); // one write for a run of turns
  d.framing = { what, until: Date.now() + 1500 };
  debug(`dial ${context}: picture ${what} -> ${f[what]}`);
}

// ---------- weather, from Open-Meteo (free, no account), as HubDeck's own weather gets it ----------

const GEOCODING = process.env.MANGOHUD_GEOCODING_URL ?? "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST = process.env.MANGOHUD_FORECAST_URL ?? "https://api.open-meteo.com/v1/forecast";
const WEATHER_EVERY = 15 * 60_000; // Open-Meteo updates every 15 minutes
const PLACES_FILE = path.join(STATE_DIR, "places.json");
const PLACES_KEPT = 50;
/** What was typed (lower case) -> { name, latitude, longitude }: the place found or picked for it. */
let picks = {};
try {
  const saved = JSON.parse(readFileSync(PLACES_FILE, "utf8"));
  for (const [typed, p] of Object.entries(saved)) if (isPlace(p)) picks[typed] = { name: String(p.name), latitude: p.latitude, longitude: p.longitude };
} catch {
  // none picked yet
}
/** What was typed (lower case) -> { hits, error, at, loading }: a search going on or waiting for a pick. */
const searches = new Map();
/** "lat,lon|units" -> { where, current, hours, days, error, at, loading } */
const weathers = new Map();

function isPlace(p) {
  return !!p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;
}

/**
 * The dial's place. A HubDeck with the city search for plugins stores `Name|lat|lon`; otherwise it
 * is the name typed (and dials set up before the search keep theirs in `city`).
 */
function placeOf(settings) {
  const value = String(settings?.place || settings?.city || "").trim();
  const [name, lat, lon] = value.split("|");
  const at = { latitude: Number(lat), longitude: Number(lon) };
  return lat !== undefined && lon !== undefined && lat.trim() && lon.trim() && isPlace(at) ? { name: name.trim(), where: at } : { name: value, where: null };
}

/**
 * The weather face's weather: { place, where, current, hours, days } once there is some,
 * { choose, typed } while several places have the name typed, { error } or {} (loading).
 * `again`: get it from Open-Meteo now, a press asked for it.
 */
function weatherFor(settings, again = false) {
  let { name: place, where } = placeOf(settings);
  if (!place && !where) return { error: "Type a city in the dial's settings" };
  if (!where) {
    const typed = place.toLowerCase();
    const pick = picks[typed];
    if (pick) {
      place = pick.name;
      where = { latitude: pick.latitude, longitude: pick.longitude };
    } else {
      const s = searches.get(typed);
      if (!s || (!s.loading && s.retry && Date.now() - s.at > 60_000)) search(typed, place);
      if (s?.hits) return { choose: s.hits, typed: place };
      return s?.error ? { error: s.error } : {};
    }
  }
  const units = settings?.units === "imperial" ? "imperial" : "metric";
  const key = `${where.latitude},${where.longitude}|${units}`;
  const w = weathers.get(key);
  if (!w?.loading && (!w || again || Date.now() - w.at > (w.error ? 60_000 : WEATHER_EVERY))) loadWeather(key, where, units);
  if (w?.current) return { ...w, place };
  return w?.error ? { error: w.error, where } : { where };
}

/**
 * Looks up a typed place: "Springfield" finds every Springfield, for the dial to pick from;
 * "Springfield, Illinois" or "Paris, US" narrows them by region, country or country code.
 */
async function search(typed, text) {
  searches.set(typed, { loading: true, at: Date.now() });
  try {
    const [name, ...rest] = text.split(",").map((s) => s.trim()).filter(Boolean);
    const geo = await fetchJson(`${GEOCODING}?name=${encodeURIComponent(name ?? "")}&count=10&language=en&format=json`);
    const wanted = rest.map((s) => s.toLowerCase());
    const hits = (Array.isArray(geo.results) ? geo.results : [])
      .filter((h) => isPlace(h) && typeof h.name === "string")
      .filter((h) => wanted.every((w) => [h.admin1, h.admin2, h.country, h.country_code].some((v) => String(v ?? "").toLowerCase().startsWith(w))))
      .map((h) => ({ name: h.name, detail: [h.admin1, h.country].filter((v) => typeof v === "string" && v).join(", "), latitude: h.latitude, longitude: h.longitude }));
    debug(`place search: ${hits.length} place(s) found (${Array.isArray(geo.results) ? geo.results.length : 0} in the answer)`);
    if (!hits.length) searches.set(typed, { error: `No place called ${text}. Check the spelling, or add the country, e.g. "Paris, France"`, at: Date.now() });
    else if (hits.length === 1) pickPlace(text, hits[0]);
    else searches.set(typed, { hits, at: Date.now() });
  } catch (e) {
    logOnce(`place search: ${e.message}`);
    debug(`place search failed: ${e.message}`);
    searches.set(typed, { error: "Can't search for the place right now", retry: true, at: Date.now() });
  }
  renderAll();
}

/** Remembers the place for what was typed, so it is asked once. */
function pickPlace(text, hit) {
  const typed = text.toLowerCase();
  delete picks[typed];
  picks[typed] = { name: hit.name, latitude: hit.latitude, longitude: hit.longitude };
  for (const old of Object.keys(picks).slice(0, -PLACES_KEPT)) delete picks[old];
  searches.delete(typed);
  try {
    writeFileSync(PLACES_FILE, JSON.stringify(picks, null, 2));
    debug(`place picked and saved (${Object.keys(picks).length} remembered)`);
  } catch (e) {
    logOnce(`cannot save the place: ${e.message}`);
    debug(`place picked, not saved: ${e.message}`);
  }
}

const numbers = (list) => (Array.isArray(list) ? list : []);

async function loadWeather(key, where, units) {
  const old = weathers.get(key);
  weathers.set(key, { ...old, where, loading: true });
  try {
    const unit = units === "imperial" ? "&temperature_unit=fahrenheit" : "";
    const f = await fetchJson(
      `${FORECAST}?latitude=${where.latitude.toFixed(4)}&longitude=${where.longitude.toFixed(4)}&current=temperature_2m,weather_code,is_day&hourly=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=3&timezone=auto${unit}`,
    );
    const code = (v) => (Number.isInteger(v) ? v : -1);
    if (!Number.isFinite(f.current?.temperature_2m)) throw new Error(typeof f.reason === "string" ? f.reason : "no weather in the answer");
    const current = { temperature: f.current.temperature_2m, code: code(f.current.weather_code), day: f.current.is_day !== 0 };
    // the hours from the current one on (the answer starts at midnight)
    const now = String(f.current.time ?? "").slice(0, 13);
    const times = numbers(f.hourly?.time).map(String);
    const start = Math.max(0, times.findIndex((x) => x.slice(0, 13) >= now));
    const hours = times
      .map((x, i) => [x.slice(11, 16), f.hourly.temperature_2m?.[i], code(f.hourly.weather_code?.[i])])
      .slice(start, start + 24)
      .filter(([, t]) => Number.isFinite(t));
    const days = numbers(f.daily?.time)
      .map((d, i) => [String(d), f.daily.temperature_2m_min?.[i], f.daily.temperature_2m_max?.[i], code(f.daily.weather_code?.[i])])
      .filter(([, lo, hi]) => Number.isFinite(lo) && Number.isFinite(hi));
    weathers.set(key, { where, current, hours, days, at: Date.now() });
    debug(`weather loaded: ${hours.length} hours, ${days.length} days`);
  } catch (e) {
    logOnce(`weather: ${e.message}`);
    debug(`weather failed: ${e.message}`);
    // keep showing the last weather if there was one
    weathers.set(key, { ...old, where, error: old?.current ? undefined : "No weather right now", at: Date.now(), loading: false });
  }
  renderAll();
}

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// ---------- the phone's notifications, from KDE Connect (optional) ----------
//
// As the KDE Connect plugin gets them: from the KDE Connect daemon (kdeconnectd) over the D-Bus
// session bus, with `busctl`. Only while a dial on screen has phone notifications on: the first
// such dial starts the watch, a `busctl monitor` for the daemon's signals and a look at the phones
// every minute, and the last one to leave stops it. With none on, nothing here runs: no busctl, no
// timer. KDE Connect missing or no phone connected: said once in HubDeck's log and on each such
// dial, looked at again each minute and whenever KDE Connect starts or a phone comes.
// Only the notifications: calls, the battery, media and texts are the KDE Connect plugin's.

const SERVICE = "org.kde.kdeconnect";
const ROOT = "/modules/kdeconnect";
const IFACE = "org.kde.kdeconnect.device";
const PHONES_EVERY = 60_000;

/** Calls a method; resolves with the reply's values (an array). */
async function call(path, iface, member, signature = "", ...args) {
  const sig = signature ? [signature, ...args.map(String)] : [];
  const out = await run("busctl", ["--user", "--json=short", "call", SERVICE, path, iface, member, ...sig]);
  return out.trim() ? JSON.parse(out).data : [];
}

/** Reads properties; resolves with { name: value }. */
async function props(path, iface, ...names) {
  const out = await run("busctl", ["--user", "--json=short", "get-property", SERVICE, path, iface, ...names]);
  const values = out.trim().split("\n").map((l) => JSON.parse(l).data);
  return Object.fromEntries(names.map((n, i) => [n, values[i]]));
}

const devicePath = (id, plugin = "") => `${ROOT}/devices/${id}${plugin ? "/" + plugin : ""}`;

/** id -> name of the paired phones that are connected now. */
let phones = new Map();
/** id -> { notes } */
const known = new Map();
/** True once KDE Connect has answered, false when it did not; null while it was not asked yet. */
let daemonUp = null;
/** Is KDE Connect watched: does a dial on screen show the phone's notifications? */
let watching = false;
/** The look at the phones every minute, while watching. */
let phonesTimer = null;

function phone(id) {
  if (!known.has(id)) known.set(id, { notes: new Map() });
  return known.get(id);
}

/** The phone a control means: by name or id, or the first connected one when blank. */
function resolve(settings) {
  const wanted = String(settings?.phone ?? "").trim().toLowerCase();
  if (!wanted) return phones.keys().next().value ?? null;
  for (const [id, name] of phones) if (name.toLowerCase() === wanted || id.toLowerCase() === wanted) return id;
  return null;
}

async function refreshPhones() {
  if (!watching) return; // the watch was stopped meanwhile
  try {
    const [names] = await call(ROOT, "org.kde.kdeconnect.daemon", "deviceNames", "bb", true, true);
    phones = new Map(Object.entries(names ?? {}));
    daemonUp = true;
  } catch (e) {
    if (phones.size) log(`KDE Connect not reachable: ${e.message}`);
    else logOnce(`phone notifications: KDE Connect not reachable: ${e.message}`);
    phones = new Map();
    daemonUp = false;
  }
  if (!watching) return void (phones = new Map());
  await Promise.all([...phones.keys()].map(loadNotes));
  debug(`phone notifications: KDE Connect ${daemonUp ? "answers" : "does not answer"}; ${phones.size} phone(s) connected, ${[...phones.keys()].reduce((n, id) => n + phone(id).notes.size, 0)} notification(s)`);
  renderAll();
  sayPhoneProblems();
}

/** "<context> <what>": what was said on a dial about KDE Connect or its phone; each is said once. */
const phoneSaid = new Set();

/** Says on each dial that shows the phone's notifications, once, that KDE Connect or the phone is missing. */
function sayPhoneProblems() {
  if (daemonUp === null) return; // not known yet
  for (const [context, { action, settings }] of controls) {
    if (action !== "dial" || !messagesOn(settings)) continue;
    const why = !daemonUp ? "KDE Connect not found" : resolve(settings) ? "" : "No phone connected";
    if (!why || phoneSaid.has(`${context} ${why}`)) continue;
    if (phoneSaid.size >= 200) phoneSaid.clear(); // not a list that grows for ever
    phoneSaid.add(`${context} ${why}`);
    logOnce(`phone notifications: ${why}`);
    debug(`dial ${context}: says ${why === "No phone connected" ? "no phone is connected" : "KDE Connect is not found"}`);
    dialOf(context, settings);
    dialOverlay(context, () => draw.notice(why), 5000);
  }
}

/** `fresh`: it arrived just now, so its age is known. */
async function loadNote(id, noteId, fresh = false) {
  try {
    const p = await props(`${devicePath(id, "notifications")}/${noteId}`, `${IFACE}.notifications.notification`, "appName", "title", "text", "dismissable");
    const notes = phone(id).notes;
    const old = notes.get(noteId);
    notes.delete(noteId); // re-inserted last: the newest is last
    notes.set(noteId, { ...p, at: old ? old.at : fresh ? Date.now() : null });
  } catch (e) {
    logOnce(`notification ${noteId}: ${e.message}`);
    phone(id).notes.delete(noteId);
  }
}

/** "id/noteId" -> { timer, posted }: notifications that changed and are read in a moment. */
const noteReads = new Map();
/**
 * Changed notifications are read one at a time, in the order they were announced: two read at
 * once can be answered the other way round, and the one answered last would pass for the newest.
 */
let noteQueue = Promise.resolve();

/**
 * A notification was posted or updated. An app that updates one many times a second (a download's
 * progress) is read once it pauses, or a few times a second at most, not once per update.
 */
function noteChanged(id, noteId, posted) {
  const key = `${id}/${noteId}`;
  const waiting = noteReads.get(key);
  if (waiting) {
    waiting.posted ||= posted;
    return;
  }
  const read = { posted };
  noteReads.set(key, read);
  setTimeout(async () => {
    noteReads.delete(key);
    if (!watching) return; // the watch was stopped meanwhile
    await (noteQueue = noteQueue.then(() => loadNote(id, noteId, read.posted)));
    renderAll();
    if (read.posted && phone(id).notes.has(noteId)) dialsOnNew(id, noteId);
  }, 150);
}

async function loadNotes(id) {
  try {
    const [ids] = await call(devicePath(id, "notifications"), `${IFACE}.notifications`, "activeNotifications");
    const notes = phone(id).notes;
    for (const n of [...notes.keys()]) if (!ids.includes(n)) notes.delete(n);
    for (const n of ids) if (watching && !notes.has(n)) await loadNote(id, n);
  } catch (e) {
    logOnce(`notifications of ${phones.get(id) ?? id}: ${e.message}`);
    phone(id).notes.clear();
  }
}

/** The `busctl monitor` that hears the daemon's signals, while watching; null when none runs. */
let monitor = null;
/** The timer that starts it again after it ended. */
let monitorTimer = null;
/**
 * The monitor is started through setpriv, which has Linux stop it when the plugin ends however
 * it ends: HubDeck ends a plugin by killing it, and a busctl left behind would wait on the bus
 * for good. Without setpriv, or one that can't do that, busctl is started as it is.
 */
let withSetpriv = true;

function startMonitor() {
  clearTimeout(monitorTimer);
  monitorTimer = null;
  if (!watching || monitor) return;
  const matches = [
    `type='signal',sender='${SERVICE}',path_namespace='${ROOT}'`,
    // KDE Connect started, quit or restarted
    `type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${SERVICE}'`,
  ];
  const args = ["--user", "--json=short", "monitor", ...matches.map((m) => `--match=${m}`)];
  const viaSetpriv = withSetpriv;
  const child = viaSetpriv ? spawn("setpriv", ["--pdeathsig", "TERM", "--", "busctl", ...args], { stdio: ["ignore", "pipe", "pipe"] }) : spawn("busctl", args, { stdio: ["ignore", "pipe", "pipe"] });
  monitor = child;
  const began = Date.now();
  let buffer = "";
  let unusable = false; // setpriv is missing, or can't do it
  child.stdout.setEncoding("utf8"); // a letter split between two reads stays whole
  child.stdout.on("data", (chunk) => {
    if (monitor !== child) return; // stopped: what it still had to say is not wanted
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try {
        onBusMessage(JSON.parse(line));
      } catch (e) {
        log(`bus message: ${e.message}`);
      }
    }
  });
  child.stderr.on("data", (d) => {
    const said = String(d).trim();
    if (viaSetpriv && said.startsWith("setpriv: failed to execute")) logOnce(`cannot run busctl: ${said}`);
    else if (viaSetpriv && said.startsWith("setpriv:")) unusable = true;
    else logOnce(`busctl monitor: ${said}`);
  });
  child.on("error", (e) => {
    if (viaSetpriv && e.code === "ENOENT") unusable = true;
    else logOnce(`cannot run busctl: ${e.message}`);
  });
  child.on("close", () => {
    if (monitor !== child) return; // stopped on purpose
    monitor = null;
    // a monitor that ran a while (the bus restarted) is started again soon; one that could not
    // run at all (no busctl, no session bus) every half minute, not over and over
    let wait = Date.now() - began < 10_000 ? 30_000 : 3000;
    // no setpriv here, or one that can't do it: busctl as it is, now
    if (unusable) [withSetpriv, wait] = [false, 0];
    if (watching) monitorTimer = setTimeout(startMonitor, wait);
  });
}

/** Stops the monitor, and its being started again. */
function stopMonitor() {
  clearTimeout(monitorTimer);
  monitorTimer = null;
  const child = monitor;
  monitor = null;
  child?.kill();
}

function onBusMessage(m) {
  const data = m.payload?.data ?? [];
  if (m.type !== "signal") return;
  if (m.member === "NameOwnerChanged") return void refreshPhones();
  const [, id, plugin, noteId] = (m.path ?? "").match(/^\/modules\/kdeconnect\/devices\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/) ?? [];
  switch (m.member) {
    case "deviceListChanged":
    case "deviceVisibilityChanged":
    case "deviceAdded":
    case "deviceRemoved":
    case "reachableChanged":
    case "pairStateChanged":
    case "pluginsChanged":
      return void refreshPhones();
  }
  if (!id) return;
  // of the phone's plugins only its notifications: a call (telephony), the battery, media and the
  // rest are left to the KDE Connect plugin
  if (plugin === "notifications" && !noteId) {
    const notes = phone(id).notes;
    if (m.member === "notificationPosted" || m.member === "notificationUpdated") {
      if (typeof data[0] === "string") noteChanged(id, data[0], m.member === "notificationPosted");
      return;
    }
    if (m.member === "notificationRemoved") notes.delete(data[0]);
    if (m.member === "allNotificationsRemoved") notes.clear();
  } else {
    return;
  }
  renderAll();
}

/**
 * Starts watching KDE Connect when a dial on screen has phone notifications on, and stops when
 * none has: called whenever the controls on screen or their settings change.
 */
function watchPhones() {
  const wanted = [...controls.values()].some((c) => c.action === "dial" && messagesOn(c.settings));
  if (wanted === watching) return;
  watching = wanted;
  if (wanted) {
    debug("phone notifications: a dial shows them; KDE Connect is watched");
    startMonitor();
    refreshPhones();
    phonesTimer = setInterval(refreshPhones, PHONES_EVERY); // in case a change went unannounced
    return;
  }
  debug("phone notifications: no dial shows them; KDE Connect is not watched");
  clearInterval(phonesTimer);
  phonesTimer = null;
  stopMonitor();
  // what was known is old by the time a dial wants it again
  phones = new Map();
  known.clear();
  daemonUp = null;
}

// ---------- the pace ----------
//
// Once a second the logs are read again and every control drawn again; a dial whose face moves
// (the weather's sky, the clock's ring of seconds) is drawn again every DIAL_EVERY while it shows
// that face, and so is a dial whose picture is being zoomed or moved or that shows a phone's
// message, with the logs still read once a second. A moving picture (a GIF, a video) has a clock
// of its own, playMoving, which draws the dial when the picture's next one is due: a dial that
// plays one is drawn then, with what changed meanwhile (the game's value, the clock), and not at
// the look, so it is sent no more pictures than its moving picture makes, ten a second at most.
// While a message is shown in its place, its pictures go on in time but none is sent: the message
// has none behind it. With no control of the plugin on screen nothing runs.

/** { timer, due } of the next look, or null. */
let looker = null;

/** Is a dial on screen showing a face that moves, its picture as it is being zoomed or moved, or a message? */
function movingDial() {
  for (const [context, { action, settings }] of controls) {
    if (action !== "dial") continue;
    const d = dialOf(context, settings);
    if (d.framing && d.framing.until > Date.now()) return true;
    if (d.mode === "message") return true; // its ring of time left, and its end, come on time
    if (!moves(settings)) continue;
    const face = FACES[d.face];
    if (face === "clock" || face === "weather") return true;
  }
  return false;
}

/**
 * Does a dial show a moving picture whose next picture is due within a second? It is drawn then,
 * not at the look. (Not while its picture is being zoomed or moved, or a message is shown in its
 * place: those are drawn at each look.)
 */
function playingSoon(context) {
  const { action, settings } = controls.get(context) ?? {};
  if (action !== "dial" || !moves(settings)) return false;
  const d = dialOf(context, settings);
  if (FACES[d.face] === "weather" || d.mode === "message" || (d.framing && d.framing.until > Date.now())) return false;
  const moving = pictureFiles.get(pictureFile(settings))?.picture?.moving;
  return !!moving?.until && moving.until - Date.now() <= READ_EVERY;
}

/** Plans the next look, or none when nothing is on screen. A look planned sooner stays. */
function lookAgain() {
  if (!controls.size) {
    clearTimeout(looker?.timer);
    looker = null;
    clearTimeout(movingTimer); // a moving picture's clock too: no dial shows it
    movingTimer = null;
    games.clear(); // what the logs said is old by the time a control is back
    return;
  }
  const due = Date.now() + (movingDial() ? DIAL_EVERY : READ_EVERY);
  if (looker && looker.due <= due) return;
  clearTimeout(looker?.timer);
  looker = { due, timer: setTimeout(look, due - Date.now()) };
}

function look() {
  looker = null;
  // a look a little early still reads: the dial's looks don't fall on the second
  if (Date.now() - readAt >= READ_EVERY - DIAL_EVERY / 2) {
    games.clear();
    readAt = Date.now();
  }
  // a moving picture has a clock of its own, which is started here when there is one to play
  if (!movingTimer) playMoving();
  for (const context of controls.keys()) if (!playingSoon(context)) render(context);
  lookAgain();
}

// ---------- HubDeck ----------

const { HUBDECK_PORT: port, HUBDECK_PLUGIN: pluginId, HUBDECK_TOKEN: token } = process.env;
const ws = new WebSocket(`ws://127.0.0.1:${port}`);

/** The pictures sent to HubDeck since the debug log last noted the memory, and their size. */
const sent = { pictures: 0, bytes: 0 };

function send(message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (message.event === "setImage") [sent.pictures, sent.bytes] = [sent.pictures + 1, sent.bytes + message.image.length];
  ws.send(JSON.stringify(message));
}

function log(message) {
  send({ event: "log", message: `mangohud: ${message}` });
}

// ---------- debug log: what HubDeck sends and what the dial does with it ----------
// On while a file named `debug` or `debug.txt` is in the plugin's folder (or with MANGOHUD_DEBUG=1):
// the folder is looked at every few seconds, so making or deleting the file switches the log
// while the plugin runs, and each switch is said in HubDeck's log. Every line goes to HubDeck's
// log and to debug.log next to the remembered places. No texts from the settings (folders,
// places, the picture's path, the phone's name), no game names, no messages, nor whom or what app
// they are from: only events, contexts, choices and counts.

/** The files that switch the log on: a file manager or an editor may add ".txt" to a new file's name. */
const DEBUG_NAMES = ["debug", "debug.txt"];
const DEBUG_LOOK_EVERY = 3000;
const debugAsked = () => process.env.MANGOHUD_DEBUG === "1" || DEBUG_NAMES.some((name) => existsSync(path.join(STATE_DIR, name)));
let DEBUG = debugAsked();
const DEBUG_FILE = path.join(STATE_DIR, "debug.log");
const DEBUG_FILE_MAX = 1_000_000;

function debugFile(line) {
  if (!DEBUG) return;
  try {
    let size = 0;
    try {
      size = statSync(DEBUG_FILE).size;
    } catch {
      // no file yet
    }
    if (size > DEBUG_FILE_MAX) writeFileSync(DEBUG_FILE, "");
    appendFileSync(DEBUG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // the folder cannot be written: HubDeck's log still has the line
  }
}

function debug(message) {
  if (!DEBUG) return;
  debugFile(message);
  log(`debug: ${message}`);
}

/** The settings that are choices, not texts. */
const DEBUG_CHOICES = ["face", "value", "turn", "press", "cycle_fps", "cycle_frametime", "cycle_cpu_power", "cycle_gpu_power", "fpsmax", "frametimemax", "cpupowermax", "gpupowermax", "scrollaxis", "scrollway", "scrollamount", "weatherturn", "weatherpress", "clock", "units", "motion", "font", "color", "intensity", "background", "darken", "adjust", "messages", "popup"];
/** The settings that are texts: of these only whether they are filled in. */
const DEBUG_TEXTS = ["folder", "socket", "place", "city", "picture", "phone", "apps"];

/** A control's settings for the debug log: the choices, and of the texts only whether they are filled in. */
function debugSettings(settings) {
  const s = settings ?? {};
  const choices = DEBUG_CHOICES.filter((k) => s[k] !== undefined).map((k) => `${k}=${String(s[k]).slice(0, 20)}`);
  const texts = DEBUG_TEXTS.filter((k) => String(s[k] ?? "").trim()).map((k) => `${k}:set`);
  const others = Object.keys(s).filter((k) => !DEBUG_CHOICES.includes(k) && !DEBUG_TEXTS.includes(k));
  return [...choices, ...texts, ...(others.length ? [`other keys: ${others.join(",").slice(0, 80)}`] : [])].join(" ") || "none";
}

/** What a dial is doing, in one line. */
function debugDial(context, settings) {
  const d = dials.get(context);
  if (!d) return "no state yet";
  let weather = "";
  if (FACES[d.face] === "weather") weather = ` weather=${weatherPeek(settings)}`;
  const game = games.get(folderOf(settings));
  const state = !game ? "not-read" : game.live ? "live" : game.file ? "not-live" : "no-log";
  let messages = "";
  if (messagesOn(settings)) {
    const id = resolve(settings);
    messages = ` mode=${d.mode} index=${d.index} messages=${dialNotes(id ? phone(id) : null, settings).length} phone=${id ? "found" : "none"}`;
  }
  return `face=${FACES[d.face]} value=${d.value} pick=${d.pick} view=${d.view.mode}/${d.view.hour} overlay=${d.overlay && d.overlay.until > Date.now() ? "yes" : "no"} log=${state}${weather}${messages}`;
}

/** The weather face's situation, without starting a search or a download. */
function weatherPeek(settings) {
  const { name, where } = placeOf(settings);
  if (!name && !where) return "no-place-typed";
  if (where) return "place-with-coordinates";
  const typed = name.toLowerCase();
  if (picks[typed]) return "place-picked";
  const s = searches.get(typed);
  if (!s) return "not-searched";
  if (s.loading) return "searching";
  if (s.hits) return `choose-of-${s.hits.length}`;
  return s.error ? "search-error" : "unknown";
}

/** While the log is on, what ends the plugin is put on record. */
const crashes = ["uncaughtException", "unhandledRejection"].map((what) => [
  what,
  (e) => {
    // the plugin ends as it would without this, and HubDeck starts it again; the reason is on record
    debugFile(`${what}: ${e?.stack ?? e}`);
    console.error(e);
    process.exit(1);
  },
]);
const debugStarted = () => `version ${require("./manifest.json").version}, node ${process.version}, pid ${process.pid}`;

// How much memory and processor the plugin and HubDeck take: noted when the log starts and
// every ten minutes while it is on, so that a long run can be judged from the log alone. Only
// read: the plugin's own figures from Node, HubDeck's from /proc (it started the plugin, so it
// is the plugin's parent). The processor and the pictures sent are counted from the note before,
// whether the log was on all that time or not.
const MEMORY_EVERY = Number(process.env.MANGOHUD_MEMORY_EVERY) || 600_000;
const MB = (bytes) => `${Math.round(bytes / 1048576)} MB`;
const share = (seconds, of) => `${((100 * seconds) / Math.max(of, 0.001)).toFixed(1)}% of a core`;
const lasted = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`);
/** When the memory was last noted, and the processor time the plugin (µs) and HubDeck (s) had used by then. */
let measured = null;

/** A program by its pid, from /proc: { parent, name, now, most (bytes of memory), cpu (seconds so far) }, or null. */
function programNow(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // what follows the name, which may hold spaces
    const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0) * 1024;
    return { parent: Number(fields[1]), name: (/^Name:\s+(.*)$/m.exec(status)?.[1] ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 30), now: kb("VmRSS"), most: kb("VmHWM"), cpu: (Number(fields[11]) + Number(fields[12])) / 100 };
  } catch {
    return null; // it has ended, or there is no /proc here
  }
}

/** The programs HubDeck started, and those they started, but for the plugin and its own: [how many, their memory (bytes)]. */
function othersNow(hubdeck) {
  try {
    const programs = new Map();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const p = programNow(Number(name));
      if (p) programs.set(Number(name), p);
    }
    // up from a program to the one that started it, and on: is HubDeck there, and not by way of the plugin?
    const under = (pid) => {
      for (let at = pid, steps = 0; steps < 64; steps++) {
        if (at === process.pid) return false;
        const up = programs.get(at)?.parent;
        if (up === hubdeck) return true;
        if (up === undefined || up <= 1) return false;
        at = up;
      }
      return false;
    };
    let [count, bytes] = [0, 0];
    for (const [pid, p] of programs) if (pid !== hubdeck && under(pid)) [count, bytes] = [count + 1, bytes + p.now];
    return [count, bytes];
  } catch {
    return [0, 0];
  }
}

/** One line for the debug log: see above. The next is due MEMORY_EVERY after it, whenever it was made. */
let memoryTimer = null;
function memoryNote() {
  clearTimeout(memoryTimer);
  memoryTimer = setTimeout(memoryNote, MEMORY_EVERY);
  if (!DEBUG) return;
  const now = Date.now();
  const mine = process.memoryUsage();
  const cpu = process.cpuUsage();
  const used = cpu.user + cpu.system;
  const since = measured ? (now - measured.at) / 1000 : process.uptime();
  const parts = [`plugin ${MB(mine.rss)} (most ${MB(process.resourceUsage().maxRSS * 1024)}; heap ${MB(mine.heapUsed)}), ${share((used - (measured?.cpu ?? 0)) / 1e6, since)}`];
  const hubdeck = programNow(process.ppid);
  if (hubdeck) {
    parts.push(`HubDeck (${hubdeck.name}, pid ${process.ppid}) ${MB(hubdeck.now)} (most ${MB(hubdeck.most)})${measured?.hubdeck === undefined ? "" : `, ${share(hubdeck.cpu - measured.hubdeck, since)}`}`);
    const [count, bytes] = othersNow(process.ppid);
    parts.push(`other programs it started: ${count}, ${MB(bytes)}`);
  }
  const playing = [...controls.values()].some((c) => c.action === "dial" && moves(c.settings) && pictureFiles.get(pictureFile(c.settings))?.picture?.moving);
  parts.push(`${measured ? `in the last ${lasted(since)}` : "since the plugin started"}: ${sent.pictures} pictures sent (${MB(sent.bytes)})`, `a moving picture ${playing ? "is" : "is not"} playing`, `the plugin has run for ${lasted(process.uptime())}`);
  measured = { at: now, cpu: used, hubdeck: hubdeck?.cpu };
  [sent.pictures, sent.bytes] = [0, 0];
  debug(`memory: ${parts.join("; ")}`);
}
if (DEBUG) for (const [what, record] of crashes) process.on(what, record);
// the debug file made or deleted while the plugin runs
setInterval(() => {
  const asked = debugAsked();
  if (asked === DEBUG) return;
  if (asked) {
    DEBUG = true;
    for (const [what, record] of crashes) process.on(what, record);
    debug(`debug log switched on: ${debugStarted()}; it is written to debug.log in the plugin's folder`);
    // what was read before the log was on
    for (const entry of pictureFiles.values()) if (entry.said) debug(`background picture, read earlier: ${entry.said}`);
    memoryNote();
  } else {
    debug("debug log switched off");
    DEBUG = false;
    for (const [what, record] of crashes) process.off(what, record);
  }
}, DEBUG_LOOK_EVERY);

const logged = new Set();
/** Logs a problem the first time it happens, not on every refresh. */
function logOnce(message) {
  if (logged.has(message)) return;
  if (logged.size >= 200) logged.clear(); // not a list that grows for ever
  logged.add(message);
  log(message);
}

ws.onopen = () => {
  send({ event: "register", plugin: pluginId, token });
  debug(`started: ${debugStarted()}; the debug log is on, written to debug.log in the plugin's folder`);
  memoryNote();
};

/** Controls whose press came as a keyDown and whose keyUp is still to come. */
const down = new Set();

/** A press: the dial's, or a key's. */
function pressed(context, control) {
  if (control.action === "dial") dialPress(context, control);
  else press(context, control).catch((e) => log(`press: ${e.message}`));
}

ws.onmessage = ({ data }) => {
  let m;
  try {
    m = JSON.parse(data);
  } catch {
    return; // not a message
  }
  if (DEBUG) {
    const extra = [m?.ticks !== undefined ? `ticks=${m.ticks}` : "", m?.event === "error" ? `message=${String(m.message).slice(0, 200)}` : "", m?.settings ? `settings: ${debugSettings(m.settings)}` : ""].filter(Boolean).join(" ");
    debug(`received ${m?.event} action=${m?.action} context=${m?.context}${extra ? ` ${extra}` : ""}`);
  }
  switch (m?.event) {
    case "willAppear":
      controls.set(m.context, { action: m.action, settings: m.settings ?? {} });
      shown.delete(m.context);
      dialShown.delete(m.context);
      if (m.action === "dial") {
        if (DEBUG && dials.has(m.context)) debug(`dial ${m.context}: willAppear forgets its state (was: ${debugDial(m.context, m.settings)})`);
        dials.delete(m.context); // settings changed: start from its face
      }
      watchPhones();
      render(m.context);
      sayPhoneProblems(); // a dial that came while KDE Connect or the phone is missing
      lookAgain();
      break;
    case "willDisappear":
      controls.delete(m.context);
      down.delete(m.context);
      shown.delete(m.context);
      dialShown.delete(m.context);
      watchPhones();
      lookAgain();
      break;
    case "keyDown": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      watchPhones();
      down.add(m.context);
      pressed(m.context, control);
      break;
    }
    case "keyUp": {
      // the release of a press that was done at its keyDown
      if (down.delete(m.context)) break;
      // A keyUp with no keyDown before it: HubDeck (0.2.5) sends a press this way when the control
      // also has a hold or a double press bound. It is the press, every time: quick presses in
      // a row all count. (So a hold also presses, and a double press never runs: it comes as two
      // presses.)
      debug(`${m.context}: keyUp without keyDown: taken as the press`);
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      watchPhones();
      pressed(m.context, control);
      break;
    }
    case "dialRotate": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      watchPhones();
      if (m.action === "dial") dialTurn(m.context, control, m.ticks);
      break;
    }
    case "error":
      console.error(m.message);
      break;
  }
};

// HubDeck closed the connection: quit, it starts the plugin again next time
ws.onclose = () => {
  if (framingsTimer) saveFramings();
  process.exit(0);
};
