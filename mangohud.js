// MangoHud's logs and its control socket: finding the log a game is writing, what it says now, and
// starting or stopping the logging. Plain functions that know nothing of HubDeck.
//
// MangoHud writes a log to <output_folder>/<program>_<YYYY-MM-DD_HH-MM-SS>.csv (the home folder
// when output_folder is not set): a line naming the system's details, a line of them, the header
// (fps,frametime,...,elapsed) and then the rows, one per frame (log_interval=0, its default) or
// one every log_interval ms. Each row is written out whole as it comes. With log_versioning there
// are a few more lines before the header. When logging stops, <same name>_summary.csv is written
// next to the log. The header is found by its names and the columns are taken by name, never by
// their place. Only the start of a log (for the header) and its last 64 KB are read: a log grows
// for as long as the game runs.
//
// The control socket is a Linux abstract socket named by MangoHud's control= setting:
// control=mangohud-%p makes mangohud-<the game's process id>. ":logging;" sent to it starts or stops
// the logging.

"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

/** The values the plugin shows, in the order turning goes through them. */
const VALUES = ["fps", "frametime", "cpu_power", "gpu_power"];
/** What each value is called, and its unit. */
const NAMES = { fps: "FPS", frametime: "Frame time", cpu_power: "CPU power", gpu_power: "GPU power" };
const UNITS = { fps: "FPS", frametime: "ms", cpu_power: "W", gpu_power: "W" };

/** How much of a log's start is read to find its header (it is near the top). */
const HEAD = 4096;
/** How much of a log's end is read for its newest rows. */
const TAIL = 65536;
/** How many of a folder's newest CSV files are looked into for a MangoHud log: a home folder can hold others. */
const CANDIDATES = 20;
/** FPS and frame time are taken over the rows of the newest second (elapsed is in nanoseconds), the newest row at least. */
const WINDOW = 1e9;
/** A log written to within this long (ms) is live, or within three times the gap between its last two rows if that is longer. */
const LIVE_FOR = 3000;
/** How long a control socket may take to take the message (ms). */
const SOCKET_WAIT = 500;
/** How long a connection to it is kept for MangoHud to read the message and close it (ms). */
const LINGER = 2000;
/** The end MangoHud gives a log's name: when logging started. */
const STAMP = /_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.csv$/;

// ---------- reading a log ----------

/** Reads `length` bytes of a file from `position`: as many as there are. */
function readAt(file, position, length) {
  const buffer = Buffer.alloc(Math.max(0, length));
  const fd = fs.openSync(file, "r");
  try {
    let got = 0;
    while (got < length) {
      const n = fs.readSync(fd, buffer, got, length - got, position + got);
      if (!n) break;
      got += n;
    }
    return buffer.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The header in the start of a log: { columns (name -> place), count, start (where the rows
 * begin) }, or null when it has none: the line whose cells include fps and frametime. Only whole
 * lines count.
 */
function parseHead(buffer) {
  for (let at = 0; ; ) {
    const nl = buffer.indexOf(10, at);
    if (nl < 0) return null;
    const cells = buffer.toString("latin1", at, nl).replace(/\r$/, "").split(",").map((c) => c.trim());
    if (cells.includes("fps") && cells.includes("frametime")) {
      const columns = new Map();
      cells.forEach((name, i) => columns.has(name) || columns.set(name, i));
      return { columns, count: cells.length, start: nl + 1 };
    }
    at = nl + 1;
  }
}

/**
 * file -> { dev, ino, size, mtimeMs, header }: the header of the files looked into. A log keeps
 * its header for good; a file that had none is looked into again once it changes (MangoHud may
 * have been writing its first lines).
 */
const heads = new Map();
const HEADS_KEPT = 200;

/** The header of a file, read again only for a new file (another inode) or one that changed and had none. */
function headOf(file, s) {
  const known = heads.get(file);
  if (known && known.dev === s.dev && known.ino === s.ino) {
    if (known.header && s.size >= known.header.start) return known.header;
    if (!known.header && known.size === s.size && known.mtimeMs === s.mtimeMs) return null;
  }
  let header = null;
  try {
    header = parseHead(readAt(file, 0, Math.min(HEAD, s.size)));
  } catch {
    header = null; // can't be read: not one to show
  }
  heads.delete(file);
  heads.set(file, { dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, header });
  if (heads.size > HEADS_KEPT) heads.delete(heads.keys().next().value);
  return header;
}

/**
 * The newest MangoHud log directly in `folder` (its full path), or null: of the CSV files there,
 * not a summary, newest first, the first whose start has MangoHud's header. Never throws.
 */
function newestLog(folder) {
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return null; // no such folder, or not one that can be read
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".csv") || entry.name.endsWith("_summary.csv")) continue;
    if (entry.isDirectory()) continue; // some file systems don't say what an entry is: stat() tells below
    const file = path.join(folder, entry.name);
    try {
      const s = fs.statSync(file);
      if (s.isFile()) found.push({ file, s });
    } catch {
      // gone meanwhile, or a link to nothing
    }
  }
  found.sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
  for (const { file, s } of found.slice(0, CANDIDATES)) if (headOf(file, s)) return file;
  return null;
}

