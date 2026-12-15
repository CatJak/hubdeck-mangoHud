// End-to-end test: the plugin against a fake HubDeck (a WebSocket server), a fake Open-Meteo and a
// fake MangoHud (test/fake-mangohud.mjs): logs written into a folder as MangoHud writes them, and a
// real abstract control socket. The dial's background pictures are made here, in code; the videos
// with the computer's ffmpeg, when it has one. Run with `npm test`.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { deflateSync, inflateSync, crc32 } from "node:zlib";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { WebSocketServer } from "ws";
import { Game } from "./fake-mangohud.mjs";
import { notWellFormed, overflowing, svgOf, texts } from "./svg.mjs";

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
/** context -> when each picture was sent to it (ms) */
const sentAt = {};
/** context -> what is told each picture sent for it, while someone watches */
const watched = {};
/**
 * context -> what was sent to it, in order: ["title", t] or ["image", svg], and ["appear"] where
 * HubDeck told the plugin it appeared (after which it sends its title and picture again). For a
 * dial with a background picture, ["appear"] goes where the plugin answers: before the empty
 * title it sends then. Its picture may be sent just before the plugin heard of the change (the
 * next of a moving picture, or a file read meanwhile): that comes after HubDeck told it, and is
 * no answer.
 */
const sentTo = {};
/** dial with a picture -> how many times it was told it appeared and has not answered yet */
const appearing = {};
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
      if (m.event === "setTitle" && m.title === "" && appearing[m.context] > 0) {
        appearing[m.context]--;
        (sentTo[m.context] ??= []).push(["appear"]);
      }
      const before = sinceAppeared(m.context);
      if (m.event === "setImage") {
        if (!m.image.startsWith("data:image/svg+xml;base64,")) faults.push(`${m.context}: not an SVG data URI`);
        const why = notWellFormed(what[1]);
        if (why) faults.push(`${m.context}: an SVG that is not well-formed: ${why}`);
        const wide = overflowing(what[1]);
        if (wide.length) faults.push(`${m.context}: text wider than the screen: ${wide.join("; ")}`);
        images[m.context] = what[1];
        (sentAt[m.context] ??= []).push(Date.now());
        watched[m.context]?.(what[1]);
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
  env: { ...process.env, HOME: scratch, PATH: `${join(here, "bin")}:${process.env.PATH}`, MANGOHUD_STATE_DIR: scratch, FAKE_WPCTL_STATE: wpctl, FAKE_BUSCTL_LOG: busctlLog, MANGOHUD_GEOCODING_URL: `${weatherBase}/search`, MANGOHUD_FORECAST_URL: `${weatherBase}/forecast`, MANGOHUD_MEMORY_EVERY: "2000", MANGOHUD_VIDEO_AT_MOST: "2500", MANGOHUD_SCROLL_DEVICE: join(scratch, "scroll.bin"), HUBDECK_PORT: String(port), HUBDECK_PLUGIN: manifest.id, HUBDECK_TOKEN: "secret" },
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
  const pictured = action === "dial" && !!(controls[context]?.[1]?.picture || settings?.picture);
  controls[context] = [action, settings];
  if (pictured) appearing[context] = (appearing[context] ?? 0) + 1;
  else (sentTo[context] ??= []).push(["appear"]);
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

// ---- pictures for the dial's background ----
function pngFile(w, h, depth, type, rows) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  [head[8], head[9]] = [depth, type];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
/**
 * A real PNG, w x h, that says where each of its pixels is: red grows from left to right and
 * green from top to bottom, both from 0 to 255 over the whole picture. What the dial shows of it
 * tells which part that is.
 */
function png(w, h) {
  const rows = Buffer.alloc((w * 3 + 1) * h); // each row's filter stays 0: none
  for (let y = 0; y < h; y++) {
    for (let x = 0, o = y * (w * 3 + 1) + 1; x < w; x++, o += 3) [rows[o], rows[o + 1], rows[o + 2]] = [Math.round((255 * (x + 0.5)) / w), Math.round((255 * (y + 0.5)) / h), 128];
  }
  return pngFile(w, h, 8, 2, rows);
}
/** A real PNG, w x h, all white: one bit a pixel, so even an enormous one is a small file. */
function blank(w, h) {
  const rows = Buffer.alloc((Math.ceil(w / 8) + 1) * h, 0xff);
  for (let y = 0; y < h; y++) rows[y * (Math.ceil(w / 8) + 1)] = 0;
  return pngFile(w, h, 1, 0, rows);
}
// made with Pillow. 60 x 40, coloured as png() colours: plain, and stored on its side with a
// camera's note to show it turned a quarter clockwise (EXIF orientation 6)
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAoADwDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8idH+Hf3f3H/jtf2nXzPzPjMrzjbU6nR/h30/0f8A8dryK+Z+Z+iZXnG2p1OkfDvp/o//AI7XkV8z8z9EyvONtTqdH+HfT/R//Ha8ivmfmfomV5xtqdRpHw76fuP/AB2vIr5n5n6JlecbanU6R8O/u/uP/Ha8ivmfmfomV5xtqdRo/wAO/u/uP/Ha8ivmfmfomV5xtqdHbfDvEI/cf+O15k8z97c+6w+cfulqfMGkfDz7v7j/AMdr9Zr5n5n/ADs5XnG2p1OkfDv7v7j/AMdryK+Z+Z+iZXnG2p1OkfDvp/o//jteRXzPzP0TK8421Oo0j4d9P9H/APHa8ivmfmfomV5xtqdTpHw7+7+4/wDHa8ivmfmfomV5xtqdTpHw7+7+4/8AHa8ivmfmfomV5xtqdRpHw8+7+4/8drya+Z+Z+iZXnG2p0dr8PMQj9x/47XlzzO8tz7nD5x+6Wp8waR8PPu/uP/Ha/Wq+Z+Z/zsZXnG2p1Oj/AA76fuP/AB2vIr5n5n6JlecbanUaP8O+n+j/APjteRXzPzP0TK8421Op0j4d9P8AR/8Ax2vIr5n5n6JlecbanU6P8O+n+j/+O15FfM/M/RMrzjbU6nR/h30/cf8AjteRXzPzP0TK8421Oo0j4efd/cf+O15FfM/M/RMrzjbU6K1+Hn7kfuP/AB2vMnmfvbn3OHzj90tT5h0j4d/d/cf+O1+s18z8z/nYyvONtTqNI+Hf3f3H/jteRXzPzP0TK8421Op0j4d9P3H/AI7XkV8z8z9EyvONtTqdI+HfT/R//Ha8ivmfmfomV5xtqdTpHw76f6P/AOO15FfM/M/RMrzjbU6jSPh30/cf+O15FfM/M/RMrzjbU6nSPh3939x/47XkV8z8z9EyvONtTorb4d/uR+4/8drzJ5n72591h84/dLU+YdI+Hf3f3H/jtfrNfM/M/wCdjK8421Oo0j4d/d/cf+O15NfM/M/RMrzjbU6nSPh3939x/wCO149fM/M/RMrzjbU6nSPh30/0f/x2vJr5n5n6JlecbanUaR8O+n+j/wDjteRXzPzP0TK8421Op0j4d9P3H/jteRXzPzP0TK8421Op0j4d/d/cf+O15FfM/M/RMrzjbU6K1+Hf7kfuf/Ha8ueZ+9ufdYfN/wB0tT//2Q==";
const JPEG_TURNED = "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAoADwDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8idH+Hf3f3H/jtf2nXzPzPjMrzjbU6nR/h30/0f8A8dryK+Z+Z+iZXnG2p1OkfDvp/o//AI7XkV8z8z9EyvONtTqdH+HfT/R//Ha8ivmfmfomV5xtqdRpHw76fuP/AB2vIr5n5n6JlecbanU6R8O/u/uP/Ha8ivmfmfomV5xtqdRo/wAO/u/uP/Ha8ivmfmfomV5xtqdHbfDvEI/cf+O15k8z97c+6w+cfulqfMGkfDz7v7j/AMdr9Zr5n5n/ADs5XnG2p1OkfDv7v7j/AMdryK+Z+Z+iZXnG2p1OkfDvp/o//jteRXzPzP0TK8421Oo0j4d9P9H/APHa8ivmfmfomV5xtqdTpHw7+7+4/wDHa8ivmfmfomV5xtqdTpHw7+7+4/8AHa8ivmfmfomV5xtqdRpHw8+7+4/8drya+Z+Z+iZXnG2p0dr8PMQj9x/47XlzzO8tz7nD5x+6Wp8waR8PPu/uP/Ha/Wq+Z+Z/zsZXnG2p1Oj/AA76fuP/AB2vIr5n5n6JlecbanUaP8O+n+j/APjteRXzPzP0TK8421Op0j4d9P8AR/8Ax2vIr5n5n6JlecbanU6P8O+n+j/+O15FfM/M/RMrzjbU6nR/h30/cf8AjteRXzPzP0TK8421Oo0j4efd/cf+O15FfM/M/RMrzjbU6K1+Hn7kfuP/AB2vMnmfvbn3OHzj90tT5h0j4d/d/cf+O1+s18z8z/nYyvONtTqNI+Hf3f3H/jteRXzPzP0TK8421Op0j4d9P3H/AI7XkV8z8z9EyvONtTqdI+HfT/R//Ha8ivmfmfomV5xtqdTpHw76f6P/AOO15FfM/M/RMrzjbU6jSPh30/cf+O15FfM/M/RMrzjbU6nSPh3939x/47XkV8z8z9EyvONtTorb4d/uR+4/8drzJ5n72591h84/dLU+YdI+Hf3f3H/jtfrNfM/M/wCdjK8421Oo0j4d/d/cf+O15NfM/M/RMrzjbU6nSPh3939x/wCO149fM/M/RMrzjbU6nSPh30/0f/x2vJr5n5n6JlecbanUaR8O+n+j/wDjteRXzPzP0TK8421Op0j4d9P3H/jteRXzPzP0TK8421Op0j4d/d/cf+O15FfM/M/RMrzjbU6K1+Hf7kfuf/Ha8ueZ+9ufdYfN/wB0tT//2Q==";
// 6 x 4, in CMYK colours, which neither the plugin nor HubDeck's renderer reads
const JPEG_CMYK = "/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/8AAFAgABAAGBEMRAE0RAFkRAEsRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAA4EQwBNAFkASwAAPwDQ+Hf/ACDj/uit3/hEdF/59v5UV6dX/9k=";
/**
 * A real GIF, w x h, of `n` pictures that each show for `delay` hundredths of a second. Each is
 * coloured as png() colours, in 16 steps each way, with a palette of its own whose blue says
 * which picture it is: 20 for the first, 20 more for each next. `clear`: the top left sixteenth
 * each way is see-through. The pixels are packed the plain way: one code each.
 */
function gif(w, h, n, delay, { clear = false } = {}) {
  const le16 = (v) => Buffer.from([v & 255, v >> 8]);
  const parts = [Buffer.from("GIF89a"), le16(w), le16(h), Buffer.from([0, 0, 0]), Buffer.from([0x21, 0xff, 11]), Buffer.from("NETSCAPE2.0"), Buffer.from([3, 1, 0, 0, 0])];
  for (let i = 0; i < n; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 4, clear ? 0x05 : 0x04]), le16(delay), Buffer.from([0, 0, 0x2c]), le16(0), le16(0), le16(w), le16(h), Buffer.from([0x87]));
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
/** Is there an ffmpeg here? The plugin plays a video with it, and the videos tried here are made with it. */
const FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
/** How ffmpeg is told to store a video: H.264 in an MP4 as HD video is (BT.709 colours), VP8 and VP9 in a WebM. */
const H264 = ["-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const VP8 = ["-c:v", "libvpx", "-crf", "4", "-b:v", "4M"];
const VP9 = ["-c:v", "libvpx-vp9", "-crf", "12", "-b:v", "0"];
/**
 * A real video, w x h, of `n` pictures, `rate` of them a second, made with ffmpeg. Each is
 * coloured as gif()'s are: in 16 steps each way, whose edges say where a pixel is even when the
 * video's packing shifts the colours a little, with a blue that says which picture it is: 20
 * for the first, 20 more for each next (`blue(i)` for another one). `stored`: see above; anything else ffmpeg
 * is to be told comes before the file's name.
 */
const stepped = (at, of) => Math.round((255 * (Math.floor((at * 16) / of) + 0.5)) / 16);
function video(name, w, h, n, rate, stored, { blue = (i) => 20 + 20 * i } = {}) {
  const raw = Buffer.alloc(w * h * 3 * n);
  for (let i = 0, o = 0; i < n; i++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++, o += 3) [raw[o], raw[o + 1], raw[o + 2]] = [stepped(x, w), stepped(y, h), blue(i)];
  }
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", String(rate), "-i", "pipe:0", ...stored, join(scratch, name)], { input: raw, maxBuffer: 1 << 28 });
  assert.equal(made.status, 0, `ffmpeg made ${name}: ${made.stderr}`);
  return join(scratch, name);
}
/** The pixels of a JPEG as the plugin has ffmpeg write it (240 x 240): [r, g, b] at (x, y). Read by the plugin's own jpeg.js. */
function jpegPixelsOf(bytes) {
  let [rows, size] = [null, null];
  require("../jpeg.js").decode(bytes, ({ width, height }) => {
    [rows, size] = [Buffer.alloc(width * height * 3), [width, height]];
    let y = 0;
    return (row, at = 0) => row.copy ? row.copy(rows, y++ * width * 3, at, at + width * 3) : rows.set(row.subarray(at, at + width * 3), y++ * width * 3);
  });
  assert.deepEqual(size, [240, 240], "the dial's square is 240 x 240");
  return (x, y) => [...rows.subarray((y * 240 + x) * 3, (y * 240 + x) * 3 + 3)];
}
// 6 x 4, made with Pillow
const WEBP = "UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoGAAQAAsBMJaACdLoAA5gA/ug4v8W0joVOr/5Z/75PfJwgAAA=";
const file = (name, bytes) => {
  writeFileSync(join(scratch, name), bytes);
  return join(scratch, name);
};
/** New settings for a control, as HubDeck sends them when they are changed in its window. */
const settle = (context, settings) => appear(context, controls[context][0], { ...controls[context][1], ...settings });
/** The pixels of a PNG as the plugin writes it (240 x 240, RGB or RGBA, 8 bits): [r, g, b] at (x, y). */
function pixelsOf(bytes) {
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20), bytes[24]], [240, 240, 8], "the dial's cut is 240 x 240, 8 bits");
  const n = bytes[25] === 6 ? 4 : 3;
  const packed = [];
  for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) if (bytes.toString("latin1", at + 4, at + 8) === "IDAT") packed.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(packed));
  const [w, stride] = [240 * n, 240 * n + 1];
  for (let y = 0; y < 240; y++) {
    const [filter, line] = [raw[y * stride], raw.subarray(y * stride + 1, (y + 1) * stride)];
    const above = y ? raw.subarray((y - 1) * stride + 1, y * stride) : Buffer.alloc(w);
    for (let i = 0; i < w; i++) {
      const [a, b, c] = [i >= n ? line[i - n] : 0, above[i], i >= n ? above[i - n] : 0];
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      line[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
    }
  }
  return (x, y) => [...raw.subarray(y * stride + 1 + x * n, y * stride + 4 + x * n)];
}
/** The straight line through points [at, value]: [slope, value at 0]. */
function line(points) {
  const n = points.length;
  const [mx, my] = [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
  const slope = points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return [slope, my - slope * mx];
}
/**
 * The same for gif()'s colours, which come in 16 steps: [how many pixels the whole picture takes,
 * where it starts], from where each step to the next is crossed. `value(i)`: the colour at pixel i.
 */
function steps(value) {
  const edges = [];
  for (let k = 1; k < 16; k++) {
    const middle = (255 * k) / 16;
    for (let i = 0; i < 239; i++) {
      const [a, b] = [value(i), value(i + 1)];
      if (a < middle && b >= middle) edges.push([k / 16, i + 0.5 + (middle - a) / (b - a)]);
    }
  }
  return edges.length >= 2 ? line(edges) : [NaN, NaN];
}
const looked = { image: "", found: null };
/**
 * The background picture in what the dial shows, or null: its kind, how much it is darkened and
 * where the whole picture sits. `fitted`: the plugin cut the dial's square out of it; where the
 * whole of it would sit is then worked out from the colours, which png() made say where they are.
 * `at(x, y)`: the colour of a pixel of that square.
 */
const behind = (context) => {
  if (looked.image === images[context]) return looked.found;
  const m = images[context]?.match(/<image href="data:image\/(\w+);base64,([A-Za-z0-9+\/=]+)" x="([-\d.]+)" y="([-\d.]+)" width="([\d.]+)" height="([\d.]+)" preserveAspectRatio="none"\/>(<rect width="240" height="240" fill="#000000" opacity="([\d.]+)"\/>)?/);
  let found = m ? { kind: m[1], fitted: false, x: +m[3], y: +m[4], width: +m[5], height: +m[6], dark: m[8] === undefined ? 0 : +m[8] } : null;
  if (found?.kind === "png" && found.x === 0 && found.y === 0 && found.width === 240 && found.height === 240) {
    const at = pixelsOf(Buffer.from(m[2], "base64"));
    if (at(120, 120)[2] === 128) {
      // red / 255 is how far across the whole picture a pixel is: (x + 0.5 - where it starts) / its width
      const [across, left] = line([...Array(240)].map((_, x) => [x + 0.5, at(x, 120)[0] / 255]));
      const [down, top] = line([...Array(240)].map((_, y) => [y + 0.5, at(120, y)[1] / 255]));
      found = { ...found, fitted: true, at, x: -left / across, y: -top / down, width: 1 / across, height: 1 / down };
    } else {
      // one of gif()'s pictures: its blue says which
      const [[width, x], [height, y]] = [steps((i) => at(i, 120)[0]), steps((i) => at(120, i)[1])];
      found = { ...found, fitted: true, at, x, y, width, height };
    }
  }
  if (found?.kind === "jpeg" && found.x === 0 && found.y === 0 && found.width === 240 && found.height === 240 && m[2].length > 2000) {
    // one of video()'s pictures, cut by ffmpeg for the plugin: coloured as gif()'s are, and its blue says which
    const at = jpegPixelsOf(Buffer.from(m[2], "base64"));
    const [[width, x], [height, y]] = [steps((i) => at(i, 120)[0]), steps((i) => at(120, i)[1])];
    found = { ...found, fitted: true, at, x, y, width, height };
  }
  [looked.image, looked.found] = [images[context], found];
  return found;
};
/** Is the picture as wanted? Where it sits may be a pixel and a half off: it is worked out from colours. */
const sitsNow = (context, want) => Object.entries(want).every(([k, v]) => (typeof v === "number" && k !== "dark" ? Math.abs(behind(context)?.[k] - v) <= 1.5 : behind(context)?.[k] === v));
const sits = (context, want, what) =>
  until(() => sitsNow(context, want), `${context}'s picture to be ${JSON.stringify(want)} (${what})`, 5000).catch((e) => {
    throw new Error(`${e.message}; it is ${JSON.stringify(behind(context))}`);
  });

/** Which of gif()'s pictures the dial shows now (0 is the first), or -1: none. */
const shownOf = (context) => {
  const at = behind(context)?.at;
  return at ? Math.round((at(120, 120)[2] - 20) / 20) + 0 : -1; // + 0: a video's first picture, a shade under 20, is 0 and not -0
};
/** Each change of gif()'s picture on the dial for `ms`: [[when (ms from the start), which picture]]. */
async function watch(context, ms) {
  const [began, changes] = [Date.now(), []];
  watched[context] = () => {
    const shown = shownOf(context);
    if (shown !== changes.at(-1)?.[1]) changes.push([Date.now() - began, shown]);
  };
  await sleep(ms);
  delete watched[context];
  return changes;
}
/**
 * Were no more than ten pictures sent in any second? `times`: when each was sent (ms). Each
 * eleventh comes a second or more after the first of them, less a little for the timers' slack.
 */
const tenAtMost = (times) => times.every((t, i) => i + 10 >= times.length || times[i + 10] - t >= 950);
/** What a picture says, its lines joined. */
const sayingOf = (svg) => texts(svg).map((t) => t.text).join(" ");
/** How many of the plugin's threads have this name: a picture is read on a worker thread of its own, one more "node". */
const threadsNamed = (name) =>
  readdirSync(`/proc/${plugin.pid}/task`).filter((t) => {
    try {
      return readFileSync(`/proc/${plugin.pid}/task/${t}/comm`, "utf8").trim() === name;
    } catch {
      return false; // it ended meanwhile
    }
  }).length;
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
/** Has a program ended? One whose parent ended before it can stay a zombie until it is reaped: it runs no more. */
const ended = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] === "Z";
  } catch {
    return true;
  }
};
/** The plugin's threads named "node" while no picture is read: noted once the first picture was read. */
let quietThreads = 0;
/**
 * A check that waits long (a notice on the dial stays five seconds) runs meanwhile, on a dial of
 * its own, while the steps go on; its step awaits it later. A failure waits for that step too.
 */
