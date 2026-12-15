// Drawing the round dial screen (240 x 240): the clock, weather, game value and phone faces, a
// message, a call, the place picker, and a value ring while something is turned. Pure functions:
// data in, an SVG data URI out.
// The clock, phone and game faces can have a picture behind them: it goes into the SVG as a file
// (HubDeck's renderer, resvg, draws a picture held inside a plugin's SVG), either the square the
// dial shows, cut out by the plugin, or a whole file as it is, which HubDeck then fits.
//
// HubDeck draws a plugin's picture with its own font, IBM Plex Sans SemiBold, unless the picture
// names another the computer has. metrics.js has the letter widths of the fonts the dial offers,
// so text is fitted to the round screen by measuring, not by guessing.
// The weather scene follows HubDeck's own (weather_dial_svg in its engine/render.rs): the same
// skies, layout and words.

"use strict";

const metrics = require("./metrics.js");

const SIZE = 240;
const C = SIZE / 2;
/**
 * The fonts the dial offers: HubDeck's own and the ones a Linux desktop has from the start (Fedora
 * and most others ship Noto and Liberation). Each is a list: the first one the computer has is
 * drawn, and HubDeck's own, which is always there, ends it. After a Liberation font comes the
 * font with the same letter widths that other systems have in its place.
 */
const FAMILIES = {
  plex: "IBM Plex Sans",
  "noto-sans": "Noto Sans, IBM Plex Sans",
  "liberation-sans": "Liberation Sans, Arimo, IBM Plex Sans",
  "noto-serif": "Noto Serif, IBM Plex Sans",
  "liberation-serif": "Liberation Serif, Tinos, IBM Plex Sans",
  "noto-mono": "Noto Sans Mono, IBM Plex Sans",
  "liberation-mono": "Liberation Mono, Cousine, IBM Plex Sans",
};
let font = "plex";

/** Draw what follows in this font (a key of FAMILIES; HubDeck's own for anything else). */
function use(key) {
  font = Object.hasOwn(FAMILIES, key) ? key : "plex";
}

const width = (s, px) => metrics.width(s, px, font);

/** How strong the dial's colour is, from the lightest to the darkest. */
const INTENSITIES = ["pastel", "light", "vivid", "bold", "deep"];
/** The colours the dial offers for its ring, badge and highlights, each at every intensity. */
const COLORS = {
  purple: ["#c4b5fd", "#a78bfa", "#8b5cf6", "#7c3aed", "#6d28d9"],
  blue: ["#93c5fd", "#60a5fa", "#3b82f6", "#2563eb", "#1d4ed8"],
  teal: ["#5eead4", "#2dd4bf", "#14b8a6", "#0d9488", "#0f766e"],
  green: ["#86efac", "#34d399", "#10b981", "#059669", "#047857"],
  amber: ["#fcd34d", "#fbbf24", "#f59e0b", "#d97706", "#b45309"],
  orange: ["#fdba74", "#fb923c", "#ff6a00", "#ea580c", "#c2410c"],
  red: ["#fca5a5", "#f87171", "#ef4444", "#dc2626", "#b91c1c"],
  pink: ["#f9a8d4", "#f472b6", "#ec4899", "#db2777", "#be185d"],
  white: ["#f2f0f7", "#f2f0f7", "#f2f0f7", "#f2f0f7", "#f2f0f7"],
};
/**
 * The backgrounds the dial offers, all dark so the light text reads on each: the gradient's top
 * and bottom, an empty ring's track and its fainter kind, and the quieter text.
 */
