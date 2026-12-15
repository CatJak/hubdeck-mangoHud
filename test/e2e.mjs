// End-to-end test: the plugin against a fake HubDeck (a WebSocket server), a fake Open-Meteo and a
// fake MangoHud (test/fake-mangohud.mjs): logs written into a folder as MangoHud writes them, and a
// real abstract control socket. Run with `npm test`.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { WebSocketServer } from "ws";
import { Game } from "./fake-mangohud.mjs";
import { notWellFormed, overflowing, svgOf } from "./svg.mjs";

const require = createRequire(import.meta.url);
const mangohud = require("../mangohud.js");

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "mangohud-e2e-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `what`: a text, or a function that gives it once the wait is over, to say how things are by then. */
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

// The tests press "mangohud" sockets: a MangoHud running on this computer would be pressed too.
const SOCKET = `mangohud-${process.pid}`;
const others = mangohud.sockets("mangohud");
if (others.length) {
  console.error(`not ok - a MangoHud is running here (${others.join(", ")}): the tests would start or stop its logging. Close the game and run them again.`);
  process.exit(1);
}

// ---- the fake MangoHud: a game logging into ~/mangologs ----
const logs = join(scratch, "mangologs");
mkdirSync(logs);
const empty = join(scratch, "empty");
mkdirSync(empty);
const game = new Game(logs, "Cyberpunk2077");
await game.listen(SOCKET);

// ---- a fake Open-Meteo, as in the KDE Connect plugin's tests ----
// It is 14:15 there; the temperature of each hour is its number (16:00 is 16°).
const weatherAsked = { search: 0, lastForecast: "" };
const day = (d) => `2026-12-${13 + d}`;
const hourly = [...Array(72)].map((_, i) => `${day(Math.floor(i / 24))}T${String(i % 24).padStart(2, "0")}:00`);
const forecast = {
  current: { time: "2026-12-13T14:15", temperature_2m: 21.4, weather_code: 2, is_day: 1 },
  hourly: { time: hourly, temperature_2m: hourly.map((_, i) => i), weather_code: hourly.map((_, i) => (i === 16 ? 61 : 3)) },
  daily: { time: [day(0), day(1), day(2)], temperature_2m_min: [12.1, 2.2, -3.6], temperature_2m_max: [24.2, 9.8, 1.4], weather_code: [2, 61, 71] },
};
const weatherServer = createServer((req, res) => {
  if (req.url.startsWith("/search")) weatherAsked.search++;
  else weatherAsked.lastForecast = req.url;
  const name = new URL(req.url, "http://x").searchParams.get("name");
  const places = { Warsaw: [{ name: "Warsaw", admin1: "Masovia", country: "Poland", country_code: "PL", latitude: 52.23, longitude: 21.01 }] };
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url.startsWith("/search") ? { results: places[name] ?? [] } : forecast));
});
await new Promise((r) => weatherServer.listen(0, "127.0.0.1", r));
const weatherBase = `http://127.0.0.1:${weatherServer.address().port}`;

// ---- the fake HubDeck ----
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await new Promise((r) => wss.once("listening", r));
const port = wss.address().port;
const titles = {};
const images = {};
/**
 * context -> what was sent to it, in order: ["title", t] or ["image", svg], and ["appear"] where
 * HubDeck told the plugin it appeared (after which it sends its title and picture again).
 */
const sentTo = {};
/** What was sent to a control since it last appeared. */
const sinceAppeared = (context) => {
  const list = sentTo[context] ?? [];
  return list.slice(list.findLastIndex(([kind]) => kind === "appear") + 1);
};
/**
 * Faults found in what was sent: a picture that isn't an SVG or isn't well-formed, the same title
 * or picture twice in a row, a dial given a title other than one empty one before its first picture.
 */
