# MangoHud for HubDeck

A [HubDeck](https://github.com/Przemotar/hubdeck) plugin that puts the game you are playing on the
deck, from [MangoHud](https://github.com/flightlessmango/MangoHud)'s log on Linux: its FPS, frame
time, CPU power and GPU power on a key or on the round dial, and a press that starts or stops
MangoHud's logging. The dial can also show the clock and the weather.

## Contents

- [What it does](#what-it-does)
- [What you need](#what-you-need)
- [Setting up MangoHud](#setting-up-mangohud)
- [Install](#install)
- [The Game stat key](#the-game-stat-key)
- [The Game dial](#the-game-dial)
- [Limits](#limits)
- [If something doesn't work](#if-something-doesnt-work)
- [Testing on your deck](#testing-on-your-deck)
- [How it works](#how-it-works)
- [Tests](#tests)
- [Credits](#credits)
- [License](#license)

## What it does

- **Game stat** (a key) shows one value of the game, e.g. `144 FPS`, `6.9 ms` or `CPU 45 W`, once a
  second. It shows a dash (`–`) while no game is logging. A press starts or stops MangoHud's
  logging.
- **Game dial** (the dial) shows the game's value on the round screen, with a ring, the game's
  name and a dot for each value you turn through. Turn for the next value, press to start or stop
  the logging. It can show the clock or the weather instead.

The plugin reads the log file MangoHud writes while it logs. It does not touch the game, and it
never changes or deletes MangoHud's logs.

## What you need

- **HubDeck on Linux.** The plugin is made for HubDeck 0.2.5.
- **Node 22 or later** (`sudo dnf install nodejs` on Fedora). No npm packages are needed to run
  the plugin.
- **MangoHud**, set up to log (see below).
- **PipeWire's `wpctl`**, only for turning the dial to change the computer's volume.
- **Python 3 and access to `/dev/uinput`**, only for scrolling with the dial. Fedora has Python 3;
  HubDeck's udev rule (`70-masterhub.rules`, the one its own hotkeys and scrolling need) gives
  the access. Without them the dial says it can't scroll.
- **systemd's `busctl`**, only for the dial's play / pause. Fedora and most distributions have it.
- **Internet access**, only for the dial's weather.

## Setting up MangoHud

MangoHud only writes a log while it is logging, and the plugin can only show what is in the log.
Put this in MangoHud's config, `~/.config/MangoHud/MangoHud.conf` (or a game's own config file
next to it):

```ini
# where the logs go; without it MangoHud writes them into your home folder
output_folder=~/mangologs
# a row ten times a second (0, MangoHud's default, writes a row for every frame)
log_interval=100
# lets a press on the deck start and stop the logging
control=mangohud-%p
# Shift_L+F2 is MangoHud's own key for starting and stopping the logging
toggle_logging=Shift_L+F2
# start logging by itself 10 seconds after the game starts (leave it out to start it yourself)
autostart_log=10
```

Make the folder first (`mkdir ~/mangologs`), and start the game with MangoHud, e.g. with
`mangohud %command%` as the game's launch options in Steam.

- **`output_folder`**: the folder MangoHud writes its logs into. When it is not set, MangoHud
  writes them into your home folder. Set the plugin's **MangoHud log folder** to the same folder,
  or leave it blank for your home folder.
- **Starting the logging**: MangoHud logs only once it is told to. `autostart_log=10` starts it 10
  seconds after the game starts; `toggle_logging` is the key that starts and stops it (Shift_L+F2
  unless you change it); and a press on the deck starts and stops it too, which needs
  `control=mangohud-%p`.
- **`log_interval`**: with `0`, MangoHud's default, every frame is written. That makes FPS exact,
  but MangoHud writes, and keeps in memory, a row for every frame for as long as the logging runs:
  at 144 FPS that is over half a million rows an hour. `log_interval=100`, ten rows a second, is a
  good balance. Larger values make FPS coarser: it is then worked out from fewer frames.
- **GPU power**: on AMD cards MangoHud reads the GPU's power only when `gpu_power` is in its
  config; without it the log says 0 W. Add the line `gpu_power` if you want it.
- **CPU power** needs MangoHud to be able to read the CPU's power sensor. When it can't, the log
  says 0 W and so does the deck.

Each time logging starts MangoHud writes a new log, named after the game and the time, e.g.
`Cyberpunk2077_2026-12-15_21-04-11.csv`, and when it stops a summary next to it
(`..._summary.csv`). **The plugin never deletes logs: they pile up in the folder until you delete
them.** A folder of their own keeps them out of the way.

## Install

The plugins folder on Linux is `~/.local/share/dev.hubdeck.app/plugins/`. Clone this repository
into it:

```bash
git clone https://github.com/CatJak/hubdeck-mangoHud ~/.local/share/dev.hubdeck.app/plugins/io.github.catjak.mangohud
```

Then restart HubDeck. The actions appear under "What should it do?", in a group called
**MangoHud**.

To update, pull and restart HubDeck:

```bash
git -C ~/.local/share/dev.hubdeck.app/plugins/io.github.catjak.mangohud pull
```

## The Game stat key

Put **Game stat** on a key. It shows one value as the key's label, once a second:

| Value | Shown as | What it is |
|---|---|---|
| FPS | `144 FPS` | Frames per second over the last second: 1000 / the frame time below. |
| Frame time | `6.9 ms` | The mean time of a frame over the last second, to a tenth of a millisecond below 100 ms. |
| CPU power | `CPU 45 W` | The CPU's power in the newest row of the log. |
| GPU power | `GPU 250 W` | The GPU's power in the newest row of the log. |

It shows `–` while no game is logging: no log in the folder, or none written to in the last three
seconds (or in three times the gap between its rows, for a large `log_interval`).

| Setting | What it does |
|---|---|
| **Shows** | FPS, Frame time, CPU power or GPU power. |
| **MangoHud log folder** | The folder MangoHud's `output_folder` names. Blank is your home folder, where MangoHud writes when `output_folder` is not set. `~/mangologs`, a full path and a path in quotes all work; a name that is not a full path is taken from your home folder. |
| **Pressing does** | Starts / stops MangoHud logging, or nothing. With no MangoHud to press, the key says "No game" for two seconds. |
| **MangoHud control socket name** | `mangohud` unless you gave MangoHud's `control` setting another name. It finds `control=mangohud-%p` (one socket per game, named with its process id) and `control=mangohud`. For another name, type it without the `-%p`. |

## The Game dial

Put **Game dial** on the dial. It draws the whole round screen.

### Faces

- **Game stats**: one of the game's values in big numbers, what it is under it, the game's name at
  the top, and a ring that fills up to the value you set for it. A dot for each value that turning
  goes through shows which one this is. While no game is logging it says "No game logging".
- **Clock**: the time and the date, with a thin ring counting the seconds.
- **Weather**: as HubDeck's own weather: a moving sky, the temperature and the place.

### Turning and pressing

| | Game stats and clock | Weather |
|---|---|---|
| **Turn** | The job you pick: going through the game's values (on the game face; on the clock it does nothing), the computer's volume, switching faces, scrolling the window under the mouse, or nothing. | Goes through the next 24 hours (or does the dial's usual job, if you prefer). |
| **Press** | The job you pick: start / stop MangoHud logging, next face, play / pause, or nothing. | Shows today, tomorrow and the next three days. It can instead open the forecast page, refresh, or do the dial's usual job. |

A press that starts or stops the logging says which it did for a moment: "Logging on" when the log
was not being written just before, "Logging off" when it was, and "MangoHud not found" when no
MangoHud control socket was found.

Scrolling works as HubDeck's own Scroll does: up and down or left and right, one to ten wheel
clicks per detent, clockwise up (or right), or the other way round if you prefer. It sends real
mouse-wheel clicks through a virtual mouse named "MangoHud dial scroll", which is there while the
plugin runs and never moves the pointer or clicks.

### Settings

| Setting | What it does |
|---|---|
| **Face** | The face the dial starts on: Game stats, Clock or Weather. |
| **Game stats: starts on** | The value the game face shows first: FPS, Frame time, CPU power or GPU power. |
| **Turning goes through: FPS / Frame time / CPU power / GPU power** | Which values turning goes through, round and round. With none picked, the game face shows only the one it starts on. |
| **Turning does** | Goes through the game values (the default), Computer volume, Switch faces, Scroll the window under the mouse, or Nothing. |
| **Scrolling: direction** | Up / down or left / right. |
| **Scrolling: turning clockwise** | Scrolls up (or right), as HubDeck's own Scroll does, or the other way round. |
| **Scrolling: wheel clicks per detent** | 1 to 10. |
| **Pressing does** | Starts / stops MangoHud logging (the default), Next face, Play / pause (the computer's player that is playing, else the first one), or Nothing. |
| **Ring full at (FPS)** | 144 unless you set another, 30 to 1000. |
| **Ring full at (frame time, ms)** | 33 unless you set another, 1 to 1000. |
| **Ring full at (CPU power, W)** | 150 unless you set another. |
| **Ring full at (GPU power, W)** | 300 unless you set another. |
| **MangoHud log folder** | As for the key. |
| **MangoHud control socket name** | As for the key. |
| **Weather: city** | Type the city, then look at the weather face. If several places have that name, the dial asks "Which place?": turn to see them, press to pick. The pick is remembered. To pick again, change what you typed; adding the region or country narrows the list: `Springfield, Illinois`, `Paris, France`, `Paris, US`. |
| **Weather: temperature in** | °C or °F. |
| **Weather face: turning** | Goes through the next hours, or does the job picked above. |
| **Weather face: a press** | Today, tomorrow, three days; opens the forecast; refreshes the weather; or does the job picked above. |
| **Clock** | As the system, 24-hour or 12-hour. |
| **Font** | HubDeck's own (IBM Plex Sans), or Noto Sans, Liberation Sans, Noto Serif, Liberation Serif, Noto Sans Mono or Liberation Mono. A font the computer doesn't have is drawn in HubDeck's own. |
| **Colour** | The ring and the highlights in purple, blue, teal, green, amber, orange, red, pink or white. |
| **Colour intensity** | Pastel, light, vivid, bold or deep. White is the same at every intensity. Small coloured words stay a little lighter where the colour picked would be too dim to read. |
| **Background** | Dark purple, black, graphite, navy, forest green or wine red. The weather's skies keep their own colours. |
| **Motion** | The sky moves and the clock's ring counts seconds, or still pictures, which are sent to HubDeck far less often. |

## Limits

- **Don't bind a double press next to the plugin's actions.** HubDeck (0.2.5) never runs a double
  press on a control that has a plugin's action, and the plugin takes it as two presses: two
  presses that start and stop the logging.
- **A hold also presses.** What you bound to the hold runs, and so does the plugin's press. With a
  hold bound, the press acts when you let go, not when you push.
- **It shows what the log says, up to a second or so later.** With a large `log_interval`, FPS
  and frame time come from few frames and change only as often as a row is written.
- **One game per folder.** The plugin shows the log written to last in the folder. With two games
  logging into the same folder at the same time, the deck can jump between them.
- **A press goes to every MangoHud whose control socket matches**, e.g. a launcher and the game
  when both run with MangoHud.
- **Only the folder named is looked at, not its subfolders**, and of its CSV files only the 20
  newest are looked into, so other spreadsheets in your home folder don't slow it down.
- **There is no city search in the settings.** HubDeck's own weather has a search button there; a
  plugin can't add one, so places are picked on the dial.
- Not in this version yet: a picture, GIF or video behind the dial's faces, and phone
  notifications on the dial.

## If something doesn't work

1. Check that MangoHud is logging, and where to: the newest logs in the folder (here
   `~/mangologs`) and the last rows of the newest one. While the game logs, the newest log's
   time is now and new rows keep coming.

   ```bash
   ls -lt ~/mangologs/*.csv | head
   ```

   ```bash
   tail -n 3 "$(ls -t ~/mangologs/*.csv | grep -v _summary | head -n 1)"
   ```

2. If a press says "MangoHud not found" (on the dial) or "No game" (on a key), check that the
   game's MangoHud has its control socket. A line ending in `@mangohud-` and a number should be
   there while the game runs; if not, add `control=mangohud-%p` to MangoHud's config and start the
   game again.

   ```bash
   cat /proc/net/unix | grep mangohud
   ```

3. If CPU or GPU power shows 0 W, so does MangoHud's log: see
   [Setting up MangoHud](#setting-up-mangohud).

4. Look at what the plugin told HubDeck:

   ```bash
   grep -h "io.github.catjak.mangohud" ~/.local/share/dev.hubdeck.app/logs/hubdeck*.log | tail -n 50
   ```

5. Turn on the plugin's debug log, do the thing that fails, and read the log. The log is on while
   a file named `debug.txt` (or just `debug`) is in the plugin's folder; an empty file will do,
   made in a file manager or with:

   ```bash
   touch ~/.local/share/dev.hubdeck.app/plugins/io.github.catjak.mangohud/debug.txt
   ```

   ```bash
   cat ~/.local/share/dev.hubdeck.app/plugins/io.github.catjak.mangohud/debug.log
   ```

   No restart is needed: the plugin notices the file within a few seconds, and `debug.log` then
   starts with a line "debug log switched on" and the plugin's version. The log records what
   HubDeck sent and what the plugin did with it: events, the settings' choices and counts, never
   folders, cities or game names. While it is on it also notes, every ten minutes, how much memory
   and processor the plugin and HubDeck take. Delete the file to turn it off. (`debug.log` is
   emptied when it passes 1 MB.)

Please include that log when you open an issue.

## Testing on your deck

The plugin's automated tests (see [Tests](#tests)) run it against a fake HubDeck, fake logs and a
fake MangoHud socket, not a real deck or a real game. This is what to try on the real thing, what
you should see, and what to collect when you don't. For any step that fails, turn on the debug log
first (step 5 of [If something doesn't work](#if-something-doesnt-work)), do the step again, and
keep `debug.log`.

Set MangoHud up as above, with `output_folder=~/mangologs`, `log_interval=100` and
`control=mangohud-%p`, and without `autostart_log`.

1. **Keys before a game.** Put four **Game stat** keys on the deck, showing FPS, Frame time, CPU
   power and GPU power, with the folder `~/mangologs`. Each shows `–`.
2. **The dial before a game.** Put **Game dial** on the dial with the same folder. It says "No game
   logging".
3. **Starting the logging from the deck.** Start a game with MangoHud and press the dial. It says
   "Logging on" for a moment, then shows the game's FPS with its name at the top; the keys show
   their values within a second or two. If it says "MangoHud not found", collect
   `cat /proc/net/unix | grep mangohud`. If it says "Logging on" but the values don't come,
   collect `ls -lt ~/mangologs/*.csv | head` and `tail -n 3` of the newest log.
4. **The values.** Compare them with MangoHud's own overlay: FPS and frame time should agree
   within a few FPS; CPU and GPU power with the overlay's (turn on `cpu_power` and `gpu_power` in
   its config to see them there). If they don't, collect `tail -n 20` of the newest log and what
   the deck and the overlay showed.
5. **Turning.** Turn the dial: Frame time, CPU power, GPU power, then FPS again; the other way
   round backwards. Turn off one value in **Turning goes through** and check that turning skips it.
6. **Stopping the logging.** Press the dial: "Logging off", then "No game logging" within about
   three seconds, and the keys go back to `–`. A `_summary.csv` appears next to the log in
   `~/mangologs`; the plugin must not show it as a game.
7. **Stopping with MangoHud's key.** Start the logging with Shift_L+F2 (or your `toggle_logging`
   key) and stop it the same way: the deck follows within a few seconds both times.
8. **Quitting the game.** Quit while logging: within about three seconds the keys show `–` and the
   dial "No game logging". A press now says "MangoHud not found" on the dial and "No game" on a key.
9. **A key's press.** With the game running, press a Game stat key: the logging starts or stops as
   with the dial.
10. **The other faces.** Set **Turning does** to Switch faces: turning goes from the game to the
    clock and to the weather (after you type a city). Set it to Computer volume and turn: the
    volume ring shows and the computer's volume changes. Collect `wpctl get-volume @DEFAULT_AUDIO_SINK@`
    if it doesn't.

## How it works

`plugin.js` talks to HubDeck over a local WebSocket (see HubDeck's
[`docs/PLUGINS.md`](https://github.com/Przemotar/hubdeck/blob/main/docs/PLUGINS.md)). While one of
its controls is on screen it reads, once a second, the newest MangoHud log in each folder the
controls name, once per folder however many controls show it; with none on screen it reads no logs
and draws nothing (it only looks for the debug log's file every few seconds).
A dial whose face moves (the sky, the clock's seconds) is drawn again five times a second while it
shows that face.

`mangohud.js` reads the logs. Of the CSV files in the folder that are not summaries, newest first,
it takes the first whose start has MangoHud's header, finds the header by its names (so the lines
`log_versioning` adds before it don't matter) and takes the columns by name, never by their place.
It reads only the start of a log, once, and its last 64 KB each time, never the whole file: a log
grows for as long as the game runs. Of those rows it keeps the whole ones (not the one MangoHud is
still writing, not the one the read starts in the middle of). Frame time is the mean frame time
of the frames that ended in the newest second, and FPS is 1000 / that: exact for a log of every
frame. (The log's own `fps` column is each frame's alone; their mean would be too high when frame
times vary.) CPU and GPU power are the newest row's.

A press finds MangoHud's control sockets in `/proc/net/unix` (Linux abstract sockets, `@mangohud-`
and a process id) and sends each `:logging;`, which starts or stops the logging.

`dial.js` draws the dial's screen as SVG, fitting text to the round screen with the letter widths
in `metrics.js`. Scrolling is done by `scroll.py`, which `scroll.js` starts on the first turn that
scrolls: Node can't make a uinput device, Python can with its standard library. The weather comes
from [Open-Meteo](https://open-meteo.com/), free and without an account: the city you type and the
coordinates of the place picked are sent to it, nothing else. The places picked are remembered in
`places.json` in the plugin's folder.

## Tests

`test/mangohud.mjs` tries the log reading on logs written as MangoHud writes them, and the control
socket on real abstract sockets. `test/e2e.mjs` runs the plugin against a fake HubDeck (a
WebSocket server), a fake Open-Meteo and a fake MangoHud: a game that writes a log ten rows a
second into a folder and listens on a real control socket. Stand-ins for `wpctl` and `busctl` are
in `test/bin`. The tests need Python 3 (for scrolling) and no MangoHud running on the computer:
they would press it, so they stop and say so if one is.

```bash
npm install
```

```bash
npm test
```

## Credits

The dial's drawing, the font metrics, scrolling, the weather and the clock come from the same
author's HubDeck plugin for KDE Connect,
[hubdeck-kdeconnect](https://github.com/CatJak/hubdeck-kdeconnect).

## License

Copyright (C) 2026 CatJak

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, version 3.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
[GNU General Public License](LICENSE) for more details.