const BACKGROUNDS = {
  purple: { top: "#1d1a2b", bottom: "#0d0b13", track: "#3a3646", faint: "#2a2735", muted: "#a8a4b5" },
  black: { top: "#0a0a0a", bottom: "#000000", track: "#333333", faint: "#222222", muted: "#a3a3a3" },
  graphite: { top: "#26272b", bottom: "#121316", track: "#43454c", faint: "#303238", muted: "#a9abb3" },
  navy: { top: "#14213d", bottom: "#0a1020", track: "#2f3d5c", faint: "#212c47", muted: "#a3aec4" },
  forest: { top: "#12291f", bottom: "#08130e", track: "#2f4a3d", faint: "#20352b", muted: "#a3b8ad" },
  wine: { top: "#2b1420", bottom: "#140a10", track: "#4a2f3b", faint: "#36202b", muted: "#bba6b0" },
};
const INK = "#14121a";
// the dial's colour, the letters on a badge of that colour, and the colour for small words
let [ACCENT, ACCENT_ON, ACCENT_WORDS] = [COLORS.purple[0], INK, COLORS.purple[0]];
// red is the dial's colour: a low charge can't be told by a red ring
let RED_DIAL = false;
let { top: BG_TOP, bottom: BG_BOTTOM, track: TRACK, faint: TRACK_FAINT, muted: MUTED } = BACKGROUNDS.purple;
/** How much the background picture is darkened (0 to 1), so the face's words read on it. */
const DARKEN = { none: 0, light: 0.3, medium: 0.5, strong: 0.7 };
// the picture behind the clock, phone and game faces, if any ({ id, mime, data, width, height, fitted,
// zoom, x, y }), and how much it is darkened
let PICTURE = null;
let DARK = DARKEN.medium;