const faults = [];
const logs_ = [];
let socket;
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.event === "register") {
      socket = ws;
      assert.equal(m.token, "secret");
      assert.equal(m.plugin, manifest.id);
    }
    if (m.event === "setTitle" || m.event === "setImage") {
      const what = m.event === "setTitle" ? ["title", m.title] : ["image", svgOf(m.image)];
      const before = sinceAppeared(m.context);
      if (m.event === "setImage") {
        if (!m.image.startsWith("data:image/svg+xml;base64,")) faults.push(`${m.context}: not an SVG data URI`);
        const why = notWellFormed(what[1]);
        if (why) faults.push(`${m.context}: an SVG that is not well-formed: ${why}`);
        images[m.context] = what[1];
      } else {
        titles[m.context] = m.title;
        if (m.context.endsWith("dial") && (m.title !== "" || before.length)) faults.push(`${m.context}: a title on the dial: ${JSON.stringify(m.title)} after ${before.length} other messages`);
      }
      const last = before.findLast(([kind]) => kind === what[0]);
      if (last && last[1] === what[1]) faults.push(`${m.context}: the same ${what[0]} sent twice in a row: ${what[0] === "title" ? JSON.stringify(what[1]) : what[1].slice(0, 80)}`);
      (sentTo[m.context] ??= []).push(what);
    }
    if (m.event === "log") {
      console.log("  plugin log:", m.message);
      logs_.push(m.message);
    }
  });
});

const wpctl = join(scratch, "volume");
const busctlLog = join(scratch, "busctl.log");
const plugin = spawn("node", [join(root, "plugin.js")], {
  cwd: root,
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, HOME: scratch, PATH: `${join(here, "bin")}:${process.env.PATH}`, MANGOHUD_STATE_DIR: scratch, FAKE_WPCTL_STATE: wpctl, FAKE_BUSCTL_LOG: busctlLog, MANGOHUD_GEOCODING_URL: `${weatherBase}/search`, MANGOHUD_FORECAST_URL: `${weatherBase}/forecast`, MANGOHUD_MEMORY_EVERY: "2000", MANGOHUD_SCROLL_DEVICE: join(scratch, "scroll.bin"), HUBDECK_PORT: String(port), HUBDECK_PLUGIN: manifest.id, HUBDECK_TOKEN: "secret" },
});
await until(() => socket, "the plugin to register");

const controls = {
  "keys.0": ["stat", { value: "fps", folder: logs }],
  "keys.1": ["stat", { value: "frametime", folder: "~/mangologs" }],
  "keys.2": ["stat", { value: "cpu_power", folder: `"${logs}"` }],
  "keys.3": ["stat", { value: "gpu_power", folder: `  '~/mangologs/'  ` }],
  "keys.4": ["stat", { value: "fps", folder: logs, press: "nothing" }],
  "keys.5": ["stat", { value: "fps", folder: empty }],
  dial: ["dial", { folder: "~/mangologs", place: "Warsaw" }],
  "p2/dial": ["dial", { folder: logs, value: "gpu_power", cycle_frametime: "no", cycle_cpu_power: "no" }],
  "p3/dial": ["dial", { folder: empty }],
};
const toHubDeck = (m) => socket.send(JSON.stringify(m));
/** A control appears, or its settings changed: HubDeck sends willAppear again. */
const appear = (context, action, settings) => {
  controls[context] = [action, settings];
  (sentTo[context] ??= []).push(["appear"]);
  toHubDeck({ event: "willAppear", action, context, settings });
};
const gone = (context) => {
  toHubDeck({ event: "willDisappear", action: controls[context][0], context });
  delete controls[context];
};
for (const [context, [action, settings]] of Object.entries(controls)) appear(context, action, settings);
const turn = (context, ticks) => toHubDeck({ event: "dialRotate", action: controls[context][0], context, settings: controls[context][1], ticks });
const key = (event, context) => toHubDeck({ event, action: controls[context][0], context, settings: controls[context][1] });
const press = (context) => {
  key("keyDown", context);
  key("keyUp", context);
};
/** What a picture says: its words. */
const words = (context) => (images[context] ?? "").match(/>[^<]+</g)?.map((s) => s.slice(1, -1)) ?? [];
const shows = (context, what, ...wanted) => until(() => wanted.every((w) => images[context]?.includes(w)), () => `${context} to show ${wanted.join(", ")} (${what}); it shows ${JSON.stringify(words(context))}`);
const title = (context, want, what) => until(() => titles[context] === want, () => `${context} to read ${JSON.stringify(want)} (${what}); it reads ${JSON.stringify(titles[context])}`);
const weekday = () => new Date().toLocaleDateString([], { weekday: "long" });

