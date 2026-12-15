// A stand-in for MangoHud in the tests: logs written as MangoHud writes them, and a real abstract
// control socket that starts and stops the logging when it is sent ":logging;".

import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** MangoHud's columns, in the order it writes them. */
export const COLUMNS = ["fps", "frametime", "cpu_load", "cpu_power", "gpu_load", "cpu_temp", "gpu_temp", "gpu_core_clock", "gpu_mem_clock", "gpu_vram_used", "gpu_power", "ram_used", "swap_used", "process_rss", "cpu_mhz", "elapsed"];

/**
 * The lines before the rows: the system's details and the header. `versioning`: as with
 * MangoHud's log_versioning. `columns`: another order, as a MangoHud to come might write them.
 * The details' values hold commas, as a GPU's name can.
 */
export function head({ versioning = false, columns = COLUMNS } = {}) {
  const lines = [];
  if (versioning) lines.push("v1", "0.8.2", "---------------------SYSTEM INFO---------------------");
  lines.push("os,cpu,gpu,ram,kernel,driver,cpuscheduler", "Fedora Linux 45,AMD Ryzen 7 7800X3D 8-Core Processor,AMD Radeon RX 7900 XTX (RADV NAVI31), rev 1,32 GB,6.18.4,Mesa 26.0.1,EEVDF");
  if (versioning) lines.push("--------------------FRAME METRICS--------------------");
  lines.push(columns.join(","));
  return lines.join("\n") + "\n";
}

/**
 * One row as MangoHud writes it: `fps` is 1000 / that frame's frametime, as MangoHud's own is.
 * `elapsed` in nanoseconds. Columns not given are small numbers.
 */
export function row({ frametime, elapsed, cpu_power = 45.4, gpu_power = 250.6, fps }, columns = COLUMNS) {
  const values = { fps: fps ?? 1000 / frametime, frametime, cpu_load: 23.5, cpu_power, gpu_load: 97, cpu_temp: 61, gpu_temp: 72, gpu_core_clock: 2400, gpu_mem_clock: 1250, gpu_vram_used: 9.8, gpu_power, ram_used: 14.1, swap_used: 0, process_rss: 6.3, cpu_mhz: 4950, elapsed };
  return columns.map((c) => String(values[c])).join(",") + "\n";
}

/** Rows of frames one after the other, `frametimes` taking turns, `n` of them: [text, elapsed at the end]. */
export function frames(frametimes, n, { from = 0, ...rest } = {}, columns = COLUMNS) {
  let [text, elapsed] = ["", from];
  for (let i = 0; i < n; i++) {
    const frametime = frametimes[i % frametimes.length];
    elapsed += Math.round(frametime * 1e6);
    text += row({ frametime, elapsed, ...rest }, columns);
  }
  return [text, elapsed];
}

/** Sets a file's modification time to `ms` (since 1970). */
export const touch = (file, ms) => utimesSync(file, ms / 1000, ms / 1000);

/**
 * A game with MangoHud in it, logging into `folder` a row every `every` ms (as log_interval does),
 * its frame time, CPU and GPU power as they are set meanwhile. `socket`: the name its control
 * socket listens on; `heard` has what each connection to it sent, `connections` how many came.
 */
export class Game {
  constructor(folder, program, { every = 100 } = {}) {
    Object.assign(this, { folder, program, every, frametime: 6.944, cpu_power: 45.4, gpu_power: 250.6, file: null, timer: null, server: null, heard: [], logs: 0 });
  }

  get logging() {
    return !!this.timer;
  }

  /** Starts logging: a new file, named for the time it started (one second later each time here, so no two are named alike). */
  start() {
    if (this.timer) return;
    const at = new Date(Date.UTC(2026, 11, 15, 10, 0, this.logs++));
    const stamp = at.toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-");
    this.file = join(this.folder, `${this.program}_${stamp}.csv`);
    const began = Date.now();
    const write = () => appendFileSync(this.file, row({ frametime: this.frametime, cpu_power: this.cpu_power, gpu_power: this.gpu_power, elapsed: (Date.now() - began) * 1e6 }));
    writeFileSync(this.file, head());
    write();
    this.timer = setInterval(write, this.every);
  }

  /**
   * Stops logging, and writes the summary next to the log, as MangoHud does. `ago`: the log's
   * last row is made that old (ms), so the tests need not wait for the log to go quiet.
   */
  stop(ago = 5000) {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    writeFileSync(this.file.replace(/\.csv$/, "_summary.csv"), "0.1% Min FPS,1% Min FPS,97% Percentile FPS,Average FPS\n90,100,150,144\n");
    if (ago) touch(this.file, Date.now() - ago);
  }

  /** Listens on the control socket, as MangoHud does with control=<name>; greets as MangoHud does. */
  listen(name) {
    return new Promise((resolve, reject) => {
      this.server = createServer((c) => {
        let said = "";
        c.write(":MangoHudControlVersion=1;:DeviceName=fake;:MangoHudVersion=MangoHud 0.8.2;");
        c.on("data", (d) => (said += d));
        c.on("error", () => {});
        c.on("end", () => {
          this.heard.push(said);
          if (said.includes(":logging;")) this.logging ? this.stop() : this.start();
          c.end();
        });
      });
      this.server.once("error", reject);
      this.server.listen({ path: `\0${name}` }, resolve);
    });
  }

  close() {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  quit() {
    clearInterval(this.timer);
    this.timer = null;
    return this.close();
  }
}
