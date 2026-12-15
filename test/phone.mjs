// End-to-end test of the Game dial's phone notifications: the plugin against a fake HubDeck, a
// fake MangoHud (test/fake-mangohud.mjs) and the KDE Connect plugin's fake KDE Connect daemon
// (test/mock-kdeconnect.py), on a session bus of its own, which dbus-run-session starts for it.
// The plugin's busctl is the computer's own, each call recorded (test/phone-bin/busctl). Run with
// `npm test`; it needs dbus-run-session, busctl and Python 3 with dbus-next.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { Game } from "./fake-mangohud.mjs";
import { notWellFormed, overflowing, svgOf, texts } from "./svg.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// ---- a session bus of its own: the tests run again inside dbus-run-session ----
if (process.env.MANGOHUD_PHONE_BUS !== "private") {
  const missing = [];
  if (spawnSync("dbus-run-session", ["--version"]).error) missing.push("dbus-run-session (the dbus package: apt install dbus, dnf install dbus-daemon, pacman -S dbus)");
  if (spawnSync("sh", ["-c", "command -v busctl"]).status !== 0) missing.push("busctl (systemd)");
  if (spawnSync("python3", ["-I", "-c", "import dbus_next"]).status !== 0) missing.push("Python 3 with dbus-next (pip install dbus-next)");
  if (missing.length) {
    console.error(`not ok - the phone notification tests need ${missing.join("; and ")}`);
    process.exit(1);
  }
  const inside = spawn("dbus-run-session", ["--", process.execPath, fileURLToPath(import.meta.url)], { stdio: ["inherit", "inherit", "pipe"], env: { ...process.env, MANGOHUD_PHONE_BUS: "private" } });
  // the bus says on the same stderr when a watch on it starts or ends: that is left out
  let held = "";
  inside.stderr.on("data", (d) => {
    const lines = (held + d).split("\n");
    held = lines.pop();
    for (const line of lines) if (!/^dbus-daemon\[\d+\]: /.test(line)) process.stderr.write(line + "\n");
  });
  inside.on("close", (code, signal) => {
    if (held) process.stderr.write(held);
    process.exit(code ?? (signal ? 1 : 0));
  });
  await new Promise(() => {}); // the tests run in there; this ends with them
}

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "mangohud-phone-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REAL_BUSCTL = spawnSync("sh", ["-c", "command -v busctl"], { encoding: "utf8" }).stdout.trim();

/** `what`: a text, or a function that gives it once the wait is over, to say how things are by then. */
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

// ---- the fake MangoHud: a game logging, with a control socket no real MangoHud has ----
const SOCKET = `mangohud-phone-${process.pid}`;
const logs = join(scratch, "mangologs");
mkdirSync(logs);
const empty = join(scratch, "empty");
mkdirSync(empty);
const game = new Game(logs, "Cyberpunk2077");
await game.listen(SOCKET);
game.start();

// ---- the fake HubDeck ----
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await new Promise((r) => wss.once("listening", r));
const images = {};
/** context -> every picture sent to it, in order */
const sent = {};
/** context -> what is told each picture sent for it, while someone watches */
const watched = {};
/** Faults found in what was sent: not an SVG, not well-formed, words wider than the screen, the same picture twice in a row, a title on a dial. */
const faults = [];
const logs_ = [];
let socket;
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.event === "register") {
      socket = ws;
      assert.equal(m.token, "secret");
    }
    if (m.event === "setTitle") {
      if (m.title !== "") faults.push(`${m.context}: a title on the dial: ${JSON.stringify(m.title)}`);
      delete images[m.context]; // the plugin draws the dial afresh: the picture before may come again
    }
    if (m.event === "setImage") {
      if (!m.image.startsWith("data:image/svg+xml;base64,")) faults.push(`${m.context}: not an SVG data URI`);
      const svg = svgOf(m.image);
      const why = notWellFormed(svg);
      if (why) faults.push(`${m.context}: an SVG that is not well-formed: ${why}`);
      const wide = overflowing(svg);
      if (wide.length) faults.push(`${m.context}: text wider than the screen: ${wide.join("; ")}`);
      if (images[m.context] === svg) faults.push(`${m.context}: the same picture sent twice in a row: ${svg.slice(0, 80)}`);
      images[m.context] = svg;
      (sent[m.context] ??= []).push(svg);
      watched[m.context]?.(svg);
    }
    if (m.event === "log") {
      console.log("  plugin log:", m.message);
      logs_.push(m.message);
    }
  });
});