let passed = 0;
async function step(name, body) {
  await body();
  passed++;
  console.log(`ok - ${name}`);
}

try {
  await step("the manifest's settings are well formed", () => {
    for (const action of manifest.actions) {
      for (const p of action.params) {
        assert.ok(p.key && p.label && p.type, `${action.id}: ${JSON.stringify(p)}`);
        if (p.type === "select") {
          assert.ok(p.options.every((o) => Array.isArray(o) && o.length === 2 && o.every((s) => typeof s === "string")), `${action.id}.${p.key}: [value, label] pairs`);
          assert.ok(p.options.some(([v]) => v === p.default), `${action.id}.${p.key}: its default is one of its options`);
        }
      }
      const keys = action.params.map((p) => p.key);
      assert.equal(new Set(keys).size, keys.length, `${action.id}: no setting twice`);
    }
    const values = (id) => manifest.actions.find((a) => a.id === id).params.find((p) => p.key === "value").options.map(([v]) => v);
    assert.deepEqual(values("stat"), mangohud.VALUES);
    assert.deepEqual(values("dial"), mangohud.VALUES);
  });
  await step("with no game logging, keys show a dash and the dial says so", async () => {
    for (const k of ["keys.0", "keys.1", "keys.2", "keys.3", "keys.5"]) await title(k, "–", "no game yet");
    await shows("dial", "no game", "No game logging");
    await shows("p3/dial", "no game", "No game logging");
  });
  await step("the dial is sent an empty title once, before its first picture", () => {
    for (const d of ["dial", "p2/dial", "p3/dial"]) {
      const sent = sinceAppeared(d);
      assert.deepEqual(sent[0], ["title", ""], `${d} first gets no label`);
      assert.equal(sent.filter(([kind]) => kind === "title").length, 1, `${d}: one title`);
      assert.equal(sent[1][0], "image");
    }
  });
  await step("a game logging: each key shows its value, from a folder named with ~, quotes or a full path", async () => {
    game.start();
    await title("keys.0", "144 FPS", "the game started");
    await title("keys.1", "6.9 ms", "frame time");
    await title("keys.2", "CPU 45 W", "CPU power");
    await title("keys.3", "GPU 251 W", "GPU power");
    await title("keys.4", "144 FPS", "a key whose press does nothing");
    await sleep(1200);
    assert.equal(titles["keys.5"], "–", "a key on a folder with no logs");
  });
  await step("the values change as rows are written", async () => {
    game.frametime = 10;
    game.cpu_power = 61.6;
    await title("keys.0", "100 FPS", "100 frames a second");
    await title("keys.1", "10.0 ms", "10 ms frames");
    await title("keys.2", "CPU 62 W", "more CPU power");
  });
  await step("the dial shows the game's FPS with a ring, the game's name and the values' dots", async () => {
    await shows("dial", "FPS", ">100<", ">FPS<", ">Cyberpunk2077<", 'data-at="1/4"');
    assert.match(images["dial"], /<path d="M120 16 A104 104/, "a ring");
    assert.deepEqual(overflowing(images["dial"], { inside: 99 }), []);
  });
  await step("turning goes through the values, round and round, both ways", async () => {
    turn("dial", 1);
    await shows("dial", "frame time", ">10.0<", ">ms · Frame time<", 'data-at="2/4"');
    turn("dial", 1);
    await shows("dial", "CPU power", ">62<", ">W · CPU power<", 'data-at="3/4"');
    turn("dial", 3); // one step for each turn, however many detents
    await shows("dial", "GPU power", ">251<", ">W · GPU power<", 'data-at="4/4"');
    turn("dial", 1);
    await shows("dial", "back to FPS", ">100<", ">FPS<", 'data-at="1/4"');
    turn("dial", -1);
    await shows("dial", "back to GPU power", ">W · GPU power<", 'data-at="4/4"');
    turn("dial", -1);
    await shows("dial", "back to CPU power", ">W · CPU power<", 'data-at="3/4"');
  });
  await step("turning goes only through the values picked", async () => {
    await shows("p2/dial", "it starts on GPU power", ">251<", ">W · GPU power<", 'data-at="2/2"');
    const seen = new Set();
    for (const ticks of [1, 1, 1, -1, -1, -1, 1]) {
      turn("p2/dial", ticks);
      await sleep(80);
      seen.add(words("p2/dial").find((w) => /FPS|·/.test(w)));
    }
    await shows("p2/dial", "FPS after an odd number of steps", ">FPS<", 'data-at="1/2"');
    assert.deepEqual([...seen].sort(), ["FPS", "W · GPU power"], "never frame time or CPU power");
    // none picked: only the value it starts on
    appear("p2/dial", "dial", { folder: logs, value: "frametime", cycle_fps: "no", cycle_frametime: "no", cycle_cpu_power: "no", cycle_gpu_power: "no" });
    await shows("p2/dial", "frame time alone", ">ms · Frame time<");
    turn("p2/dial", 1);
    await sleep(300);
    assert.ok(images["p2/dial"].includes(">ms · Frame time<") && !images["p2/dial"].includes("data-at"), "still frame time, no dots");
  });
  await step("a key's press sends exactly :logging; to MangoHud, which stops logging: the keys go back to a dash", async () => {
    const heard = game.heard.length;
    press("keys.0");
    await until(() => game.heard.length > heard, "MangoHud to hear the press");
    assert.deepEqual(game.heard.slice(heard), [":logging;"]);
    assert.equal(game.logging, false);
    await title("keys.0", "–", "the log is stale");
    await shows("dial", "no game", "No game logging");
    assert.ok(existsSync(game.file.replace(".csv", "_summary.csv")), "a summary was written next to the log, and is not taken for one");
  });
  await step("a key whose press does nothing sends nothing", async () => {
    const heard = game.heard.length;
    press("keys.4");
    await sleep(500);
    assert.equal(game.heard.length, heard);
  });
  await step("the dial's press starts logging and says so, then stops it and says so", async () => {
    let heard = game.heard.length;
    press("dial");
    await shows("dial", "the press", ">Logging on<");
    await until(() => game.heard.length > heard, "MangoHud to hear the press");
    assert.deepEqual(game.heard.slice(heard), [":logging;"]);
    assert.equal(game.logging, true);
    await shows("dial", "the game again, on its value", ">W · CPU power<", ">Cyberpunk2077<");
    await title("keys.0", "100 FPS", "the game logs again");
    heard = game.heard.length;
    press("dial");
    await shows("dial", "the press", ">Logging off<");
    await until(() => game.heard.length > heard, "MangoHud to hear the press");
    assert.equal(game.logging, false);
    await shows("dial", "no game", "No game logging");
  });
  await step("with no MangoHud to press, the dial says so and a key shows No game, then its value again", async () => {
    game.start();
    await title("keys.0", "100 FPS", "the game logs");
    await game.close();
    press("dial");
    await shows("dial", "the press", ">MangoHud not found<");
    press("keys.0");
    await title("keys.0", "No game", "the press");
    await title("keys.0", "100 FPS", "back to its value");
    await shows("dial", "back to its face", ">W · CPU power<");
    await game.listen(SOCKET);
  });
  await step("the value turns to a dash when the log goes stale", async () => {
    game.stop();
    await title("keys.1", "–", "stale");
    game.start();
    await title("keys.1", "10.0 ms", "logging again");
  });
  await step("a key's title is sent only when it changes", () => {
    for (const k of ["keys.0", "keys.1", "keys.2", "keys.3", "keys.4", "keys.5"]) {
      const list = sinceAppeared(k).map(([, t]) => t);
      assert.ok(list.length >= 1);
      assert.ok(list.every((t, i) => !i || t !== list[i - 1]), `${k}: ${JSON.stringify(list)}`);
    }
    assert.ok(sinceAppeared("keys.0").length >= 6, "keys.0 changed often meanwhile");
  });
  await step("turning can change the computer's volume, with the value ring", async () => {
    appear("p4/dial", "dial", { folder: logs, turn: "volume" });
    await shows("p4/dial", "the game", ">FPS<");
    turn("p4/dial", 3);
    await shows("p4/dial", "volume ring", ">Volume<", ">46<");
    await shows("p4/dial", "the game again", ">FPS<");
  });
  await step("turning can switch faces: the clock, and the weather from Open-Meteo", async () => {
    appear("p5/dial", "dial", { folder: logs, turn: "faces", weatherturn: "same", place: "Warsaw", clock: "24" });
    await shows("p5/dial", "the game", ">FPS<");
    turn("p5/dial", 1);
    await shows("p5/dial", "the clock", weekday());
    turn("p5/dial", 1);
    await shows("p5/dial", "the weather", ">21°<", "Warsaw · Some sun");
    assert.match(weatherAsked.lastForecast, /latitude=52.2300&longitude=21.0100.*forecast_days=3/);
    turn("p5/dial", 1);
    await shows("p5/dial", "the game again", ">FPS<");
    turn("p5/dial", -1);
    await shows("p5/dial", "back to the weather", "Warsaw · Some sun");
    gone("p5/dial");
  });
  await step("the sky moves, and a still dial's picture stays", async () => {
    appear("p9/dial", "dial", { face: "weather", folder: logs, place: "Warsaw" });
    await shows("p9/dial", "the weather", "Warsaw · Some sun");
    const before = images["p9/dial"];
    await until(() => images["p9/dial"] !== before && images["p9/dial"].includes("Warsaw · Some sun"), "another picture of the same weather", 1500);
    appear("p6/dial", "dial", { face: "clock", motion: "no", clock: "24" });
    await shows("p6/dial", "the clock", weekday());
    const still = sentTo["p6/dial"].length;
    await sleep(1500);
    assert.ok(sentTo["p6/dial"].length - still <= 1, "at most the minute changing");
    gone("p6/dial");
  });
  await step("on the weather, turning goes through the hours and a press through today, tomorrow, three days", async () => {
    turn("p9/dial", 1);
    await shows("p9/dial", "an hour on", ">15°<", "15:00 · Cloudy");
    turn("p9/dial", -1);
    await shows("p9/dial", "now", ">21°<", "Warsaw · Some sun");
    press("p9/dial");
    await shows("p9/dial", "today", ">24°<", "Today · 12° / 24°");
    press("p9/dial");
    await shows("p9/dial", "tomorrow", "Tomorrow · 2° / 10°");
    press("p9/dial");
    await shows("p9/dial", "three days", "Today 12° / 24°", ">Snow<");
    const heard = game.heard.length;
    press("p9/dial");
    await shows("p9/dial", "now again: with a press that starts or stops logging, it stays on the weather", "Warsaw · Some sun");
    assert.equal(game.heard.length, heard, "the weather's press does not press MangoHud");
    gone("p9/dial");
  });
  await step("the weather face's press can do the dial's job instead", async () => {
    appear("p5/dial", "dial", { face: "weather", folder: logs, place: "Warsaw", weatherpress: "same", press: "face" });
    await shows("p5/dial", "the weather", "Warsaw · Some sun");
    press("p5/dial");
    await shows("p5/dial", "the next face: the game", ">FPS<", ">Cyberpunk2077<");
    gone("p5/dial");
  });
  await step("turning can scroll the window under the mouse", async () => {
    // scroll.py writes the events it would send a uinput device to a file (MANGOHUD_SCROLL_DEVICE)
    const file = join(scratch, "scroll.bin");
    const events = () => {
      const b = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
      const out = [];
      for (let at = 0; at + 24 <= b.length; at += 24) out.push([b.readUInt16LE(at + 16), b.readUInt16LE(at + 18), b.readInt32LE(at + 20)]);
      return out;
    };
    appear("p7/dial", "dial", { folder: logs, turn: "scroll", scrollamount: 3 });
    turn("p7/dial", 2);
    await until(() => events().length >= 2, "the first scroll");
    controls["p7/dial"][1] = { folder: logs, turn: "scroll", scrollaxis: "horizontal", scrollway: "down" };
    turn("p7/dial", 1);
    await until(() => events().length >= 4, "the sideways scroll");
    // EV_REL (2) REL_WHEEL (8) or REL_HWHEEL (6), then EV_SYN SYN_REPORT
    assert.deepEqual(events(), [[2, 8, 6], [0, 0, 0], [2, 6, -1], [0, 0, 0]]);
    assert.ok(!images["p7/dial"].includes("scroll"), "no notice that it can't scroll");
    gone("p7/dial");
  });
  await step("a press can play or pause the computer's player", async () => {
    appear("p8/dial", "dial", { folder: logs, press: "playpause" });
    await shows("p8/dial", "the game", ">FPS<");
    const heard = game.heard.length;
    press("p8/dial");
    await until(() => existsSync(busctlLog) && readFileSync(busctlLog, "utf8").includes("org.mpris.MediaPlayer2.fakeplayer /org/mpris/MediaPlayer2 org.mpris.MediaPlayer2.Player PlayPause"), "PlayPause");
    assert.equal(game.heard.length, heard, "MangoHud is not pressed");
    gone("p8/dial");
  });
  await step("a press on a control with a hold or a double press bound comes as keyUp alone, and counts once", async () => {
    let heard = game.heard.length;
    key("keyUp", "keys.0");
    await until(() => game.heard.length === heard + 1, "the press");
    await sleep(300);
    assert.equal(game.heard.length, heard + 1);
    assert.equal(game.logging, false);
    // back as it was
    heard = game.heard.length;
    key("keyUp", "keys.0");
    await until(() => game.heard.length === heard + 1, "the second press");
    await title("keys.0", "100 FPS", "logging again");
  });
  await step("a dial that idles shows that no game is logging, and nothing more is sent to it", async () => {
    const count = sentTo["p3/dial"].length;
    await sleep(1500);
    assert.equal(sentTo["p3/dial"].length, count);
    assert.ok(images["p3/dial"].includes("No game logging"));
  });
  await step("the plugin does nothing while none of its controls is on screen", async () => {
    for (const c of Object.keys(controls)) gone(c);
    await sleep(300);
    const count = Object.values(sentTo).reduce((n, list) => n + list.length, 0);
    await sleep(1500);
    assert.equal(Object.values(sentTo).reduce((n, list) => n + list.length, 0), count);
    // and when one is back, it starts from what the log says now
    game.frametime = 5;
    await sleep(1200);
    appear("keys.0", "stat", { value: "fps", folder: logs });
    await title("keys.0", "200 FPS", "back on screen");
  });
  await step("nothing was sent twice in a row, and every picture is well-formed", () => {
    assert.deepEqual(faults, []);
    const pictures = Object.values(sentTo).flat().filter(([kind]) => kind === "image").length;
    assert.ok(pictures > 20, `${pictures} pictures`);
  });
  await step("the debug log is written only when it is switched on", () => {
    assert.equal(existsSync(join(scratch, "debug.log")), process.env.MANGOHUD_DEBUG === "1");
  });
  if (process.env.MANGOHUD_DEBUG !== "1") {
    await step("a file named debug.txt switches the debug log on while the plugin runs, and deleting it switches it off", async () => {
      const log = () => (existsSync(join(scratch, "debug.log")) ? readFileSync(join(scratch, "debug.log"), "utf8") : "");
      writeFileSync(join(scratch, "debug.txt"), "");
      await until(() => log().includes(`debug log switched on: version ${manifest.version}`), "the debug log to start", 5000);
      assert.ok(logs_.some((l) => l.startsWith("mangohud: debug: debug log switched on")), "said in HubDeck's log too");
      await until(() => / memory: plugin \d+ MB/.test(log()), "a note of the memory", 5000);
      press("keys.0");
      await until(() => log().includes("received keyUp action=stat context=keys.0"), "what HubDeck sends to be written down");
      assert.ok(!log().includes(logs) && !log().includes("Cyberpunk2077"), "no folders, no game names");
      unlinkSync(join(scratch, "debug.txt"));
      await until(() => log().includes("debug log switched off"), "the debug log to stop", 5000);
      const written = log();
      press("keys.0");
      await sleep(400);
      assert.equal(log(), written, "nothing more is written");
    });
  }
  console.log(`\nall ${passed} passed`);
} catch (e) {
  console.error(`\nnot ok - after ${passed} passed: ${e.message}`);
  if (faults.length) console.error(`also: ${faults.join("; ")}`);
  process.exitCode = 1;
} finally {
  plugin.kill();
  await game.quit();
  wss.close();
  weatherServer.close();
  rmSync(scratch, { recursive: true, force: true });
  setTimeout(() => process.exit(), 200);
}