/** A cell as a number; an empty one is none. */
const number = (cell) => (cell === undefined || cell.trim() === "" ? NaN : Number(cell));

/**
 * The whole rows at the end of a log, oldest first, each as its cells. A row counts when it has
 * as many cells as the header and its frametime and elapsed are numbers; the line the read
 * starts in the middle of, and one MangoHud is still writing, are left out.
 */
function tailRows(file, size, header) {
  const { columns, count, start } = header;
  const from = Math.max(start, size - TAIL);
  // a byte before where the rows are read tells whether the first line read is whole
  const at = from > start ? from - 1 : start;
  const lines = readAt(file, at, size - at).toString("latin1").split("\n");
  lines.pop(); // after the last newline: nothing, or a row still being written
  if (at < from) lines.shift(); // the end of a line that started before what was read
  const [frametime, elapsed] = [columns.get("frametime"), columns.get("elapsed")];
  if (elapsed === undefined) return [];
  const rows = [];
  for (const line of lines) {
    const cells = line.replace(/\r$/, "").split(",");
    if (cells.length !== count) continue;
    if (!Number.isFinite(number(cells[frametime])) || !Number.isFinite(number(cells[elapsed]))) continue;
    rows.push(cells);
  }
  return rows;
}

/** The game's name in a log's name: what comes before the time logging started. */
function programOf(file) {
  const name = path.basename(file);
  return STAMP.test(name) ? name.replace(STAMP, "") : name.replace(/\.csv$/, "");
}

/**
 * What a log says now: { file, program, live, values: { fps, frametime, cpu_power, gpu_power },
 * rows (how many FPS and frame time were taken over) }; null when it can't be read or is no log.
 * A value the log does not have is null.
 *
 * Frame time is the mean frametime of the rows of the newest second, and FPS 1000 / that: exact
 * for a log of every frame, a fair guess for one written every so often. (The fps column is each
 * frame's own, 1000 / its frametime: their mean would not be the frame rate.) CPU and GPU power
 * are the newest row's. The log is live when it was written to lately (LIVE_FOR).
 */
function readLog(file, now = Date.now()) {
  let s;
  try {
    s = fs.statSync(file);
  } catch {
    return null;
  }
  const header = headOf(file, s);
  if (!header) return null;
  let rows;
  try {
    rows = tailRows(file, s.size, header);
  } catch {
    return null;
  }
  const program = programOf(file);
  const values = { fps: null, frametime: null, cpu_power: null, gpu_power: null };
  if (!rows.length) return { file, program, live: false, values, rows: 0 };
  const { columns } = header;
  const cell = (row, name) => (columns.has(name) ? number(row[columns.get(name)]) : NaN);
  const newest = rows.at(-1);
  const last = cell(newest, "elapsed");
  let [sum, count] = [0, 0];
  // the frames that ended in the newest second: together they took that second
  for (let i = rows.length - 1; i >= 0; i--) {
    if (cell(rows[i], "elapsed") <= last - WINDOW) break;
    sum += cell(rows[i], "frametime");
    count++;
  }
  const mean = sum / count;
  if (Number.isFinite(mean) && mean > 0) [values.frametime, values.fps] = [mean, 1000 / mean];
  for (const name of ["cpu_power", "gpu_power"]) {
    const v = cell(newest, name);
    values[name] = Number.isFinite(v) ? v : null;
  }
  const gap = rows.length > 1 ? Math.max(0, (last - cell(rows.at(-2), "elapsed")) / 1e6) : 0;
  const live = now - s.mtimeMs <= Math.max(LIVE_FOR, 3 * gap);
  return { file, program, live, values, rows: count };
}

