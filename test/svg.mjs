// Checks on the dial's pictures: that an SVG is well-formed XML, and that its lines of text fit
// the round screen.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const draw = require("../dial.js");
const metrics = require("../metrics.js");

const ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;
const NAME = /^[A-Za-z_:][\w.:-]*/;

/** Why `doc` is not well-formed XML, or null when it is. Enough for what the dial draws: no comments, no CDATA. */
export function notWellFormed(doc) {
  const stack = [];
  let [at, roots] = [0, 0];
  while (at < doc.length) {
    const lt = doc.indexOf("<", at);
    const between = doc.slice(at, lt < 0 ? doc.length : lt);
    if (ENTITY.test(between)) return `a bare & in the text near ${JSON.stringify(between.slice(0, 40))}`;
    if (!stack.length && between.trim()) return `text outside the root: ${JSON.stringify(between.slice(0, 40))}`;
    if (lt < 0) break;
    at = lt + 1;
    if (doc[at] === "/") {
      const name = NAME.exec(doc.slice(at + 1))?.[0];
      if (!name) return `a closing tag without a name at ${lt}`;
      at += 1 + name.length;
      while (/\s/.test(doc[at])) at++;
      if (doc[at] !== ">") return `a closing tag </${name} that does not end at ${at}`;
      at++;
      const open = stack.pop();
      if (open !== name) return `</${name}> closes <${open}>`;
      continue;
    }
    const name = NAME.exec(doc.slice(at))?.[0];
    if (!name) return `a tag without a name at ${lt}`;
    if (!stack.length && roots++) return "more than one root";
    at += name.length;
    const seen = new Set();
    for (;;) {
      const space = /^\s*/.exec(doc.slice(at))[0].length;
      at += space;
      if (doc.startsWith("/>", at)) {
        at += 2;
        break;
      }
      if (doc[at] === ">") {
        at++;
        stack.push(name);
        break;
      }
      if (!space) return `no space before an attribute of <${name}> at ${at}`;
      const attr = NAME.exec(doc.slice(at))?.[0];
      if (!attr) return `a broken attribute in <${name}> at ${at}`;
      if (seen.has(attr)) return `${attr} twice in <${name}>`;
      seen.add(attr);
      at += attr.length;
      const quote = doc[at + 1];
      if (doc[at] !== "=" || (quote !== '"' && quote !== "'")) return `${attr} of <${name}> has no quoted value`;
      const end = doc.indexOf(quote, at + 2);
      if (end < 0) return `${attr} of <${name}> never ends`;
      const value = doc.slice(at + 2, end);
      if (value.includes("<") || ENTITY.test(value)) return `${attr} of <${name}> holds < or a bare &`;
      at = end + 1;
    }
  }
  if (stack.length) return `<${stack.at(-1)}> is never closed`;
  return roots === 1 ? null : "no root";
}

const decode = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]);
const FONT_OF = Object.fromEntries(Object.entries(draw.FAMILIES).map(([key, family]) => [family, key]));

/** The lines of text in a picture: { x, y, size, font (a key of metrics' fonts), anchor, text, wide }. */
export function texts(doc) {
  return [...doc.matchAll(/<text x="([\d.-]+)" y="([\d.-]+)" font-family="([^"]+)" font-weight="\d+" font-size="([\d.]+)" fill="[^"]+" text-anchor="(\w+)"[^>]*>([^<]*)<\/text>/g)].map(([, x, y, family, size, anchor, s]) => {
    const text = decode(s);
    const font = FONT_OF[family] ?? "plex";
    return { x: +x, y: +y, size: +size, font, anchor, text, wide: metrics.width(text, +size, font) };
  });
}

/** The lines of a picture that are wider than the round screen at their height, and those that cross the ring inside `inside` (a radius) when it is given. */
export function overflowing(doc, { inside } = {}) {
  const out = [];
  for (const t of texts(doc)) {
    if (t.anchor !== "middle" || t.x !== 120) continue;
    if (t.wide > draw.room(t.y, t.size, 0)) out.push(`${JSON.stringify(t.text)} at ${t.size}px is ${t.wide.toFixed(1)} wide, the screen ${draw.room(t.y, t.size, 0).toFixed(1)} at y ${t.y}`);
    if (inside) {
      const half = (at) => Math.sqrt(Math.max(0, inside * inside - (at - 120) ** 2));
      const room = 2 * Math.min(half(t.y - t.size * 0.74), half(t.y + t.size * 0.22));
      if (t.wide > room) out.push(`${JSON.stringify(t.text)} at ${t.size}px is ${t.wide.toFixed(1)} wide, inside the ring ${room.toFixed(1)} at y ${t.y}`);
    }
  }
  return out;
}

/** The SVG in a data URI. */
export const svgOf = (uri) => Buffer.from(uri.split(",")[1], "base64").toString();