/** How bright a colour ("#rrggbb") is, 0 to 1, and how far apart two are, 1 to 21 (as WCAG counts). */
function brightness(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [light, dark] = [brightness(a), brightness(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/**
 * Draw what follows as this dial's settings ask: its font, colour, intensity and background.
 * Anything unknown is the dial's own look. `picture`: the file picked as the background of the
 * clock, phone and game faces, as picture.js read it, with how it was zoomed and moved.
 */
function look(settings, picture = null) {
  use(settings?.font);
  PICTURE = picture;
  DARK = Object.hasOwn(DARKEN, settings?.darken) ? DARKEN[settings.darken] : DARKEN.medium;
  const tones = Object.hasOwn(COLORS, settings?.color) ? COLORS[settings.color] : COLORS.purple;
  const level = Math.max(0, INTENSITIES.indexOf(settings?.intensity));
  ({ top: BG_TOP, bottom: BG_BOTTOM, track: TRACK, faint: TRACK_FAINT, muted: MUTED } = Object.hasOwn(BACKGROUNDS, settings?.background) ? BACKGROUNDS[settings.background] : BACKGROUNDS.purple);
  ACCENT = tones[level];
  // white letters on a badge too dark for the dark ones
  ACCENT_ON = contrast(ACCENT, "#ffffff") > contrast(ACCENT, INK) ? "#ffffff" : INK;
  // small words in a colour too dim to read on this background take the nearest lighter one
  ACCENT_WORDS = tones.slice(0, level + 1).findLast((tone) => contrast(tone, BG_TOP) >= 4.5) ?? tones[0];
  RED_DIAL = tones === COLORS.red;
}
const FG = "#f2f0f7";
const GOOD = "#86efac";
const BAD = "#f87171";

// ---------- text ----------

/** Text as XML can carry it: whole characters only, no control characters, single spaces. */
function clean(s) {
  return String(s ?? "")
    .toWellFormed()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f￾￿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const esc = (s) => clean(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/** Width of the round screen for a line with its baseline at y, less a margin on each side. */
function room(y, px, margin = 12) {
  const half = (at) => Math.sqrt(Math.max(0, C * C - (at - C) ** 2));
  // the narrower of the line's top and bottom edge
  return Math.max(0, 2 * Math.min(half(y - px * 0.74), half(y + px * 0.22)) - 2 * margin);
}

/** s cut with "…" to at most max wide at size px. */
function cut(s, px, max) {
  s = clean(s);
  if (width(s, px) <= max) return s;
  const letters = [...s];
  while (letters.length > 1 && width(letters.join("").trimEnd() + "…", px) > max) letters.pop();
  return letters.join("").trimEnd() + "…";
}

function text(x, y, px, color, s, { anchor = "middle", opacity } = {}) {
  const more = opacity === undefined ? "" : ` opacity="${opacity}"`;
  return `<text x="${x}" y="${y}" font-family="${FAMILIES[font]}" font-weight="600" font-size="${px}" fill="${color}" text-anchor="${anchor}"${more}>${esc(s)}</text>`;
}

/** One centred line: made smaller down to min to fit the screen at its height, then cut. */
function line(y, px, color, s, { min = px, margin = 12, max } = {}) {
  s = clean(s);
  if (!s) return "";
  const wide = (size) => Math.min(max ?? Infinity, room(y, size, margin));
  let size = px;
  const w = width(s, px);
  if (w > wide(px)) size = Math.max(min, Math.floor((px * wide(px)) / w));
  return text(C, y, size, color, cut(s, size, wide(size)));
}

/** s broken into at most `rows` lines from y down, each as wide as the screen is there. */
function wrap(s, y, px, rows, step = Math.round(px * 1.25), margin = 14) {
  const words = clean(s).split(" ").filter(Boolean);
  const out = [];
  for (let r = 0; r < rows && words.length; r++) {
    const ly = y + r * step;
    const max = room(ly, px, margin);
    let row = "";
    while (words.length && width(row ? `${row} ${words[0]}` : words[0], px) <= max) row += (row ? " " : "") + words.shift();
    if (!row) row = words.shift(); // one word wider than the line: cut below
    if (r === rows - 1 && words.length) row += " " + words.splice(0).join(" ");
    out.push({ y: ly, text: cut(row, px, max) });
  }
  return out;
}

function paragraph(s, y, px, color, rows, step, margin) {
  return wrap(s, y, px, rows, step, margin).map((l) => text(C, l.y, px, color, l.text)).join("");
}

// ---------- shapes ----------

const dataUri = (doc) => "data:image/svg+xml;base64," + Buffer.from(doc).toString("base64");
/** The last few faces drawn over a picture: the same face again is not put together again. */
const DRAWN = new Map();

/** `behind`: the background picture ([its markup, a short stand-in for it]), over the background. */
function svg(body, background, behind = null) {
  const bg = background ?? `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BG_TOP}"/><stop offset="1" stop-color="${BG_BOTTOM}"/></linearGradient></defs><rect width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>`;
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${bg}`;
  if (!behind) return dataUri(`${open}${body}</svg>`);
  // the picture is most of the document: the face is told apart without it
  const key = `${open}${behind[1]}${body}`;
  let uri = DRAWN.get(key);
  if (!uri) {
    uri = dataUri(`${open}${behind[0]}${body}</svg>`);
    if (DRAWN.size >= 4) DRAWN.delete(DRAWN.keys().next().value);
    DRAWN.set(key, uri);
  }
  return uri;
}

/**
 * Where a picture sits to fill the round screen: `zoom` 1 just fills it (the longer side is cut),
 * up to 4; `x` and `y` (-100..100) move it within the room it has, 0 is the middle, 100 as far
 * right or down as it goes. roomX and roomY: how far it can move in all, in pixels.
 */
function frame({ width, height, zoom = 1, x = 0, y = 0 }) {
  const scale = Math.max(SIZE / width, SIZE / height) * Math.min(4, Math.max(1, zoom));
  const [w, h] = [width * scale, height * scale];
  const [roomX, roomY] = [w - SIZE, h - SIZE];
  const share = (v) => Math.min(100, Math.max(-100, v)) / 100;
  return { x: (-roomX / 2) * (1 - share(x)), y: (-roomY / 2) * (1 - share(y)), width: w, height: h, roomX, roomY };
}

/** The background picture for svg(), darkened by `dark` (0..1); null when the dial has none. */
function backdrop(dark = DARK) {
  if (!PICTURE) return null;
  const f = frame(PICTURE);
  // `fitted`: the file is already the square the dial shows, cut out of a picture of that width and height
  const at = PICTURE.fitted ? `x="0" y="0" width="${SIZE}" height="${SIZE}"` : `x="${f.x.toFixed(2)}" y="${f.y.toFixed(2)}" width="${f.width.toFixed(2)}" height="${f.height.toFixed(2)}"`;
  const tint = dark > 0 ? `<rect width="${SIZE}" height="${SIZE}" fill="#000000" opacity="${dark}"/>` : "";
  return [`<image href="data:${PICTURE.mime};base64,${PICTURE.data}" ${at} preserveAspectRatio="none"/>${tint}`, `<image data-picture="${PICTURE.id}" ${at}/>${tint}`];
}

/** The quieter words: lighter over a picture, which is never as dark as the plain backgrounds. */
const quiet = () => (PICTURE ? "#dcd8e6" : MUTED);

/** "3 new" at the top of a face when messages are waiting. */
function badge(count) {
  if (!count) return "";
  const label = `${count} new`;
  const w = Math.round(width(label, 14)) + 22;
  return `<rect x="${C - w / 2}" y="16" width="${w}" height="24" rx="12" fill="${ACCENT}"/>` + text(C, 33, 14, ACCENT_ON, label);
}

/** A ring around the edge, filled to v (0..1). */
function ring(v, { color = ACCENT, r = 104, wide = 10, track = TRACK } = {}) {
  v = Math.min(1, Math.max(0, v));
  let out = track ? `<circle cx="${C}" cy="${C}" r="${r}" fill="none" stroke="${track}" stroke-width="${wide}"/>` : "";
  if (v >= 0.999) return out + `<circle cx="${C}" cy="${C}" r="${r}" fill="none" stroke="${color}" stroke-width="${wide}"/>`;
  if (v > 0.001) {
    const a = (v * 360 - 90) * (Math.PI / 180);
    const [ex, ey] = [C + r * Math.cos(a), C + r * Math.sin(a)];
    out += `<path d="M${C} ${C - r} A${r} ${r} 0 ${v > 0.5 ? 1 : 0} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}" fill="none" stroke="${color}" stroke-width="${wide}" stroke-linecap="round"/>`;
  }
  return out;
}

/** Which of `count` is shown: dots for a few, "8 of 23" for many. */
function position(index, count, y) {
  if (count < 2) return "";
  if (count > 7) return `<g data-at="${index + 1}/${count}">${text(C, y + 4, 12, MUTED, `${index + 1} of ${count}`)}</g>`;
  const x0 = C - ((count - 1) * 12) / 2;
  const dots = [...Array(count)].map((_, i) => `<circle cx="${x0 + i * 12}" cy="${y}" r="${i === index ? 4 : 3}" fill="${i === index ? ACCENT : TRACK}"/>`).join("");
  return `<g data-at="${index + 1}/${count}">${dots}</g>`;
}

// ---------- the clock ----------

/** `seconds`: draw the minute passing as a thin ring (the picture then changes every second). */
function clock(now, { waiting = 0, hour12, seconds = true } = {}) {
  const time = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12 });
  const date = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
  const edge = seconds ? ring(now.getSeconds() / 60, { r: 113, wide: 4, track: TRACK_FAINT }) : "";
  return svg(edge + badge(waiting) + line(140, 66, FG, time, { min: 40, margin: 22 }) + line(174, 17, quiet(), date, { min: 13, margin: 24 }), undefined, backdrop());
}

// ---------- the weather, as HubDeck draws its own ----------

/** A short word for a WMO weather code: HubDeck's words. */
function skyWord(code) {
  if (code === 0) return "Clear";
  if (code === 1) return "Fair";
  if (code === 2) return "Some sun";
  if (code === 3) return "Cloudy";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if ((code >= 61 && code <= 65) || (code >= 80 && code <= 82)) return "Rain";
  if (code === 66 || code === 67) return "Ice rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "Snow";
  if (code >= 95 && code <= 99) return "Storm";
  return "";
}

function skyKind(code) {
  if (code === 0 || code === 1) return "clear";
  if (code === 2) return "part";
  if (code === 3) return "cloud";
  if (code === 45 || code === 48) return "fog";
  if ((code >= 51 && code <= 57) || (code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 95 && code <= 99) return "storm";
  return "cloud";
}

const deg = (v) => `${Math.round(v)}°`;
// the line under the temperature: where it is, its smallest letters, its margin
const [UNDER_Y, UNDER_MIN, UNDER_MARGIN] = [206, 11, 10];

function dayName(date, i) {
  if (i === 0) return "Today";
  if (i === 1) return "Tomorrow";
  const d = new Date(`${date}T12:00:00`);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en", { weekday: "short" });
}

const f1 = (n) => n.toFixed(1);

/** "Warsaw · Some sun" for under the temperature: a place too long for the line is cut, not the sky. */
function placed(place, word) {
  if (!place || !word) return place || word;
  const max = room(UNDER_Y, UNDER_MIN, UNDER_MARGIN);
  if (width(`${place} · ${word}`, UNDER_MIN) <= max) return `${place} · ${word}`;
  return `${cut(place, UNDER_MIN, max - width(` · ${word}`, UNDER_MIN))} · ${word}`;
}

/**
 * The weather as a scene: the sky of the weather code, day or night, moving with t (seconds).
 * w: { place, current: { temperature, code, day }, hours: [[hh:mm, temperature, code]],
 * days: [[date, low, high, code]] }. view: { hour (0 = now), mode: 0 hours, 1 today, 2 tomorrow,
 * 3 three days }.
 */
function scene(w, view = { hour: 0, mode: 0 }, t = 0.4, { waiting = 0 } = {}) {
  const now = w.current;
  const days = w.days ?? [];
  const hours = w.hours ?? [];
  // three days: a quiet list, no scene
  if (view.mode === 3) {
    let body = "";
    days.slice(0, 3).forEach(([date, lo, hi, code], i) => {
      const y = 78 + i * 44;
      body += line(y, 19, "#ffffff", `${dayName(date, i)} ${deg(lo)} / ${deg(hi)}`, { min: 14 });
      body += line(y + 17, 12, "#9fb3d1", skyWord(code));
    });
    return svg(body + badge(waiting), `<rect width="${SIZE}" height="${SIZE}" fill="#121a2a"/>`);
  }
  let code = now.code;
  let temp = deg(now.temperature);
  let under = placed(w.place, skyWord(now.code));
  if (view.mode === 1 || view.mode === 2) {
    const day = days[view.mode - 1];
    if (day) [code, temp, under] = [day[3], deg(day[2]), `${dayName(day[0], view.mode - 1)} · ${deg(day[1])} / ${deg(day[2])}`];
  } else if (view.hour > 0 && hours[view.hour]) {
    const [hour, at, c] = hours[view.hour];
    [code, temp, under] = [c, deg(at), [hour, skyWord(c)].filter(Boolean).join(" · ")];
  }
  const night = !now.day && view.mode === 0 && view.hour === 0;
  const kind = skyKind(code);
  const [top, bottom] = night
    ? ["#0b1230", "#04060f"]
    : kind === "clear" || kind === "part"
      ? ["#2f6fb3", "#123056"]
      : kind === "storm"
        ? ["#2a2f45", "#0e1018"]
        : kind === "snow"
          ? ["#5a7192", "#26344a"]
          : ["#1f3b63", "#0f1726"];
  const sky = `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient></defs><rect width="${SIZE}" height="${SIZE}" fill="url(#sky)"/>`;
  let body = "";
  if (night) {
    for (let i = 0; i < 14; i++) {
      const [x, y] = [40 + ((i * 53) % 160), 40 + ((i * 37) % 90)];
      const o = 0.35 + 0.65 * (Math.sin(t * 1.7 + i * 1.3) * 0.5 + 0.5);
      body += `<circle cx="${x}" cy="${y}" r="1.6" fill="#fff" opacity="${o.toFixed(2)}"/>`;
    }
  }
  const sun = (x, y) => {
    if (night) return `<circle cx="${x}" cy="${y}" r="22" fill="#e8ecff"/><circle cx="${x + 10}" cy="${y - 6}" r="20" fill="${top}"/>`;
    let rays = `<g transform="rotate(${f1((t * 20) % 360)} ${x} ${y})" stroke="#ffd166" stroke-width="4" stroke-linecap="round">`;
    for (let k = 0; k < 8; k++) {
      const r = (k * Math.PI) / 4;
      rays += `<line x1="${f1(x + 30 * Math.cos(r))}" y1="${f1(y + 30 * Math.sin(r))}" x2="${f1(x + 40 * Math.cos(r))}" y2="${f1(y + 40 * Math.sin(r))}"/>`;
    }
    return rays + `</g><circle cx="${x}" cy="${y}" r="22" fill="#ffc35a"/>`;
  };
  const cloud = (dx, y, tone) =>
    `<g fill="${tone}" transform="translate(${f1(dx)} 0)"><ellipse cx="112" cy="${y}" rx="44" ry="24"/><ellipse cx="140" cy="${y - 8}" rx="30" ry="22"/><ellipse cx="90" cy="${y + 8}" rx="26" ry="16"/></g>`;
  const drift = Math.sin(t * 0.6) * 8;
  if (kind === "clear") body += sun(C, 84);
  else if (kind === "part") body += sun(96, 74) + cloud(14 + drift, 96, "#dfe6f1");
  else if (kind === "fog") {
    for (let i = 0; i < 4; i++) {
      const dx = Math.trunc(Math.sin(t * 0.5 + i) * 14);
      body += `<rect x="${45 + dx}" y="${64 + i * 20}" width="150" height="8" rx="4" fill="#cfd8e6" opacity="0.5"/>`;
    }
  } else {
    body += cloud(drift, 76, kind === "storm" ? "#8a93a8" : "#cfd8e6");
    if (kind === "rain" || kind === "storm") {
      // slower than HubDeck's own rain: the plugin sends a few pictures a second, not sixty
      for (let i = 0; i < 10; i++) {
        const x = 78 + ((i * 29) % 84);
        const y = 100 + ((t * 45 + i * 23) % 30);
        body += `<line x1="${x}" y1="${f1(y)}" x2="${x - 4}" y2="${f1(y + 11)}" stroke="#7fb3ff" stroke-width="3" stroke-linecap="round"/>`;
      }
    }
    if (kind === "snow") {
      for (let i = 0; i < 12; i++) {
        const x = 74 + ((i * 31) % 92) + Math.sin(t * 1.3 + i) * 5;
        const y = 102 + ((t * 14 + i * 19) % 36);
        body += `<circle cx="${f1(x)}" cy="${f1(y)}" r="3" fill="#ffffff"/>`;
      }
    }
    if (kind === "storm" && (t * 0.45) % 1 < 0.1) {
      body += `<rect width="${SIZE}" height="${SIZE}" fill="#ffffff" opacity="0.25"/><path d="M126 98 L112 126 L124 126 L114 152" fill="none" stroke="#ffe066" stroke-width="5" stroke-linejoin="round"/>`;
    }
  }
  // a little higher than HubDeck's own, where the round screen is wider: room for a long place
  body += text(C, 184, 40, "#ffffff", temp);
  body += line(UNDER_Y, 14, "#c7d3e6", under, { min: UNDER_MIN, margin: UNDER_MARGIN });
  return svg(body + badge(waiting), sky);
}

/** The weather face when there is no weather to draw: `why` says what to do, or it is loading. */
function weatherNote(why, { waiting = 0 } = {}) {
  if (!why) return svg(badge(waiting) + text(C, 132, 44, FG, "…") + line(166, 17, MUTED, "Weather"));
  return svg(badge(waiting) + line(92, 20, FG, "Weather") + paragraph(why, 120, 15, MUTED, 4, 20, 20));
}

/** Several places have the name typed: one of them, to turn through and pick with a press. */
function places(typed, hit, index, count) {
  let body = line(58, 14, ACCENT_WORDS, "Which place?");
  body += line(108, 30, FG, hit.name, { min: 18, margin: 16 });
  body += line(134, 15, MUTED, hit.detail || typed, { min: 12, margin: 14 });
  body += position(index, count, 160);
  body += line(190, 13, MUTED, "Turn to look");
  body += line(207, 13, MUTED, "Press to pick");
  return svg(body);
}

// ---------- the phone ----------

/** Signal bars 0..4. */
function bars(strength, x, y) {
  return [0, 1, 2, 3].map((i) => `<rect x="${x + i * 8}" y="${y - 5 - i * 4}" width="5" height="${5 + i * 4}" rx="1" fill="${i < strength ? FG : TRACK}"/>`).join("");
}

function status(s, { waiting = 0 } = {}) {
  if (!s?.connected) return svg(badge(waiting) + line(118, 22, FG, s?.name || "Phone", { min: 15 }) + line(146, 16, quiet(), "Not connected"), undefined, backdrop());
  const b = s.battery;
  const charge = b && b.charge >= 0 ? b.charge : null;
  const low = charge !== null && !b.charging && charge <= (s.low ?? 20);
  // a low charge turns the ring red; on a dial whose own colour is red it is said in words
  const said = low && RED_DIAL;
  const color = charge === null ? TRACK : b.charging ? GOOD : low && !said ? BAD : ACCENT;
  let body = ring(charge === null ? 0 : charge / 100, { color }) + badge(waiting);
  body += line(waiting ? 66 : 72, 15, quiet(), s.name, { min: 12, margin: 34 });
  body += text(C, 138, 50, FG, charge === null ? "?" : `${charge}%`);
  body += text(C, 162, 15, charge !== null && b.charging ? GOOD : said ? FG : quiet(), charge === null ? "Battery unknown" : b.charging ? "Charging" : said ? "Low battery" : "Battery");
  if (s.network) {
    const label = cut(s.network.type || "Signal", 14, 70);
    const lw = width(label, 14);
    const x = C - (lw + 6 + 29) / 2;
    body += text(x, 190, 14, FG, label, { anchor: "start" }) + bars(s.network.strength ?? 0, x + lw + 6, 191);
  }
  return svg(body, undefined, backdrop());
}

// ---------- a game's value, from MangoHud ----------

/**
 * One value of the game that MangoHud logs, laid out as the phone face is: s = { live, program,
 * text (the number, e.g. "144"), label (what it is, e.g. "FPS"), fill (0..1, how full the ring
 * is) }. `index` of `count`: which of the values turning goes through is shown, as dots. With no
 * game logging it says so, over the background picture as the phone face says "Not connected":
 * the face keeps its picture when a game starts or stops. `waiting`: the phone's messages
 * waiting, as a badge at the top, as on the phone face.
 */
function stat(s, { index = 0, count = 1, waiting = 0 } = {}) {
  if (!s?.live) return notice("No game logging", "", backdrop(), { waiting });
  let body = ring(Number.isFinite(s.fill) ? s.fill : 0) + badge(waiting);
  body += line(waiting ? 66 : 72, 15, quiet(), s.program, { min: 12, margin: 34 });
  body += line(142, 56, FG, clean(s.text) || "–", { min: 28, margin: 30 });
  body += line(168, 16, quiet(), s.label, { min: 12, margin: 32 });
  body += position(index, count, 194);
  return svg(body, undefined, backdrop());
}

/**
 * While the background picture is zoomed or moved with the dial: the picture as it sits now,
 * not darkened, and what was changed (`what`: "zoom", "x" or "y").
 */
function framing(what) {
  if (!PICTURE) return notice("No picture");
  const f = frame(PICTURE);
  let caption = `Zoom ${Math.round(PICTURE.zoom * 100)}%`;
  if (what !== "zoom") {
    const [room, at, less, more] = what === "x" ? [f.roomX, PICTURE.x, "Left", "Right"] : [f.roomY, PICTURE.y, "Up", "Down"];
    // a picture that just fills the screen that way has nowhere to go
    caption = room < 1 ? "Zoom in to move" : at === 0 ? "Middle" : `${at < 0 ? less : more} ${Math.abs(at)}`;
  }
  const w = Math.round(width(caption, 15)) + 28;
  return svg(`<rect x="${C - w / 2}" y="177" width="${w}" height="28" rx="14" fill="#000000" opacity="0.7"/>` + text(C, 196, 15, FG, caption), undefined, backdrop(0));
}

/** "now", "5 min", "2 h", "3 d" since `at`. */
function age(at, now = Date.now()) {
  if (!at) return "";
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min} min`;
  if (min < 60 * 24) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / (60 * 24))} d`;
}

/** A message. `left`: the share (0..1) of its time on the screen that is left, drawn as a ring. */
function message(note, index, count, { left, now } = {}) {
  let body = left === undefined ? "" : ring(left, { r: 115, wide: 4, track: TRACK_FAINT });
  const rows = count > 1 ? 5 : 6;
  // a short message sits in the middle, not at the top of an empty screen
  const spare = rows - wrap(note.text, 103, 16, rows, 20, 14).length;
  const down = Math.min(40, spare * 10);
  body += line(46 + down, 14, ACCENT_WORDS, [note.appName, age(note.at, now)].filter(Boolean).join(" · "), { min: 12, margin: 16 });
  body += line(76 + down, 22, FG, clean(note.title) || clean(note.appName), { min: 17, margin: 14 });
  body += paragraph(note.text, 103 + down, 16, "#dcd8e6", rows, 20, 14);
  body += position(index, count, 214);
  return svg(body);
}

/** The phone rings. `beat` (0 or 1) makes the ring pulse. */
function call(who, beat = 0) {
  const bgc = `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#123524"/><stop offset="1" stop-color="#07130d"/></linearGradient></defs><rect width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>`;
  let body = `<circle cx="${C}" cy="${C}" r="${beat ? 112 : 106}" fill="none" stroke="${GOOD}" stroke-width="${beat ? 6 : 4}" opacity="${beat ? 1 : 0.55}"/>`;
  // a handset
  body += `<path transform="translate(${C - 18} 44) scale(1.5)" d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" fill="none" stroke="${GOOD}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  body += line(104, 14, GOOD, "Incoming call");
  // a long name goes over two lines instead of being cut
  body += width(clean(who), 20) <= room(140, 20, 18) ? line(140, 30, FG, who, { min: 20, margin: 18 }) : paragraph(who, 132, 20, FG, 2, 24, 18);
  body += line(196, 13, MUTED, "Press to hide");
  return svg(body, bgc);
}

/** While something is turned: a ring with the value and what it is. `muted`: a crossed speaker. */
function value(v, caption, { muted = false } = {}) {
  const n = Math.round(Math.min(1, Math.max(0, v)) * 100);
  const middle = muted
    ? `<g transform="translate(${C - 30} ${C - 44}) scale(2.5)" fill="none" stroke="${FG}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M22 9l-6 6"/><path d="M16 9l6 6"/></g>`
    : text(C, C + 22, 64, FG, String(n));
  return svg(ring(muted ? 0 : v, { wide: 12 }) + middle + line(C + 62, 18, MUTED, caption, { min: 13, margin: 20 }));
}

/**
 * A short message in the middle, e.g. "No messages"; `title` over it in bigger letters. `behind`:
 * the background picture, as svg() takes it. `waiting`: the badge of messages waiting, for a face
 * that is a notice ("No game logging").
 */
function notice(s, title = "", behind = null, { waiting = 0 } = {}) {
  if (title) return svg(badge(waiting) + line(108, 17, MUTED, title) + line(142, 26, FG, s, { min: 16, margin: 16 }), undefined, behind);
  const rows = wrap(s, C - 18, 19, 3, 25, 22); // about where it will be, to count the lines
  const y = C + 7 - ((rows.length - 1) * 25) / 2;
  return svg(badge(waiting) + paragraph(s, y, 19, FG, 3, 25, 22), undefined, behind);
}

module.exports = { use, look, FAMILIES, COLORS, INTENSITIES, BACKGROUNDS, DARKEN, frame, framing, clock, scene, weatherNote, places, status, stat, message, call, value, notice, skyWord, age, clean, cut, room };