const busctlLog = join(scratch, "busctl.log");
const wpctl = join(scratch, "volume");
/** The environment a copy of the plugin runs in: its busctl recorded, the volume a file's. */
const benchEnv = (dir, more = {}) => ({ ...process.env, HOME: dir, PATH: `${join(here, "phone-bin")}:${join(here, "bin")}:${process.env.PATH}`, REAL_BUSCTL, MANGOHUD_STATE_DIR: dir, FAKE_WPCTL_STATE: join(dir, "volume"), FAKE_BUSCTL_LOG: join(dir, "busctl.log"), HUBDECK_PLUGIN: manifest.id, HUBDECK_TOKEN: "secret", ...more });
const plugin = spawn("node", [join(root, "plugin.js")], { cwd: root, stdio: ["ignore", "inherit", "inherit"], env: benchEnv(scratch, { HUBDECK_PORT: String(wss.address().port), MANGOHUD_DEBUG: "1" }) });
await until(() => socket, "the plugin to register");

/** context -> [action, settings] of what is on screen */
const controls = {};
const toHubDeck = (m) => socket.send(JSON.stringify(m));
/** A control appears, or its settings changed: HubDeck sends willAppear again. */
const appear = (context, settings, action = "dial") => {
  controls[context] = [action, settings];
  toHubDeck({ event: "willAppear", action, context, settings });
};
const settle = (context, settings) => appear(context, { ...controls[context][1], ...settings });
const gone = (context) => {
  toHubDeck({ event: "willDisappear", action: controls[context][0], context });
  delete controls[context];
};
const turn = (context, ticks) => toHubDeck({ event: "dialRotate", action: controls[context][0], context, settings: controls[context][1], ticks });
const press = (context) => {
  for (const event of ["keyDown", "keyUp"]) toHubDeck({ event, action: controls[context][0], context, settings: controls[context][1] });
};
/** What a picture says: its lines. */
const words = (context) => texts(images[context] ?? "").map((t) => t.text);
const shows = (context, what, ...wanted) => until(() => wanted.every((w) => images[context]?.includes(w)), () => `${context} to show ${wanted.join(", ")} (${what}); it shows ${JSON.stringify(words(context))}`, 7000);
/** The game face, with no messages waiting: no badge. */
const gameFace = (context, what, value = ">144<") => until(() => images[context]?.includes(value) && images[context].includes(">FPS<") && !/ new</.test(images[context]), () => `${context} to show the game at ${value} with no badge (${what}); it shows ${JSON.stringify(words(context))}`, 7000);
/** What a picture says, its lines joined: a note on the dial may take two lines. */
const sayingOf = (svg) => texts(svg ?? "").map((t) => t.text).join(" ");
const says = (context, what, wanted) => until(() => sayingOf(images[context]).includes(wanted), () => `${context} to say ${JSON.stringify(wanted)} (${what}); it shows ${JSON.stringify(words(context))}`, 7000);
/** How many times a picture saying `what` was sent to a dial. */
const timesSaid = (context, what) => (sent[context] ?? []).filter((svg) => sayingOf(svg).includes(what)).length;

// ---- the fake phone, started once the plugin found KDE Connect missing ----
let mock = null;
let mockOut = "";
const phone = (line) => mock.stdin.write(line + "\n");
const called = (what) => until(() => mockOut.includes(`CALL ${what}`), `the phone to be asked: ${what}`);

const busctlCalls = (file = busctlLog) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);
const debugLog = () => (existsSync(join(scratch, "debug.log")) ? readFileSync(join(scratch, "debug.log"), "utf8") : "");