const meanwhile = (check) => {
  const running = check();
  running.catch(() => {});
  return running;
};
/** The checks that run meanwhile. */
const later = {};

/** Without ffmpeg a video is said to need it on the dial, and the game face goes on without a picture. */
async function withoutFfmpeg() {
  // another copy of the plugin, on a computer with no programs at all, and a HubDeck of its own
  const bare = mkdtempSync(join(tmpdir(), "mangohud-bare-"));
  const hub = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => hub.once("listening", r));
  const seen = [];
  const clip = file("needs.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(4000, 7)]));
  hub.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.event === "register") ws.send(JSON.stringify({ event: "willAppear", action: "dial", context: "dial", settings: { folder: logs, picture: clip } }));
      if (m.event === "setImage") seen.push(svgOf(m.image));
    }),
  );
  const other = spawn(process.execPath, [join(root, "plugin.js")], { cwd: root, stdio: ["ignore", "inherit", "inherit"], env: { HOME: scratch, PATH: bare, MANGOHUD_STATE_DIR: bare, HUBDECK_PORT: String(hub.address().port), HUBDECK_PLUGIN: manifest.id, HUBDECK_TOKEN: "secret" } });
  try {
    await until(() => seen.some((svg) => sayingOf(svg) === "The picture is a video; ffmpeg is needed to play it"), () => `the dial to say ffmpeg is needed; it said ${JSON.stringify(seen.map(sayingOf))}`);
    // the notice goes after five seconds: the game face, with no picture behind it
    await until(() => seen.at(-1).includes(">100<"), () => `the game face; it shows ${sayingOf(seen.at(-1))}`, 7000);
    assert.ok(!seen.at(-1).includes("<image"), "no picture behind it");
    assert.ok(seen.every((svg) => !notWellFormed(svg) && !overflowing(svg).length), "well-formed, and the words fit");
  } finally {
    other.kill();
    hub.close();
    rmSync(bare, { recursive: true, force: true });
  }
}