/** What the newest log in a folder says now (readLog), or { live: false } when there is none. */
function read(folder, now = Date.now()) {
  const file = newestLog(folder);
  return (file && readLog(file, now)) || { file, program: "", live: false, values: { fps: null, frametime: null, cpu_power: null, gpu_power: null }, rows: 0 };
}

// ---------- how values are shown ----------

/** A value as the deck shows it, without its unit: "144", "6.9", "45"; null when there is none. */
function shown(value, v) {
  if (!Number.isFinite(v) || v < 0) return null;
  if (value === "frametime") {
    const tenths = Math.round(v * 10) / 10;
    return tenths < 100 ? tenths.toFixed(1) : String(Math.round(v));
  }
  return String(Math.round(v));
}

/** A value with its unit, e.g. "144 FPS", "6.9 ms", "45 W"; "–" when there is none. */
function format(value, v) {
  const n = shown(value, v);
  return n === null ? "–" : `${n} ${UNITS[value] ?? ""}`.trim();
}

/** What a value is, as the dial says it under the number: "FPS", "ms · Frame time", "W · CPU power". */
function label(value) {
  return value === "fps" ? NAMES.fps : `${UNITS[value]} · ${NAMES[value]}`;
}

// ---------- the control socket ----------

/**
 * The abstract sockets listening now whose name is `name`, or `name` followed by "-" and a process
 * id (control=mangohud-%p). `table`: where the kernel lists them.
 */
function sockets(name, table = "/proc/net/unix") {
  const wanted = String(name ?? "");
  if (!wanted) return [];
  let text;
  try {
    text = fs.readFileSync(table, "latin1");
  } catch {
    return [];
  }
  const found = new Set();
  for (const row of text.split("\n")) {
    // Num RefCount Protocol Flags Type St Inode Path; an abstract socket's path starts with @
    const m = /^\s*[0-9a-f]+:\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)\s+[0-9a-f]+\s+[0-9a-f]+\s+\d+\s+@(.+)$/i.exec(row);
    if (!m || !(parseInt(m[1], 16) & 0x10000)) continue; // listening ones only, not the connections made to them
    const at = m[2];
    if (at === wanted || (at.startsWith(`${wanted}-`) && /^\d+$/.test(at.slice(wanted.length + 1)))) found.add(at);
  }
  return [...found];
}

/**
 * Sends `message` to one abstract socket and ends the connection; resolves true once the message
 * was handed over, false when it could not be within `wait` ms. The connection is then left to
 * MangoHud to close, which it does once it has read the message (at its next frame), for LINGER
 * at most: closed at once, before MangoHud's greeting was read, MangoHud would see it reset.
 */
function tell(name, message, wait = SOCKET_WAIT) {
  return new Promise((resolve) => {
    const socket = net.connect({ path: `\0${name}` });
    let answered = false;
    const answer = (ok) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      answer(false);
      socket.destroy();
    }, wait);
    const linger = setTimeout(() => socket.destroy(), LINGER);
    linger.unref();
    socket.on("error", () => {
      answer(false);
      socket.destroy();
    });
    socket.on("close", () => {
      clearTimeout(linger);
      answer(false);
    });
    socket.on("data", () => {}); // MangoHud says its version on connecting: read, not needed
    socket.on("connect", () => socket.end(message, () => answer(true)));
  });
}

/**
 * Starts or stops logging in every MangoHud whose control socket matches `name` (sockets()).
 * Never throws; resolves with how many took it (0: no MangoHud found).
 */
async function toggleLogging(name, { table, wait } = {}) {
  const found = sockets(name, table);
  const taken = await Promise.all(found.map((at) => tell(at, ":logging;", wait)));
  return taken.filter(Boolean).length;
}

module.exports = { VALUES, NAMES, UNITS, newestLog, readLog, read, parseHead, programOf, shown, format, label, sockets, toggleLogging, TAIL, HEAD };