/** The programs a program runs now: [pid, name]. */
function programsOf(pid) {
  const out = [];
  for (const t of readdirSync(`/proc/${pid}/task`)) {
    let started = [];
    try {
      started = readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim().split(" ").filter(Boolean);
    } catch {
      // the thread ended meanwhile
    }
    for (const child of started) {
      try {
        out.push([Number(child), readFileSync(`/proc/${child}/comm`, "utf8").trim()]);
      } catch {
        // it ended meanwhile
      }
    }
  }
  return out;
}
/** The busctl watching the bus for a plugin, or undefined. Through setpriv it is busctl all the same. */
const monitorOf = (pid) => programsOf(pid).find(([, name]) => name === "busctl")?.[0];
/** Has a program ended? One whose parent ended before it can stay a zombie until it is reaped: it runs no more. */
const ended = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] === "Z";
  } catch {
    return true;
  }
};

/**
 * Another copy of the plugin, with a HubDeck of its own that shows it one dial: { child, seen
 * (the dial's pictures), calls() (its busctl calls), close() }.
 */
async function bench(settings, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mangohud-phone-bench-"));
  const hub = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => hub.once("listening", r));
  const seen = [];
  hub.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.event === "register") ws.send(JSON.stringify({ event: "willAppear", action: "dial", context: "dial", settings }));
      if (m.event === "setImage") seen.push(svgOf(m.image));
    }),
  );
  const child = spawn("node", [join(root, "plugin.js")], { cwd: root, stdio: ["ignore", "inherit", "inherit"], env: benchEnv(dir, { HUBDECK_PORT: String(hub.address().port), ...env }) });
  return {
    child,
    seen,
    calls: () => busctlCalls(join(dir, "busctl.log")),
    close() {
      child.kill("SIGKILL");
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A real GIF, w x h, of `n` pictures that each show for `delay` hundredths of a second, as the
 * tests of the dial's background picture make them (test/e2e.mjs): each picture's palette has a
 * blue of its own, so no two look alike.
 */
function gif(w, h, n, delay) {
  const le16 = (v) => Buffer.from([v & 255, v >> 8]);
  const parts = [Buffer.from("GIF89a"), le16(w), le16(h), Buffer.from([0, 0, 0]), Buffer.from([0x21, 0xff, 11]), Buffer.from("NETSCAPE2.0"), Buffer.from([3, 1, 0, 0, 0])];
  for (let i = 0; i < n; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 4, 0x04]), le16(delay), Buffer.from([0, 0, 0x2c]), le16(0), le16(0), le16(w), le16(h), Buffer.from([0x87]));
    parts.push(Buffer.from([...Array(256)].flatMap((_, c) => [Math.round((255 * ((c >> 4) + 0.5)) / 16), Math.round((255 * ((c & 15) + 0.5)) / 16), 20 + 20 * i])));
    // codes of nine bits: "forget all" (256) often enough that they never grow, and "the end" (257)
    const bytes = [];
    let [held, count, since] = [0, 0, 254];
    const put = (code) => {
      held |= code << count;
      for (count += 9; count >= 8; count -= 8, held >>= 8) bytes.push(held & 255);
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (since === 254) {
          put(256);
          since = 0;
        }
        put((Math.floor((x * 16) / w) << 4) | Math.floor((y * 16) / h));
        since++;
      }
    }
    put(257);
    if (count) bytes.push(held & 255);
    parts.push(Buffer.from([8]));
    for (let at = 0; at < bytes.length; at += 255) parts.push(Buffer.from([Math.min(255, bytes.length - at), ...bytes.slice(at, at + 255)]));
    parts.push(Buffer.from([0]));
  }
  return Buffer.concat([...parts, Buffer.from([0x3b])]);
}
const file = (name, bytes) => {
  writeFileSync(join(scratch, name), bytes);
  return join(scratch, name);
};
/** The background picture a dial shows now (its data), or undefined. */
const pictureIn = (svg) => svg?.match(/<image href="([^"]+)"/)?.[1];
/** How many different pictures of its GIF a dial shows in `ms`. */
async function playing(context, ms) {
  const seen = new Set();
  watched[context] = (svg) => seen.add(pictureIn(svg));
  await sleep(ms);
  delete watched[context];
  seen.delete(undefined);
  return seen.size;
}