/** A video too heavy to read in time stands still at its first picture, and the dial says why. */
async function slowVideo() {
  // the bench's ffmpeg (test/bin) never ends cutting the squares of a video of this name; the bench has the plugin wait 2.5 s
  controls["slow/dial"] = ["dial", { folder: logs, motion: "yes" }];
  settle("slow/dial", { picture: video("slow.mp4", 160, 120, 8, 10, H264) });
  try {
    await sits("slow/dial", { kind: "png", x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "the first picture, meanwhile");
    await until(() => programsOf(plugin.pid).some(([, name]) => name === "sleep"), "the ffmpeg cutting the squares", 3000);
    const [cutting] = programsOf(plugin.pid).find(([, name]) => name === "sleep");
    await shows("slow/dial", "a slow video", "The picture is a video", "took too long", "stands still");
    // the notice goes; the first picture stays, and nothing moves
    await until(() => sitsNow("slow/dial", { kind: "png", width: 320 }) && shownOf("slow/dial") === 0 && images["slow/dial"].includes(">FPS<"), "the game face over the first picture again", 8000);
    const kinds = new Set();
    watched["slow/dial"] = () => kinds.add(`${behind("slow/dial")?.kind} ${shownOf("slow/dial")}`);
    await sleep(4500); // long enough for the file to be looked at again: it is not read again
    delete watched["slow/dial"];
    assert.ok([...kinds].every((k) => k === "png 0"), `it stands still, and is not said again: ${JSON.stringify([...kinds])}`);
    assert.ok(ended(cutting), "the ffmpeg that took too long was stopped");
  } finally {
    gone("slow/dial");
  }
}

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
  // ---- the dial's background picture, behind the game and clock faces ----
  await step("a PNG is behind the game face, filling the round screen, with the game's value over it", async () => {
    controls["pic/dial"] = ["dial", { folder: logs, turn: "faces", weatherturn: "same", place: "Warsaw", clock: "24", motion: "no" }];
    settle("pic/dial", { picture: file("wide.png", png(300, 200)) });
    // 300 x 200 fills 240 x 240 at 360 x 240: 60 cut off each side; darkened by half
    await sits("pic/dial", { kind: "png", fitted: true, x: -60, y: 0, width: 360, height: 240, dark: 0.5 }, "a wide picture");
    await shows("pic/dial", "the game's value over it", ">100<", ">FPS<", ">Cyberpunk2077<", 'data-at="1/4"');
    const svg = images["pic/dial"];
    assert.ok(svg.indexOf("<image") < svg.indexOf("<circle") && svg.indexOf("<image") < svg.indexOf(">100<"), "the face is drawn over the picture");
    await sleep(200); // the thread that read it has ended
    quietThreads = threadsNamed("node");
    later.cmyk = meanwhile(async () => {
      controls["cmyk/dial"] = ["dial", { folder: logs, motion: "no" }];
      settle("cmyk/dial", { picture: file("cmyk.jpg", Buffer.from(JPEG_CMYK, "base64")) });
      try {
        await shows("cmyk/dial", "CMYK", "CMYK", "RGB");
        await until(() => images["cmyk/dial"].includes(">100<"), "the game face to come back", 7000);
        assert.equal(behind("cmyk/dial"), null);
      } finally {
        gone("cmyk/dial");
      }
    });
    later.tooBig = meanwhile(async () => {
      controls["huge/dial"] = ["dial", { folder: logs, motion: "no" }];
      settle("huge/dial", { picture: file("huge.png", Buffer.concat([png(300, 200), Buffer.alloc(26 * 1024 * 1024)])) });
      try {
        await shows("huge/dial", "too big", "picture", "MB;", "25");
        await until(() => images["huge/dial"].includes(">100<"), "the game face to come back", 7000);
        assert.equal(behind("huge/dial"), null);
      } finally {
        gone("huge/dial");
      }
    });
    later.bare = meanwhile(withoutFfmpeg);
  });
  await step("the clock face has the picture too, the weather face has none", async () => {
    turn("pic/dial", 1);
    await shows("pic/dial", "the clock face", weekday());
    await sits("pic/dial", { kind: "png", width: 360, dark: 0.5 }, "the clock face");
    assert.match(images["pic/dial"], />\d\d:\d\d</, "the clock is drawn over it");
    turn("pic/dial", 1);
    await shows("pic/dial", "the weather face", "Warsaw · Some sun");
    assert.equal(behind("pic/dial"), null);
    turn("pic/dial", 1);
    await shows("pic/dial", "the game face again", ">FPS<");
    await sits("pic/dial", { kind: "png", width: 360 }, "the game face");
  });
  await step("a JPEG and a WebP are taken too, as tall as they are wide", async () => {
    settle("pic/dial", { picture: file("small.jpg", Buffer.from(JPEG, "base64")) });
    await sits("pic/dial", { fitted: true, x: -60, y: 0, width: 360, height: 240 }, "60 x 40 JPEG");
    assert.match(images["pic/dial"], />100</, "the game's value over the JPEG");
    // a WebP goes to HubDeck as it is, and HubDeck fits it
    settle("pic/dial", { picture: `file://${file("small.webp", Buffer.from(WEBP, "base64"))}` });
    await sits("pic/dial", { kind: "webp", fitted: false, x: -60, y: 0, width: 360, height: 240 }, "6 x 4 WebP, named as a file:// address");
    settle("pic/dial", { picture: file("tall.png", png(100, 400)) });
    await sits("pic/dial", { fitted: true, x: 0, y: -360, width: 240, height: 960 }, "a tall picture");
  });
  await step("a big photo is shrunk: the dial is sent only the square it shows", async () => {
    // 6 million pixels: more than goes to HubDeck as it is
    settle("pic/dial", { picture: file("photo.png", png(3000, 2000)) });
    await sits("pic/dial", { fitted: true, x: -60, y: 0, width: 360, height: 240 }, "a 3000 x 2000 picture");
    assert.ok(images["pic/dial"].length < 300_000, `what the dial is sent stays small (${images["pic/dial"].length} characters)`);
  });
  await step("a photo stored on its side is shown upright", async () => {
    settle("pic/dial", { picture: file("turned.jpg", Buffer.from(JPEG_TURNED, "base64")) });
    // stored 60 x 40, shown 40 x 60: what was left to right (red) now goes top to bottom, and
    // what was top to bottom (green) goes right to left
    const turned = () => {
      const at = behind("pic/dial")?.at;
      return at && at(120, 20)[0] < 90 && at(120, 220)[0] > 165 && at(20, 120)[1] > 200 && at(220, 120)[1] < 55;
    };
    await until(turned, () => `the turned JPEG to stand upright; the dial has ${JSON.stringify(behind("pic/dial"))}`, 5000);
  });
  await step("a JPEG of a kind the plugin can't read goes as it is, when it is small", async () => {
    // the same JPEG, its header saying it is packed with arithmetic coding
    const odd = Buffer.from(JPEG, "base64");
    odd[odd.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc9;
    settle("pic/dial", { picture: file("odd.jpg", odd) });
    await sits("pic/dial", { kind: "jpeg", fitted: false, x: -60, y: 0, width: 360, height: 240 }, "an arithmetic-coded JPEG");
  });
  await step("the picture is darkened as much as asked", async () => {
    settle("pic/dial", { picture: join(scratch, "wide.png"), darken: "none" });
    await sits("pic/dial", { width: 360, dark: 0 }, "not darkened");
    settle("pic/dial", { darken: "light" });
    await sits("pic/dial", { dark: 0.3 }, "darkened a little");
    settle("pic/dial", { darken: "strong" });
    await sits("pic/dial", { dark: 0.7 }, "darkened a lot");
    settle("pic/dial", { darken: "medium" });
    await sits("pic/dial", { dark: 0.5 }, "back to medium");
    assert.match(images["pic/dial"], />100</, "the game's value over it");
  });
  await step("a WebP is not shrunk, so a big one is not taken", async () => {
    settle("pic/dial", { picture: file("big.webp", Buffer.concat([Buffer.from(WEBP, "base64"), Buffer.alloc(600 * 1024)])) });
    await shows("pic/dial", "too big for a WebP", "KB;", "WebP", "500");
    assert.equal(behind("pic/dial"), null);
  });
  await step("a file that is no picture, too many pixels, or no file at all: said, and not shown", async () => {
    settle("pic/dial", { picture: file("notes.png", Buffer.from("just some words, named like a picture")) });
    await shows("pic/dial", "not a picture", "not", "PNG,", "JPEG");
    settle("pic/dial", { picture: file("poster.png", blank(8000, 6000)) });
    await shows("pic/dial", "too many pixels", "many", "pixels", "8000");
    settle("pic/dial", { picture: join(scratch, "gone.png") });
    await shows("pic/dial", "no such file", "was", "found");
    settle("pic/dial", { picture: "wide.png" });
    await shows("pic/dial", "not a full path", "needs", "full", "path");
    assert.equal(behind("pic/dial"), null);
  });
  await step("the picture's path is a plain text setting, taken with quotes around it or from the home folder", async () => {
    const setting = manifest.actions.find((a) => a.id === "dial").params.find((p) => p.key === "picture");
    assert.equal(setting.type, "text", "not HubDeck's app picker");
    assert.match(setting.help, /full path|\/home\//);
    settle("pic/dial", { picture: `  '${join(scratch, "tall.png")}' ` });
    await sits("pic/dial", { kind: "png", width: 240, height: 960 }, "a path in single quotes");
    settle("pic/dial", { picture: `"${join(scratch, "wide.png")}"` });
    await sits("pic/dial", { kind: "png", width: 360 }, "a path in double quotes");
    // the plugin's home folder is the test's scratch folder
    settle("pic/dial", { picture: "~/tall.png" });
    await sits("pic/dial", { kind: "png", width: 240, height: 960 }, "a path from the home folder");
  });
  await step("turning zooms the picture on the game face when the settings say so, and it is remembered", async () => {
    settle("pic/dial", { picture: join(scratch, "wide.png"), adjust: "zoom" });
    await sits("pic/dial", { width: 360 }, "the picture again");
    turn("pic/dial", 4);
    await shows("pic/dial", "zoomed", "Zoom 120%");
    // not darkened while it is set up; 360 x 240 at 120 %
    await sits("pic/dial", { x: -96, y: -24, width: 432, height: 288, dark: 0 }, "zoomed by four ticks");
    await until(() => images["pic/dial"].includes(">FPS<"), "the game face to come back", 3000);
    await sits("pic/dial", { width: 432, dark: 0.5 }, "the game's value over the zoomed picture");
    turn("pic/dial", -100);
    await shows("pic/dial", "zoomed all the way out", "Zoom 100%");
    turn("pic/dial", 100);
    await shows("pic/dial", "zoomed all the way in", "Zoom 400%");
    turn("pic/dial", -56);
    await shows("pic/dial", "zoomed back", "Zoom 120%");
    await until(() => existsSync(join(scratch, "pictures.json")) && JSON.parse(readFileSync(join(scratch, "pictures.json"), "utf8"))[join(scratch, "wide.png")]?.zoom === 120, "the zoom to be saved");
  });
  await step("turning moves the picture on the game face, as far as it has room", async () => {
    settle("pic/dial", { adjust: "x" });
    turn("pic/dial", 5);
    await shows("pic/dial", "moved right", "Right 20");
    // 192 to spare across: the middle is -96, a fifth of the way right of it is -76.8
    await sits("pic/dial", { x: -76.8, y: -24, width: 432 }, "moved right by five ticks");
    turn("pic/dial", -100);
    await shows("pic/dial", "moved all the way left", "Left 100");
    await sits("pic/dial", { x: -192 }, "its right edge at the screen's");
    turn("pic/dial", 25);
    await shows("pic/dial", "back in the middle", "Middle");
    settle("pic/dial", { adjust: "y" });
    turn("pic/dial", -5);
    await shows("pic/dial", "moved up", "Up 20");
    await sits("pic/dial", { x: -96, y: -28.8 }, "moved up by five ticks");
    // the JPEG is as wide as the screen takes: no room up or down until it is zoomed
    settle("pic/dial", { picture: join(scratch, "small.jpg") });
    await sits("pic/dial", { fitted: true, width: 360 }, "the JPEG, not zoomed");
    turn("pic/dial", 3);
    await shows("pic/dial", "nowhere to go", "Zoom in to move");
  });
  await step("on the clock face turning zooms and moves the picture too, and it is remembered", async () => {
    settle("pic/dial", { face: "clock", picture: file("clock.png", png(300, 200)), adjust: "zoom" });
    await sits("pic/dial", { kind: "png", x: -60, y: 0, width: 360, dark: 0.5 }, "the clock's picture");
    assert.match(images["pic/dial"], />\d\d:\d\d</);
    turn("pic/dial", 4);
    await shows("pic/dial", "zoomed", "Zoom 120%");
    await sits("pic/dial", { x: -96, y: -24, width: 432, height: 288, dark: 0 }, "zoomed by four ticks");
    settle("pic/dial", { adjust: "x" });
    turn("pic/dial", 5);
    await shows("pic/dial", "moved right", "Right 20");
    await sits("pic/dial", { x: -76.8, y: -24, width: 432 }, "moved right by five ticks");
    settle("pic/dial", { adjust: "y" });
    turn("pic/dial", -5);
    await shows("pic/dial", "moved up", "Up 20");
    await sits("pic/dial", { x: -76.8, y: -28.8, width: 432, dark: 0 }, "moved up by five ticks");
    await until(() => /\d\d:\d\d/.test(images["pic/dial"]), "the clock to come back", 3000);
    await sits("pic/dial", { x: -76.8, y: -28.8, width: 432, dark: 0.5 }, "the clock over the picture where it was put");
    await until(() => JSON.stringify(JSON.parse(readFileSync(join(scratch, "pictures.json"), "utf8"))[join(scratch, "clock.png")]) === '{"zoom":120,"x":20,"y":-20}', "the clock picture's place to be saved");
  });
  await step("a JPEG in CMYK colours is not shown: the dial says to save it as RGB, and the game face goes on", () => later.cmyk);
  await step("a file too big is not read: the dial says why and shows the plain game face", () => later.tooBig);
  await step("with no picture there is nothing to set up, and with it set back turning does its job again", async () => {
    settle("pic/dial", { face: "stat", picture: "", adjust: "zoom" });
    turn("pic/dial", 1);
    await shows("pic/dial", "nothing named", "Name a picture in", "settings first");
    settle("pic/dial", { picture: join(scratch, "wide.png"), adjust: "off", turn: "values" });
    await sits("pic/dial", { x: -96, y: -28.8, width: 432 }, "the picture as it was set up");
    turn("pic/dial", 1);
    await shows("pic/dial", "the next value", ">ms · Frame time<", 'data-at="2/4"');
    await sits("pic/dial", { x: -96, y: -28.8, width: 432, dark: 0.5 }, "the picture stays put");
    settle("pic/dial", { turn: "faces" });
    turn("pic/dial", 1);
    await shows("pic/dial", "the next face", weekday());
  });
  await step("a picture that changed on the disk is read again", async () => {
    await sits("pic/dial", { width: 432 }, "the clock face's picture");
    await sleep(30); // a later date on the file
    file("wide.png", png(200, 200));
    // square now: 240 x 240 at 120 %
    await sits("pic/dial", { x: -24, y: -28.8, width: 288, height: 288 }, "the new picture, still a fifth of the way up");
  });
  await step("the game's value changing over a still picture is sent again with the new value", async () => {
    if (FFMPEG) later.slow = meanwhile(slowVideo);
    settle("pic/dial", { face: "stat", turn: "values" });
    await shows("pic/dial", "the game face", ">100<");
    game.frametime = 8;
    await shows("pic/dial", "125 FPS", ">125<");
    await sits("pic/dial", { x: -24, y: -28.8, width: 288, height: 288, dark: 0.5 }, "the same picture behind it");
    game.frametime = 10; // the next step stops the game: it logs anew, at 100 FPS
  });
  await step("with no game logging the game face says so over its picture, and keeps it when the game logs again", async () => {
    game.stop();
    await shows("pic/dial", "no game", "No game logging");
    await sits("pic/dial", { kind: "png", width: 288, dark: 0.5 }, "the picture behind the words");
    // the words are those of the plain face, where they are there
    const words = (svg) => svg.match(/<text [^>]*>No game logging<\/text>/)?.[0];
    assert.equal(words(images["pic/dial"]), words(images["p3/dial"]));
    const from = sentTo["pic/dial"].length;
    game.start();
    await shows("pic/dial", "the game again", ">100<", ">Cyberpunk2077<");
    assert.ok(sentTo["pic/dial"].slice(from).every(([, svg]) => svg.includes("<image")), "the picture stays behind the face throughout");
  });
  // ---- a moving picture ----
  await step("a GIF that moves plays behind the game face, as fast as its file says", async () => {
    // five pictures, each for 0.4 s: a round takes two seconds
    settle("pic/dial", { picture: file("moves.gif", gif(160, 120, 5, 40)), motion: "yes", adjust: "off" });
    // 160 x 120 fills 240 x 240 at 320 x 240: 40 cut off each side
    await sits("pic/dial", { kind: "png", fitted: true, x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "a GIF");
    assert.match(images["pic/dial"], />100</, "the game's value is drawn over it");
    const changes = (await watch("pic/dial", 3300)).slice(1); // the first is what was already there
    assert.ok(changes.length >= 6, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 5, `each picture in its turn: ${JSON.stringify(changes)}`);
    const round = changes[5][0] - changes[0][0];
    assert.ok(Math.abs(round - 2000) <= 120, `a round takes two seconds (${round} ms): ${JSON.stringify(changes)}`);
  });
  await step("a GIF of six pictures in 0.72 s shows all six in that time", async () => {
    // each for 0.12 s: off the dial's own looks, so it has a clock of its own
    settle("pic/dial", { picture: file("six.gif", gif(120, 120, 6, 12)) });
    await sits("pic/dial", { fitted: true, x: 0, y: 0, width: 240, height: 240 }, "a short GIF");
    const changes = (await watch("pic/dial", 2600)).slice(1);
    assert.ok(changes.length >= 13, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 6, `each picture in its turn: ${JSON.stringify(changes)}`);
    // two rounds, to tell 0.72 s from 0.8
    const rounds = changes[12][0] - changes[0][0];
    assert.ok(Math.abs(rounds - 1440) <= 70, `two rounds take 1.44 s (${rounds} ms): ${JSON.stringify(changes)}`);
  });
  await step("a GIF faster than ten pictures a second keeps its pace: pictures are left out", async () => {
    // twelve pictures in 0.6 s; the dial shows six in that time: every second one
    settle("pic/dial", { picture: file("fast.gif", gif(120, 120, 12, 5)) });
    await until(() => shownOf("pic/dial") % 2 === 0 && shownOf("pic/dial") > 5, "the quick GIF", 3000);
    const from = sentAt["pic/dial"].length;
    const changes = (await watch("pic/dial", 2100)).slice(1);
    assert.ok(changes.length >= 13, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 2) % 12, `every second picture: ${JSON.stringify(changes)}`);
    const rounds = changes[12][0] - changes[0][0];
    assert.ok(Math.abs(rounds - 1200) <= 70, `two rounds take 1.2 s (${rounds} ms): ${JSON.stringify(changes)}`);
    assert.ok(tenAtMost(sentAt["pic/dial"].slice(from)), "ten pictures a second at most");
  });
  await step("with motion off a GIF stands still at its first picture: one picture, nothing more sent", async () => {
    // the game has logged 10 ms frames for some seconds: its value stays
    settle("pic/dial", { picture: join(scratch, "moves.gif"), motion: "no" });
    await until(() => shownOf("pic/dial") === 0 && sitsNow("pic/dial", { width: 320 }) && images["pic/dial"].includes(">100<"), "the first picture, with 100 FPS over it", 4000);
    const count = sentTo["pic/dial"].length;
    assert.deepEqual((await watch("pic/dial", 1500)).slice(1), [], "nothing moves");
    assert.equal(sentTo["pic/dial"].length, count, "nothing more is sent while the game's value stays");
  });
  await step("over a playing GIF the game's value changes within about a second, the pictures go on, ten a second at most", async () => {
    settle("pic/dial", { picture: join(scratch, "fast.gif"), motion: "yes" });
    await until(() => shownOf("pic/dial") > 0 && images["pic/dial"].includes(">100<"), "the quick GIF with 100 FPS over it", 4000);
    const [from, began, seen] = [sentAt["pic/dial"].length, Date.now(), []];
    watched["pic/dial"] = (svg) => seen.push([Date.now() - began, shownOf("pic/dial"), svg.match(/>(\d+)<\/text>/)?.[1]]);
    game.frametime = 8;
    await until(() => seen.some(([, , v]) => v === "125"), () => `125 FPS over the GIF; it showed ${JSON.stringify(seen.map(([, , v]) => v))}`, 4000);
    await sleep(500);
    delete watched["pic/dial"];
    const changed = seen.find(([, , v]) => v !== "100");
    // the log's newest second is read once a second: its first rows of 8 ms show within that
    assert.ok(changed && changed[0] <= 1500, `the value changed within about a second: ${JSON.stringify(seen.map(([t, , v]) => [t, v]))}`);
    // and the pictures kept coming in their turn meanwhile, the value drawn over the next of them
    assert.ok(seen.length >= 15 && seen.every(([, at], i) => !i || at === (seen[i - 1][1] + 2) % 12), `every second picture, in its turn: ${JSON.stringify(seen.map(([t, at]) => [t, at]))}`);
    const times = sentAt["pic/dial"].slice(from);
    assert.ok(tenAtMost(times), `ten pictures a second at most: ${JSON.stringify(times.map((t) => t - began))}`);
    // the clock's ring of seconds over it adds no picture either
    settle("pic/dial", { face: "clock" });
    await until(() => /\d\d:\d\d/.test(images["pic/dial"]) && shownOf("pic/dial") >= 0, "the clock over the GIF");
    const [clockFrom, clockSent] = [sentAt["pic/dial"].length, sentTo["pic/dial"].length];
    await sleep(1600);
    const sent = sentTo["pic/dial"].slice(clockSent).filter(([kind]) => kind === "image");
    assert.ok(sent.length >= 12 && tenAtMost(sentAt["pic/dial"].slice(clockFrom)), `ten pictures a second at most over the clock: ${sent.length} in 1.6 s`);
    const rings = new Set(sent.map(([, svg]) => svg.match(/<path d="M120 7 A113[^"]*"/)?.[0] ?? "none"));
    assert.ok(rings.size >= 2, "the clock's ring of seconds moves meanwhile");
    game.frametime = 10;
    settle("pic/dial", { face: "stat" });
  });
  await step("a moving picture stands still while it is zoomed, then moves on where it was put", async () => {
    settle("pic/dial", { picture: join(scratch, "moves.gif"), motion: "yes", adjust: "zoom" });
    // what the dial showed before the change does not count: the GIF is read again first, and a
    // turn before it is there is answered with "No picture to adjust"
    await until(() => !appearing["pic/dial"], "the dial to take its new settings", 3000);
    delete images["pic/dial"];
    await until(() => shownOf("pic/dial") > 0, "the GIF to move again", 5000);
    turn("pic/dial", 4);
    await shows("pic/dial", "zoomed", "Zoom 120%");
    // 320 x 240 at 120 %, not darkened, and the first picture
    await sits("pic/dial", { x: -72, y: -24, width: 384, height: 288, dark: 0 }, "zoomed by four ticks");
    assert.equal(shownOf("pic/dial"), 0, "the first picture while it is set up");
    await until(() => shownOf("pic/dial") > 0 && sitsNow("pic/dial", { x: -72, y: -24, width: 384, height: 288, dark: 0.5 }), () => `the zoomed GIF to move behind the game face; the dial has ${JSON.stringify(behind("pic/dial"))}`, 6000);
    const changes = (await watch("pic/dial", 1300)).slice(1);
    assert.ok(changes.length >= 2 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 5), `each picture in its turn: ${JSON.stringify(changes)}`);
    assert.ok(sitsNow("pic/dial", { width: 384 }), "still zoomed");
    assert.match(images["pic/dial"], />100</, "the game's value over it");
    settle("pic/dial", { adjust: "off", motion: "no" });
  });
  if (!FFMPEG) console.log("SKIPPED: the steps that play a video (there is no ffmpeg here)");
  else {
    await step("an MP4 video plays behind the game face: ten pictures a second, round and round", async () => {
      // eight pictures, ten a second: a round takes 0.8 s
      const mp4 = video("moves.mp4", 160, 120, 8, 10, H264);
      // what is behind the face from now on: [its kind, how wide the whole picture sits]
      const kinds = [];
      watched["pic/dial"] = () => {
        const now = behind("pic/dial");
        if (now && (now.kind !== kinds.at(-1)?.[0] || Math.round(now.width) !== kinds.at(-1)?.[1])) kinds.push([now.kind, Math.round(now.width)]);
      };
      settle("pic/dial", { picture: mp4, motion: "yes", adjust: "off" });
      // 160 x 120 fills 240 x 240 at 320 x 240, as a picture of that shape does; ffmpeg cut the squares, as JPEG files
      await sits("pic/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "a video");
      delete watched["pic/dial"];
      // its first picture came first, cut here as a still picture is, while ffmpeg was cutting the squares
      assert.deepEqual(kinds.slice(-2), [["png", 320], ["jpeg", 320]], `what the dial showed on the way: ${JSON.stringify(kinds)}`);
      assert.match(images["pic/dial"], />100</, "the game's value is drawn over it");
      const from = sentAt["pic/dial"].length;
      const changes = (await watch("pic/dial", 2300)).slice(1); // the first is what was already there
      assert.ok(changes.length >= 17, `the picture changes: ${JSON.stringify(changes)}`);
      for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 8, `each picture in its turn: ${JSON.stringify(changes)}`);
      const rounds = changes[16][0] - changes[0][0];
      assert.ok(Math.abs(rounds - 1600) <= 70, `two rounds take 1.6 s (${rounds} ms): ${JSON.stringify(changes)}`);
      assert.ok(tenAtMost(sentAt["pic/dial"].slice(from)), "ten pictures a second at most");
    });
    await step("a WebM plays too; of a video with thirty pictures a second every third is shown; a video may be a big file", async () => {
      settle("pic/dial", { picture: video("moves.webm", 160, 120, 6, 10, VP8) });
      await sits("pic/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240 }, "a WebM");
      let changes = (await watch("pic/dial", 1500)).slice(1);
      assert.ok(changes.length >= 10 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 6), `each picture in its turn: ${JSON.stringify(changes)}`);
      // twelve pictures in 0.4 s: the dial shows four in that time
      settle("pic/dial", { picture: video("fast.webm", 120, 120, 12, 30, VP9) });
      await until(() => sitsNow("pic/dial", { kind: "jpeg", width: 240 }) && shownOf("pic/dial") > 2, "the quick video", 5000);
      changes = (await watch("pic/dial", 1500)).slice(1);
      assert.ok(changes.length >= 9 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 3) % 12), `every third picture: ${JSON.stringify(changes)}`);
      const rounds = changes[8][0] - changes[0][0];
      assert.ok(Math.abs(rounds - 800) <= 70, `two rounds take 0.8 s (${rounds} ms): ${JSON.stringify(changes)}`);
      // 26 MB, more than a picture may be: the same video with nothing after it (an MP4 "free" part)
      const padding = Buffer.alloc(26 * 1024 * 1024);
      padding.writeUInt32BE(padding.length, 0);
      padding.write("free", 4, "latin1");
      settle("pic/dial", { picture: file("big.mp4", Buffer.concat([readFileSync(join(scratch, "moves.mp4")), padding])) });
      await sits("pic/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240 }, "a big video");
      await until(() => shownOf("pic/dial") > 0, "the big video to move", 3000);
    });
    await step("with motion off a video stands still at its first picture; zoomed, it moves on where it was put", async () => {
      settle("pic/dial", { picture: join(scratch, "moves.mp4"), motion: "no" });
      await until(() => shownOf("pic/dial") === 0 && sitsNow("pic/dial", { kind: "jpeg", width: 320 }), "the first picture", 3000);
      assert.deepEqual((await watch("pic/dial", 900)).slice(1), [], "nothing moves");
      settle("pic/dial", { motion: "yes", adjust: "zoom" });
      await until(() => shownOf("pic/dial") > 0, "the video to move again", 3000);
      turn("pic/dial", 4);
      await shows("pic/dial", "zoomed", "Zoom 120%");
      // 320 x 240 at 120 %, not darkened, and the first picture: cut here, out of what ffmpeg gave of it
      await sits("pic/dial", { kind: "png", x: -72, y: -24, width: 384, height: 288, dark: 0 }, "zoomed by four ticks");
      assert.equal(shownOf("pic/dial"), 0, "the first picture while it is set up");
      await until(() => shownOf("pic/dial") > 0 && sitsNow("pic/dial", { kind: "jpeg", x: -72, y: -24, width: 384, height: 288, dark: 0.5 }), () => `the zoomed video to move behind the game face; the dial has ${JSON.stringify(behind("pic/dial"))}`, 6000);
      const changes = (await watch("pic/dial", 1300)).slice(1);
      assert.ok(changes.length >= 8 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 8), `each picture in its turn: ${JSON.stringify(changes)}`);
      assert.ok(sitsNow("pic/dial", { width: 384 }), "still zoomed");
      settle("pic/dial", { adjust: "off", motion: "no" });
    });
    await step("a video: its colours are right, a long one is cut at 20 s, one picture is a still, one on its side stands upright", async () => {
      const videos = require("../video.js");
      const load = async (path, framing) => videos.load(path, await videos.formatOf(path), framing);
      const ffmpeg = (args, input) => {
        const ran = spawnSync("ffmpeg", ["-v", "error", ...args], { input, maxBuffer: 1 << 28 });
        assert.equal(ran.status, 0, `ffmpeg ${args.join(" ")}: ${ran.stderr}`);
        return ran.stdout;
      };
      const near = (got, want, by, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= by), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
      // what kind of file it is, by its first bytes
      assert.deepEqual([await videos.formatOf(join(scratch, "moves.mp4")), await videos.formatOf(join(scratch, "moves.webm")), await videos.formatOf(join(scratch, "moves.gif"))], ["mov", "matroska", null]);
      // a phone's HEIC photo starts as an MP4 does: it is no video
      const starts = (kind) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(kind), Buffer.alloc(16)]);
      assert.deepEqual([videos.format(starts("ftypheic")), videos.format(starts("ftypavif")), videos.format(starts("ftypmp42")), videos.format(starts("ftypqt  ")), videos.format(Buffer.alloc(3))], [null, null, "mov", "mov", null]);

      // strong colours, stored as HD video stores them (BT.709): read as SD video (BT.601), red and green would be up to 30 off
      const bright = await load(video("bright.mp4", 160, 120, 3, 10, H264, { blue: (i) => 30 + 90 * i }));
      assert.deepEqual([bright.pixels.width, bright.pixels.height, bright.pixels.channels, bright.moving.frames.length, bright.moving.lasts, bright.moving.mime, bright.moving.cut], [160, 120, 3, 3, [100, 100, 100], "image/jpeg", false]);
      const first = (x, y) => [...bright.pixels.data.subarray((y * 160 + x) * 3, (y * 160 + x) * 3 + 3)];
      for (const [x, y] of [[5, 4], [154, 4], [5, 116], [154, 116], [84, 64]]) near(first(x, y), [stepped(x, 160), stepped(y, 120), 30], 5, `the first picture's colour at ${x}, ${y}`);
      bright.moving.frames.forEach((frame, i) => {
        // the dial's square is the middle 120 of the 160 across, at twice the size
        const at = jpegPixelsOf(Buffer.from(frame, "base64"));
        for (const [x, y] of [[10, 8], [229, 8], [10, 232], [229, 232], [129, 128]]) near(at(x, y), [stepped(20 + x / 2, 160), stepped(y / 2, 120), 30 + 90 * i], 7, `the colour of square ${i} at ${x}, ${y}`);
      });
      // the squares as ffmpeg itself reads them back, not only as the plugin's own reader does
      const all = Buffer.concat(bright.moving.frames.map((f) => Buffer.from(f, "base64")));
      const back = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], all);
      assert.equal(back.length, 3 * 240 * 240 * 3, "three whole squares of 240 x 240");
      bright.moving.frames.forEach((frame, i) => {
        const one = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], Buffer.from(frame, "base64"));
        assert.ok(one.equals(back.subarray(i * 172800, (i + 1) * 172800)), `square ${i} is a whole JPEG file of its own`);
        const at = jpegPixelsOf(Buffer.from(frame, "base64"));
        for (const [x, y] of [[10, 8], [229, 8], [129, 128], [10, 232], [229, 232]]) near(at(x, y), [...one.subarray((y * 240 + x) * 3, (y * 240 + x) * 3 + 3)], 4, `square ${i} at ${x}, ${y}, read by both`);
      });
      assert.deepEqual(videos.jpegs(all).length, 3);
      assert.deepEqual([videos.jpegs(all.subarray(0, all.length - 5)).length, videos.jpegs(all, 2).length, videos.jpegs(Buffer.from("no pictures")).length], [2, 2, 0], "a file cut short, more than wanted, none");

      // 22 seconds: the first 20, in 200 pictures
      const long = await load(video("long.mp4", 32, 32, 220, 10, H264, { blue: (i) => i }));
      assert.deepEqual([long.moving.frames.length, long.moving.cut, long.moving.lasts.every((ms) => ms === 100)], [200, true, true], "the first 20 s of it");
      near([jpegPixelsOf(Buffer.from(long.moving.frames[199], "base64"))(120, 120)[2]], [199], 6, "the last of them is the video's 200th picture");
      // one picture: a still
      const one = await load(video("one.mp4", 160, 120, 1, 10, H264));
      assert.deepEqual([one.pixels?.width, one.pixels?.height, one.moving, one.why], [160, 120, undefined, undefined], "one picture: a still");
      // a big one is kept no bigger than a picture is: its shorter side 960
      const big = await load(video("big.webm", 2560, 1440, 2, 10, VP8));
      assert.deepEqual([big.pixels.width, big.pixels.height, big.moving.frames.length], [1707, 960, 2], "2560 x 1440 is kept at 1707 x 960");
      // filmed with the phone upright: stored on its side with a note to show it turned; ffmpeg turns it
      ffmpeg(["-y", "-display_rotation", "90", "-i", join(scratch, "moves.mp4"), "-c", "copy", join(scratch, "turned.mp4")]);
      const turned = await load(join(scratch, "turned.mp4"));
      assert.deepEqual([turned.pixels.width, turned.pixels.height, turned.moving.frames.length], [120, 160, 8], "160 x 120 turned a quarter is 120 x 160");
      const side = (x, y) => [...turned.pixels.data.subarray((y * 120 + x) * 3, (y * 120 + x) * 3 + 2)];
      // red grew from left to right and green from top to bottom: now one of them runs down the picture and the other across
      assert.ok(Math.abs(side(60, 155)[0] - side(60, 5)[0]) > 180 && Math.abs(side(115, 80)[1] - side(5, 80)[1]) > 180, `turned: ${JSON.stringify([side(60, 10), side(60, 150), side(10, 80), side(110, 80)])}`);
      // pixels twice as wide as high: 80 x 120 of them show as 160 x 120
      const wide = await load(video("wide.mp4", 80, 120, 2, 10, [...H264.slice(0, 1), `${H264[1]},setsar=2`, ...H264.slice(2)]));
      assert.deepEqual([wide.pixels.width, wide.pixels.height], [160, 120], "pixels that are not square");
      const across = jpegPixelsOf(Buffer.from(wide.moving.frames[0], "base64"));
      // each of its pixels is two of the dial's across (as a 160 x 120 picture's are) and two down
      near([across(9, 128)[0], across(229, 128)[0], across(129, 8)[1], across(129, 232)[1]], [stepped(20 + 9 / 2, 160), stepped(20 + 229 / 2, 160), stepped(4, 120), stepped(116, 120)], 7, "the dial shows the middle three quarters of it, as of any picture of that shape");
      // a name ffmpeg could take for something else than a file
      const odd = await load(file("-i odd %03d: 'name' \"x\".mp4", readFileSync(join(scratch, "moves.mp4"))));
      assert.equal(odd.moving?.frames.length, 8, `a file with an odd name: ${JSON.stringify([odd.why, odd.note])}`);
      // zoomed in all the way and moved as far right as it goes, which shows its left end: 30 of
      // its pixels each way, at eight times the size, from 0 across and 45 down; and as far left
      for (const [x, from] of [[100, 0], [-100, 130]]) {
        const zoomed = jpegPixelsOf(Buffer.from((await load(join(scratch, "bright.mp4"), { zoom: 4, x, y: 0 })).moving.frames[0], "base64"));
        near([zoomed(20, 124)[0], zoomed(220, 124)[0], zoomed(124, 20)[1], zoomed(124, 220)[1]], [stepped(from + 20 / 8, 160), stepped(from + 220 / 8, 160), stepped(45 + 20 / 8, 120), stepped(45 + 220 / 8, 120)], 7, `zoomed and moved to ${x}`);
      }

      // a WebM that breaks off: the pictures that are whole play; an MP4 that does is not read at all (what says how to read it is at its end)
      const whole = readFileSync(join(scratch, "moves.webm"));
      const short = await load(file("short.webm", whole.subarray(0, Math.round(whole.length * 0.6))));
      assert.ok(short.moving?.frames.length >= 2 && short.moving.frames.length < 6, `a WebM cut short: ${JSON.stringify([short.why, short.note, short.moving?.frames.length])}`);
      const mp4 = readFileSync(join(scratch, "moves.mp4"));
      const broken = await load(file("short.mp4", mp4.subarray(0, Math.round(mp4.length * 0.6))));
      assert.deepEqual([broken.why, broken.pixels, typeof broken.note], ["is a video ffmpeg can't read", undefined, "string"], "an MP4 cut short");
      assert.ok(!broken.note.includes(scratch), `the note names no file: ${broken.note}`);

      // on a computer without ffmpeg, and with one that never ends: said, and nothing is left running
      const elsewhere = (path, limits) => {
        const script = `const v = require(${JSON.stringify(join(root, "video.js"))}); Object.assign(v.limits, ${JSON.stringify(limits)}); v.load(${JSON.stringify(join(scratch, "moves.mp4"))}, "mov").then((got) => console.log(JSON.stringify({ ...got, pixels: got.pixels && [got.pixels.width, got.pixels.height] })));`;
        const ran = spawnSync(process.execPath, ["-e", script], { env: { PATH: path }, encoding: "utf8" });
        assert.equal(ran.status, 0, ran.stderr);
        return JSON.parse(ran.stdout);
      };
      const none = mkdtempSync(join(tmpdir(), "mangohud-none-"));
      assert.deepEqual(elsewhere(none, {}), { why: "is a video; ffmpeg is needed to play it", note: "missing" });
      writeFileSync(join(none, "ffmpeg"), `#!/bin/sh\necho $$ > ${JSON.stringify(join(none, "pid"))}\nexec sleep 60\n`, { mode: 0o755 });
      const began = Date.now();
      assert.deepEqual(elsewhere(`${none}:/usr/bin:/bin`, { first: 400, squares: 400 }), { why: "took too long to read", note: "slow" });
      assert.ok(Date.now() - began < 3000, "it was not waited for");
      assert.ok(ended(readFileSync(join(none, "pid"), "utf8").trim()), "the ffmpeg that took too long was stopped");
      // one that gives the first picture and then never ends: the video stands still, and why is said
      writeFileSync(join(none, "ffmpeg"), `#!/bin/sh\ncase "$*" in *mjpeg*) echo $$ > ${JSON.stringify(join(none, "pid"))}; exec sleep 60;; esac\nPATH=/usr/bin:/bin exec ffmpeg "$@"\n`, { mode: 0o755 });
      assert.deepEqual(elsewhere(`${none}:/usr/bin:/bin`, { squares: 400 }), { pixels: [160, 120], note: "it stands still: slow", remark: "is a video that took too long to read: it stands still" });
      assert.ok(ended(readFileSync(join(none, "pid"), "utf8").trim()), "that ffmpeg was stopped too");
      rmSync(none, { recursive: true, force: true });
    });
    await step("a video too heavy to read in time stands still at its first picture, and the dial says why", () => later.slow);
    await step("a file that only starts like a video is said, and not shown", async () => {
      settle("pic/dial", { picture: file("not.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(4000, 7)])), motion: "yes" });
      await shows("pic/dial", "no video", "The picture is a video", "ffmpeg can", "read");
      await until(() => behind("pic/dial") === null, "no picture behind the game face");
    });
  }
  await step("a GIF: one picture is a still, see-through parts stay, a long one is cut at 20 s, a broken one is said", async () => {
    const pictures = require("../picture.js");
    const kind = (data) => Buffer.from(data, "base64")[25]; // a PNG's kind of pixels: 2 is RGB, 6 is RGBA
    const one = await pictures.load(gif(160, 120, 1, 10));
    assert.deepEqual([one.pixels?.width, one.pixels?.height, one.pixels?.channels, one.moving], [160, 120, 3, undefined], "one picture: a still");
    const two = await pictures.load(gif(160, 120, 2, 50));
    assert.deepEqual([two.moving.frames.length, two.moving.lasts, kind(two.moving.frames[0])], [2, [500, 500], 2], "two pictures, half a second each");
    const clear = await pictures.load(gif(120, 120, 2, 50, { clear: true }));
    assert.deepEqual([clear.pixels.channels, kind(clear.moving.frames[0])], [4, 6], "see-through parts are kept");
    // zoomed in all the way, the dial shows the middle of the picture: nothing see-through there
    assert.equal(kind((await pictures.load(gif(120, 120, 2, 50, { clear: true }), { zoom: 4, x: 0, y: 0 })).moving.frames[0]), 2);
    const long = pictures.paced(Array(300).fill(100)); // half a minute
    assert.deepEqual([long.shown.length, long.shown.at(-1), long.lasts.at(-1), long.cut], [200, 199, 100, true], "the first 20 s of it");
    assert.deepEqual(pictures.paced(Array(6).fill(120)), { shown: [0, 1, 2, 3, 4, 5], lasts: Array(6).fill(120), cut: false }, "0.12 s each: all of them, as long as the file says");
    // 25 a second: every third, 0.12 s each; the last stays until the round's end, which keeps its second
    assert.deepEqual(pictures.paced(Array(25).fill(40)), { shown: [0, 3, 6, 9, 12, 15, 18, 21], lasts: [120, 120, 120, 120, 120, 120, 120, 160], cut: false });
    // a picture that stays long is not left out for one that flashes by just before it
    assert.deepEqual(pictures.paced([500, 20, 20, 20, 500, 30]), { shown: [0, 1, 4], lasts: [500, 100, 490], cut: false });
    assert.deepEqual(pictures.paced([20, 20]), { shown: [0, 1], lasts: [100, 100], cut: false }, "two pictures quicker than the dial still take turns");
    // the file ends inside its third picture: the two that are whole play
    const whole = gif(160, 120, 3, 50);
    const short = await pictures.load(whole.subarray(0, whole.length - 2000));
    assert.equal(short.moving?.frames.length, 2, "a GIF cut short plays the pictures that are whole");
    // inside its first picture: what there is of it, as a still; before any pixels: nothing to show
    const part = await pictures.load(whole.subarray(0, 900));
    assert.deepEqual([part.why, part.pixels?.width, part.moving], [undefined, 160, undefined], "a GIF cut short inside its first picture");
    assert.match((await pictures.load(whole.subarray(0, 400))).why, /can't be read \(no picture in it\)/);
    assert.match((await pictures.load(Buffer.concat([Buffer.from("GIF89a"), Buffer.from([0xa0, 0x0f, 0xb8, 0x0b, 0, 0, 0])]))).why, /too many pixels \(4000 x 3000\)/);
    // on the dial: said, and not shown
    settle("pic/dial", { picture: file("broken.gif", whole.subarray(0, 400)) });
    await shows("pic/dial", "a broken GIF", "The picture can", "read (no picture in it)");
  });
  await step("without ffmpeg a video is said to need it on the dial, and the game face goes on without a picture", () => later.bare);
  await step("a dial with a playing picture that leaves the screen: nothing more is sent, no ffmpeg and no reader thread is left", async () => {
    settle("pic/dial", { picture: join(scratch, "fast.gif"), motion: "yes", face: "stat" });
    await until(() => shownOf("pic/dial") > 0, "the GIF to play", 4000);
    const changes = (await watch("pic/dial", 600)).slice(1);
    assert.ok(changes.length >= 3, `the GIF plays: ${JSON.stringify(changes)}`);
    gone("pic/dial");
    const count = sentTo["pic/dial"].length;
    await sleep(1500);
    assert.equal(sentTo["pic/dial"].length, count, "nothing more is sent to it");
    assert.deepEqual(programsOf(plugin.pid).filter(([, name]) => name !== "python3"), [], "no ffmpeg runs");
    assert.equal(threadsNamed("node"), quietThreads, "no picture is being read");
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
  await step("with phone notifications off, as they are unless turned on, nothing was asked of KDE Connect", () => {
    // busctl ran only to play or pause the media player; a watch on the bus would be here too,
    // as setpriv runs this busctl
    const calls = readFileSync(busctlLog, "utf8").trim().split("\n");
    assert.deepEqual(calls.filter((c) => !/ org\.freedesktop\.DBus ListNames$| PlaybackStatus$| PlayPause$/.test(c)), [], "busctl ran for nothing else");
    assert.ok(!calls.some((c) => /kdeconnect|monitor/.test(c)), "no call to KDE Connect, no watch on the bus");
    assert.deepEqual(programsOf(plugin.pid).filter(([, name]) => name === "busctl" || name === "setpriv"), [], "no busctl runs");
    assert.ok(!logs_.some((l) => /KDE Connect|phone/i.test(l)), "nothing said of KDE Connect or a phone");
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
      // what became of a picture read before the log was on is said now, without its path
      assert.match(log(), /background picture, read earlier: kept at \d+x\d+/);
      assert.match(log(), / memory: .*; a moving picture is not playing; the plugin has run for /);
      assert.ok(!log().includes(scratch), "no pictures' paths");
      unlinkSync(join(scratch, "debug.txt"));
      await until(() => log().includes("debug log switched off"), "the debug log to stop", 5000);
      const written = log();
      press("keys.0");
      await sleep(400);
      assert.equal(log(), written, "nothing more is written");
    });
  }
  if (FFMPEG) {
    await step("when HubDeck closes, the plugin ends, an ffmpeg at work for it too, and a picture's place just set is saved", async () => {
      const clip = file("last-slow.mp4", readFileSync(join(scratch, "moves.mp4")));
      appear("pic/dial", "dial", { folder: logs, picture: clip, motion: "yes", adjust: "zoom" });
      // the bench's ffmpeg never ends cutting the squares of this video: it runs while the first picture shows
      await sits("pic/dial", { kind: "png", width: 320 }, "the video's first picture");
      await until(() => programsOf(plugin.pid).some(([, name]) => name === "sleep"), "the ffmpeg cutting the squares");
      const [pid] = programsOf(plugin.pid).find(([, name]) => name === "sleep");
      turn("pic/dial", 2);
      socket.close();
      await until(() => plugin.exitCode !== null, "the plugin to end", 3000);
      assert.equal(plugin.exitCode, 0);
      assert.ok(ended(pid), "the ffmpeg at work was stopped with the plugin");
      assert.equal(JSON.parse(readFileSync(join(scratch, "pictures.json"), "utf8"))[clip]?.zoom, 110, "the zoom just set was saved");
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