/** The settings every dial here has: the game's folder, its control socket, and no motion. */
const base = { folder: logs, socket: SOCKET, motion: "no" };

let passed = 0;
async function step(name, body) {
  await body();
  passed++;
  console.log(`ok - ${name}`);
}

try {
  await step("the settings: phone notifications are off unless turned on", () => {
    const params = manifest.actions.find((a) => a.id === "dial").params;
    const param = (key) => params.find((p) => p.key === key);
    const messages = param("messages");
    assert.equal(messages.label, "Phone notifications (optional: needs KDE Connect installed and paired)");
    assert.equal(messages.default, "off");
    assert.deepEqual(messages.options, [["off", "Off"], ["on", "A new message takes the dial"]]);
    assert.deepEqual([param("phone").type, param("apps").type, param("popup").type, param("popup").default, param("popup").min, param("popup").max], ["text", "text", "number", 10, 3, 120]);
    assert.ok(param("turn").options.some(([v, label]) => v === "messages" && label === "Go through messages"));
  });
  await step("off (the default): the dial shows the game, and nothing is asked of KDE Connect: no busctl, no watch on the bus", async () => {
    appear("off/dial", { ...base });
    await gameFace("off/dial", "the game");
    await sleep(1500); // the plugin looks at the game once a second
    assert.deepEqual(busctlCalls(), [], "busctl never ran");
    assert.deepEqual(programsOf(plugin.pid), [], "no program runs");
    assert.ok(!/phone notifications|KDE Connect/.test(debugLog()), "nothing in the debug log about KDE Connect");
    assert.ok(!logs_.some((l) => /KDE Connect/.test(l)), "nothing said about KDE Connect");
  });
  await step("on, with KDE Connect not running: the dial shows the game, and says once that KDE Connect is not found", async () => {
    appear("on/dial", { ...base, messages: "on" });
    await says("on/dial", "the note", "KDE Connect not found");
    assert.ok(sent["on/dial"][0].includes(">FPS<"), "the game first, as with notifications off");
    await gameFace("on/dial", "the game again, after the note");
    assert.equal(logs_.filter((l) => l.endsWith("phone notifications: KDE Connect not found")).length, 1, "said once in HubDeck's log");
    // the watch on the bus runs, for KDE Connect to start; nothing else is tried meanwhile
    await until(() => monitorOf(plugin.pid), "a busctl watching the bus");
    settle("on/dial", {});
    await sleep(1200);
    assert.equal(timesSaid("on/dial", "KDE Connect not found"), 1, "said once on the dial");
    const calls = busctlCalls();
    assert.equal(calls.filter((c) => c.includes(" monitor ")).length, 1, `one watch on the bus: ${calls.join("; ")}`);
    assert.ok(calls.length <= 3, `busctl ran ${calls.length} times`);
  });
  await step("KDE Connect starting is noticed at once; with the phone connected and nothing waiting, the dial is the dial with notifications off", async () => {
    mock = spawn("python3", ["-I", join(here, "mock-kdeconnect.py")], { stdio: ["pipe", "pipe", "inherit"] });
    mock.stdout.on("data", (d) => (mockOut += d));
    await until(() => mockOut.includes("READY"), "the fake KDE Connect");
    await until(() => debugLog().includes("KDE Connect answers; 1 phone(s) connected, 0 notification(s)"), "the plugin to find the phone");
    await until(() => images["on/dial"] === images["off/dial"], () => `the same picture on both dials; on/dial shows ${JSON.stringify(words("on/dial"))}, off/dial ${JSON.stringify(words("off/dial"))}`);
    assert.equal(timesSaid("on/dial", "No phone connected"), 0);
  });
  await step("a new message takes the dial: its app, its title and its text", async () => {
    phone("notify m1 Messages Mum|Dinner on Sunday?");
    await shows("on/dial", "the message", "Messages", ">Mum<", "Dinner on Sunday?");
    assert.ok(!images["on/dial"].includes("data-at"), "one message: no dots");
    await sleep(300);
    assert.ok(!images["off/dial"].includes("Mum") && !/ new</.test(images["off/dial"]), "the dial with notifications off shows no message, no badge");
  });
  await step("a dial that shows only some apps is not taken by the others' messages", async () => {
    appear("apps/dial", { ...base, messages: "on", apps: " whatsapp , Signal" });
    await gameFace("apps/dial", "the game: a message from Messages isn't for it");
    phone("notify m2 WhatsApp Ola|See you at 8");
    await shows("on/dial", "the second message", ">Ola<", 'data-at="2/2"');
    await shows("apps/dial", "the message from an app it shows", ">Ola<", "See you at 8");
    assert.ok(!images["apps/dial"].includes("data-at"), "the one message it shows");
  });
  await step("turning goes through the messages, round, one a turn", async () => {
    turn("on/dial", -1);
    await shows("on/dial", "back to the first", ">Mum<", 'data-at="1/2"');
    turn("on/dial", -1);
    await shows("on/dial", "round to the last", ">Ola<", 'data-at="2/2"');
    turn("on/dial", 3);
    await shows("on/dial", "round to the first", ">Mum<", 'data-at="1/2"');
  });
  await step("many messages: the dots become “8 of 23”", async () => {
    for (let i = 3; i <= 23; i++) phone(`notify b${i} Batch Item ${i}|number ${i}`);
    await shows("on/dial", "the newest of 23", ">23 of 23<", 'data-at="23/23"', ">Item 23<");
    for (let i = 0; i < 15; i++) turn("on/dial", -1);
    await shows("on/dial", "the eighth", ">8 of 23<", 'data-at="8/23"', ">Item 8<");
    for (let i = 3; i <= 23; i++) phone(`unnotify b${i}`);
    await shows("on/dial", "the two left", ">Ola<", 'data-at="2/2"');
    assert.ok(!(sent["apps/dial"] ?? []).some((svg) => svg.includes("Item ")), "not on the dial that doesn't show them");
  });
  await step("a press dismisses the message shown, on the phone too, and does nothing else", async () => {
    const heard = game.heard.length;
    press("on/dial");
    await called("dismiss m2");
    await shows("on/dial", "the one left", ">Mum<");
    assert.ok(!images["on/dial"].includes("data-at"));
    await gameFace("apps/dial", "its one message gone");
    assert.equal(game.heard.length, heard, "the game's logging was not started or stopped");
  });
  await step("a message the phone keeps: a press says so, and the message stays", async () => {
    phone("sticky s1 Messages Alarm|Wake up");
    await shows("on/dial", "the message", ">Alarm<", 'data-at="2/2"');
    press("on/dial");
    await says("on/dial", "the note", "The phone keeps this one");
    await shows("on/dial", "the message again", ">Alarm<", 'data-at="2/2"');
    assert.ok(!mockOut.includes("CALL dismiss s1"), "not dismissed");
    phone("unnotify s1");
    await shows("on/dial", "the one left", ">Mum<");
  });
  await step("the phone clearing a message clears it from the dial", async () => {
    phone("unnotify m1");
    await gameFace("on/dial", "nothing left");
    await until(() => images["on/dial"] === images["off/dial"], "the same picture as the dial with notifications off");
  });
  await step("a notification updated many times at once is read once or twice, not every time", async () => {
    phone("notify f1 Files Downloading|1%");
    await shows("on/dial", "the download", "Downloading");
    const reads = () => mockOut.split("CALL read f1").length - 1;
    const before = reads();
    phone("flood f1 40");
    await sleep(800);
    assert.ok(reads() - before >= 1 && reads() - before <= 3, `read ${reads() - before} times`);
    phone("unnotify f1");
    await gameFace("on/dial", "nothing left");
  });
  await step("characters a picture can't carry are left out of a message", async () => {
    phone("notify c1 Messages Evelyn|ding\u0007dong\u001b[31m");
    await shows("on/dial", "the message", ">Evelyn<", "dingdong[31m");
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(images["on/dial"]), "no control characters in the picture");
    phone("unnotify c1");
    await gameFace("on/dial", "nothing left");
  });
  await step("after the pop-up time the face comes back, with the game's value as it is now and a badge", async () => {
    settle("on/dial", { popup: 3 });
    await gameFace("on/dial", "the game");
    phone("notify m3 Messages Bob|Hi there");
    await shows("on/dial", "the message", ">Bob<", "Hi there");
    const shown = Date.now();
    game.frametime = 5; // 200 FPS
    await until(() => images["on/dial"].includes(">200<") && images["on/dial"].includes(">1 new<"), () => `the game at 200 FPS, with a badge; it shows ${JSON.stringify(words("on/dial"))}`, 7000);
    const after = Date.now() - shown;
    assert.ok(after >= 2700 && after <= 5000, `back after ${after} ms`);
    assert.ok(images["off/dial"].includes(">200<") && !/ new</.test(images["off/dial"]), "the dial with notifications off: the game, no badge");
  });
  await step("the clock face and a dial with no game logging show the badge too; a dial for another phone says, once, that it isn't connected", async () => {
    appear("clock/dial", { ...base, face: "clock", clock: "24", messages: "on" });
    appear("idle/dial", { ...base, folder: empty, messages: "on" });
    appear("named/dial", { ...base, messages: "on", phone: "pixel" });
    appear("byid/dial", { ...base, messages: "on", phone: "phone1" });
    appear("nokia/dial", { ...base, messages: "on", phone: "Nokia" });
    await until(() => /<text[^>]*>\d\d:\d\d<\/text>/.test(images["clock/dial"] ?? "") && images["clock/dial"].includes(">1 new<"), () => `the clock with a badge; it shows ${JSON.stringify(words("clock/dial"))}`);
    await shows("idle/dial", "no game, and a badge", ">1 new<");
    await says("idle/dial", "no game", "No game logging");
    await shows("named/dial", "the phone by its name, any case", ">200<", ">1 new<");
    await shows("byid/dial", "the phone by its id", ">200<", ">1 new<");
    await says("nokia/dial", "no such phone", "No phone connected");
    for (const d of ["clock/dial", "idle/dial", "named/dial", "byid/dial"]) gone(d);
  });
  await step("with messages waiting, a press shows them first, not the dial's own job", async () => {
    const heard = game.heard.length;
    press("on/dial");
    await shows("on/dial", "the waiting message", ">Bob<", "Hi there");
    await sleep(300);
    assert.equal(game.heard.length, heard, "the game's logging was not started or stopped");
    assert.ok(game.logging);
  });
  await step("turning set to go through messages: “No messages” with none, the newest with some", async () => {
    appear("turn/dial", { ...base, messages: "on", turn: "messages", apps: "no-such-app" });
    await gameFace("turn/dial", "the game", ">200<");
    turn("turn/dial", 1);
    await says("turn/dial", "none", "No messages");
    settle("turn/dial", { apps: "" });
    await shows("turn/dial", "the game with a badge", ">200<", ">1 new<");
    turn("turn/dial", 1);
    await shows("turn/dial", "the message", ">Bob<");
    gone("turn/dial");
  });
  await step("while a message shows, turning and pressing do nothing else: not the volume, not the logging, not the picture's zoom", async () => {
    const still = file("still.gif", gif(160, 120, 1, 10));
    appear("jobs/dial", { ...base, messages: "on", turn: "volume", press: "logging", adjust: "zoom", picture: still });
    await until(() => pictureIn(images["jobs/dial"]) && images["jobs/dial"].includes(">1 new<"), () => `the game over the picture, with a badge; it shows ${JSON.stringify(words("jobs/dial"))}`);
    const heard = game.heard.length;
    phone("notify m5 Messages Dan|Hello there");
    await shows("jobs/dial", "the new message", ">Dan<", 'data-at="2/2"');
    assert.equal(pictureIn(images["jobs/dial"]), undefined, "the message is not drawn over the picture");
    turn("jobs/dial", 1);
    await shows("jobs/dial", "round to the first", ">Bob<", 'data-at="1/2"');
    turn("jobs/dial", -1);
    await shows("jobs/dial", "the new one again", ">Dan<", 'data-at="2/2"');
    press("jobs/dial");
    await called("dismiss m5");
    await shows("jobs/dial", "the one left", ">Bob<");
    await sleep(300);
    assert.ok(!existsSync(wpctl), "the volume was not changed");
    assert.equal(game.heard.length, heard, "the game's logging was not started or stopped");
    assert.ok(!(sent["jobs/dial"] ?? []).some((svg) => />Zoom \d+%</.test(svg)), "the picture was not zoomed");
    assert.ok(!existsSync(join(scratch, "pictures.json")) || !JSON.parse(readFileSync(join(scratch, "pictures.json"), "utf8"))[still], "no zoom saved");
    gone("jobs/dial");
  });
  await step("a GIF behind the game sends no pictures while a message shows in its place, and plays on after", async () => {
    appear("gif/dial", { ...base, messages: "on", apps: "gifs", motion: "yes", popup: 3, picture: file("moves.gif", gif(160, 120, 6, 10)) });
    await until(() => pictureIn(images["gif/dial"]), "the GIF");
    assert.ok((await playing("gif/dial", 700)) >= 3, "the GIF plays");
    const during = [];
    phone("notify g1 Gifs Frank|Look at this");
    await shows("gif/dial", "the message", ">Frank<", "Look at this");
    watched["gif/dial"] = (svg) => during.push(svg);
    await until(() => pictureIn(images["gif/dial"]), "the face again, over the GIF", 6000);
    delete watched["gif/dial"];
    // up to the face's first picture over the GIF: the next of the GIF may have come right after it
    const message = during.slice(0, during.findIndex((svg) => pictureIn(svg)));
    assert.ok(message.every((svg) => !pictureIn(svg) && svg.includes(">Frank<")), `only the message, with no picture, while it shows: ${JSON.stringify(during.map(sayingOf))}`);
    assert.ok(message.length <= 10, `${message.length} pictures in the message's 3 s`);
    assert.ok((await playing("gif/dial", 700)) >= 3, "the GIF plays again");
    phone("unnotify g1");
    gone("gif/dial");
  });
  await step("the dial for another phone said so once, and shows the game, with no badge", async () => {
    await gameFace("nokia/dial", "the game", ">200<");
    assert.equal(timesSaid("nokia/dial", "No phone connected"), 1);
    gone("nokia/dial");
  });
  await step("the phone going away: the dial says so once, and its messages go; back, they are back", async () => {
    await shows("on/dial", "the game, with a message waiting", ">200<", ">1 new<", ">FPS<");
    phone("reachable 0");
    await says("on/dial", "the note", "No phone connected");
    await gameFace("on/dial", "no messages, no badge", ">200<");
    phone("reachable 1");
    await shows("on/dial", "the message waiting again", ">200<", ">1 new<");
    phone("reachable 0");
    await gameFace("on/dial", "no badge", ">200<");
    await sleep(500);
    phone("reachable 1");
    await shows("on/dial", "the badge", ">1 new<");
    assert.equal(timesSaid("on/dial", "No phone connected"), 1, "said once on the dial");
    assert.equal(logs_.filter((l) => l.endsWith("phone notifications: No phone connected")).length, 1, "said once in HubDeck's log");
  });
  await step("when the last dial with notifications on leaves, the watch on KDE Connect stops: no busctl runs, nothing is asked", async () => {
    const watching = monitorOf(plugin.pid);
    assert.ok(watching, "a busctl watches the bus");
    gone("on/dial");
    gone("apps/dial");
    await until(() => !monitorOf(plugin.pid) && ended(watching), "the busctl watching the bus to stop", 3000);
    const count = busctlCalls().length;
    phone("notify z1 Messages Zed|Late one");
    await sleep(1500);
    assert.equal(busctlCalls().length, count, "busctl did not run again");
    assert.deepEqual(programsOf(plugin.pid), [], "no program runs");
    assert.ok(!images["off/dial"].includes("Zed"), "the dial with notifications off shows nothing of it");
    assert.match(debugLog(), /phone notifications: no dial shows them; KDE Connect is not watched/);
  });
  await step("a dial with notifications on again watches again, with the messages the phone has now", async () => {
    appear("on/dial", { ...base, messages: "on" });
    await shows("on/dial", "the game, with the two messages waiting", ">200<", ">2 new<");
    await until(() => monitorOf(plugin.pid), "a busctl watching the bus");
    phone("unnotify z1");
    await shows("on/dial", "one waiting", ">1 new<");
  });
  await step("the debug log says what the messages did, without their words, apps, senders or the phone's name", () => {
    const log = debugLog();
    for (const line of ["a new message takes it (1 of 1)", "press dismisses message 2 of 2 (dismissable: true)", "press dismisses message 2 of 2 (dismissable: false)", "press shows the messages (1)", "mode message -> idle (no messages left)", "says no phone is connected", "says KDE Connect is not found", "messages=2 phone=found"]) {
      assert.ok(log.includes(line), `the debug log says: ${line}`);
    }
    assert.match(log, /mode message -> idle \(shown \d+ s of 3\)/);
    for (const said of ["Mum", "Dinner", "Ola", "See you", "WhatsApp", "whatsapp", "Signal", "Pixel", "pixel", "Nokia", "Alarm", "Wake up", "Downloading", "Files", "Evelyn", "dingdong", "Batch", "Item ", "Bob", "Hi there", "Dan", "Hello there", "Frank", "Look at this", "Gifs", "gifs", "Zed", "Late one", "Messages", "no-such-app"]) {
      assert.ok(!new RegExp(`\\b${said}\\b`).test(log), `the debug log does not say ${JSON.stringify(said)}`);
    }
  });
  await step("nothing was sent twice in a row, and every picture is well-formed, its words on the screen", () => {
    assert.deepEqual(faults, []);
    const pictures = Object.values(sent).flat().length;
    assert.ok(pictures > 50, `${pictures} pictures`);
  });
  await step("a plugin killed outright, as HubDeck ends one, takes its watch on KDE Connect with it", async () => {
    const other = await bench({ ...base, messages: "on" });
    try {
      await until(() => other.seen.some((svg) => svg.includes(">1 new<")), "the other plugin's dial, with the message waiting");
      await until(() => monitorOf(other.child.pid), "its busctl watching the bus");
      const watching = monitorOf(other.child.pid);
      other.child.kill("SIGKILL");
      await until(() => ended(watching), "its busctl to stop", 3000);
    } finally {
      other.close();
    }
  });
  await step("with no session bus to reach, the dial shows the game and says KDE Connect is not found, without trying over and over", async () => {
    const other = await bench({ ...base, messages: "on" }, { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/bus" });
    try {
      await until(() => other.seen.some((svg) => sayingOf(svg).includes("KDE Connect not found")), () => `the note; it showed ${other.seen.length} pictures`);
      assert.ok(other.seen[0].includes(">200<"), "the game first");
      await sleep(2500);
      assert.ok(other.calls().length <= 3, `busctl ran ${other.calls().length} times: ${other.calls().join("; ")}`);
      assert.equal(monitorOf(other.child.pid), undefined, "no busctl left waiting");
    } finally {
      other.close();
    }
  });
  await step("when HubDeck closes, the plugin ends, and its watch on KDE Connect with it", async () => {
    const watching = monitorOf(plugin.pid);
    assert.ok(watching, "a busctl watches the bus");
    socket.close();
    await until(() => plugin.exitCode !== null, "the plugin to end", 3000);
    assert.equal(plugin.exitCode, 0);
    await until(() => ended(watching), "its busctl to stop", 2000);
  });
  console.log(`\nall ${passed} passed`);
} catch (e) {
  console.error(`\nnot ok - after ${passed} passed: ${e.message}`);
  if (faults.length) console.error(`also: ${faults.join("; ")}`);
  process.exitCode = 1;
} finally {
  plugin.kill();
  mock?.kill();
  await game.quit();
  wss.close();
  rmSync(scratch, { recursive: true, force: true });
  setTimeout(() => process.exit(), 200);
}
