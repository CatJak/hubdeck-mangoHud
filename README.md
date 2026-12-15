# MangoHud for HubDeck

A [HubDeck](https://github.com/Przemotar/hubdeck) plugin that puts the game you are playing on the
deck, from [MangoHud](https://github.com/flightlessmango/MangoHud)'s log on Linux: its FPS, frame
time, CPU power and GPU power on a key or on the round dial, and a press that starts or stops
MangoHud's logging. The dial can also show the clock and the weather, and a picture, GIF or video
of yours behind the game and the clock. If you turn it on, it can also show your phone's
notifications as they come, through KDE Connect.

## Contents

- [What it does](#what-it-does)
- [What you need](#what-you-need)
- [Setting up MangoHud](#setting-up-mangohud)
- [Install](#install)
- [The Game stat key](#the-game-stat-key)
- [The Game dial](#the-game-dial)
- [Phone notifications (optional)](#phone-notifications-optional)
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
  the logging. It can show the clock or the weather instead, and a picture, GIF or video of yours
  behind the game and the clock. If you turn it on (it is off unless you do), a new notification
  from your phone takes the dial for a while; that needs KDE Connect.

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
- **systemd's `busctl`**, only for the dial's play / pause and its phone notifications. Fedora and
  most distributions have it.
- **KDE Connect**, only for the dial's phone notifications, which are off unless you turn them
  on: installed on this computer, paired and connected with the phone, and the KDE Connect app on
  the phone allowed to read its notifications. See
  [Phone notifications](#phone-notifications-optional).
- **ffmpeg**, only for a video as the dial's background picture. Without it everything else
  works, and the dial says that a video needs it.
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
  goes through shows which one this is. While no game is logging it says "No game logging", over
  the background picture if there is one.
- **Clock**: the time and the date, with a thin ring counting the seconds.
- **Weather**: as HubDeck's own weather: a moving sky, the temperature and the place.

The game and clock faces can have a picture, GIF or video of yours behind them (see
[Background picture](#background-picture)). The weather keeps its own sky. With phone
notifications on, a message takes the screen when it comes, and while messages wait every face
shows how many at the top (see [Phone notifications](#phone-notifications-optional)).

### Turning and pressing

| | Game stats and clock | Weather |
|---|---|---|
| **Turn** | The job you pick: going through the game's values (on the game face; on the clock it does nothing), the computer's volume, switching faces, going through the phone's messages, scrolling the window under the mouse, or nothing. | Goes through the next 24 hours (or does the dial's usual job, if you prefer). |
| **Press** | The job you pick: start / stop MangoHud logging, next face, play / pause, or nothing. | Shows today, tomorrow and the next three days. It can instead open the forecast page, refresh, or do the dial's usual job. |

While a phone message shows, turning goes through the messages and a press dismisses the one
shown, whatever the dial's jobs are; while messages wait, a press shows them first (see
[Phone notifications](#phone-notifications-optional)).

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
| **Turning does** | Goes through the game values (the default), Computer volume, Switch faces, Go through messages (the phone's, with phone notifications on; "No messages" when none wait), Scroll the window under the mouse, or Nothing. |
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
| **Background picture: the file's full path (game and clock faces)** | A PNG, JPEG, GIF or WebP, or a video (MP4, MOV, WebM, MKV); blank for none. See [Background picture](#background-picture). |
| **Picture: darken** | Not at all, a little, medium (the default) or a lot, so the value and the clock read on it. A bright picture needs more. |
| **Picture: turning the dial** | Does its usual job (the default), or zooms the picture, moves it left and right, or moves it up and down: to set the picture up. See below. |
| **Motion** | The sky moves, the clock's ring counts seconds and a GIF or video background plays; or still pictures, which are sent to HubDeck far less often. |
| **Phone notifications** and the three settings after it | Off unless you turn them on. See [Phone notifications](#phone-notifications-optional). |

### Background picture

The game and clock faces can have a picture of yours behind them. The weather face, the volume
ring and the phone's messages keep their own backgrounds.

- **Background picture**: the full path of a PNG, JPEG, GIF or WebP file, or of a video (MP4,
  MOV, WebM, MKV). A PNG or JPEG can be a photo straight from a camera or phone, up to 25 MB and
  40 million pixels: the plugin shrinks it itself, and stands a photo upright that the phone
  stored on its side. A GIF that moves plays (see below): up to 25 MB and 8 million pixels. A
  video plays too (see below), whatever its size, if the computer has ffmpeg. A WebP is not
  shrunk: at most 500 KB and about 4 million pixels (2560 x 1440 still goes). Type or paste the
  path, e.g. `/home/you/Pictures/dial.jpg` or `~/Pictures/dial.jpg`. In Dolphin, select the file
  and press Ctrl+Alt+C (Copy Location), then paste. Whatever its shape, the picture fills the
  round screen, with what doesn't fit cut off evenly. A file that can't be used is said on the
  dial for a few seconds and in HubDeck's log, and the plain background stays.
- **Picture: darken**: not at all, a little, medium or a lot, so the value, the clock and the
  words read on it. A bright picture needs more.
- **Picture: turning the dial**: to place the picture, set this to *Zooms the picture*, *Moves
  the picture left and right* or *Moves the picture up and down*, and turn the dial on the game
  or clock face. The picture shows as it sits, not darkened, with the zoom (100% to 400%) or how
  far it was moved. A picture that only just fills the screen one way has nowhere to move that
  way until it is zoomed. Set it back to *Does its usual job* when the picture sits right. The
  plugin remembers it for that file, in `pictures.json` in the plugin's folder.

While no game is logging, the game face says "No game logging" over the picture, so the face
keeps its picture when a game starts or stops.

The plugin reads a PNG or JPEG once, on the side, which takes up to a second or two for a very
big photo; the plain background shows until then. It keeps a small copy and sends HubDeck only
the 240 x 240 square the dial shows, cut again when you zoom or move the picture. So a big photo
is no more work for HubDeck than a small one, and it stays sharp zoomed all the way in.

A WebP goes into every picture sent to HubDeck as the file it is, and HubDeck unpacks it again
for each one. If HubDeck feels slower with a WebP, save it as a PNG or JPEG, or set Motion to
still pictures.

A GIF that moves plays behind the game and clock faces, round and round, whatever the file says
about stopping. Each picture comes when the file says and a round takes as long as in the file.
The dial is sent a new picture ten times a second at most, so a GIF with more pictures than that
has some left out: one of 25 a second shows every third. (A round shorter than 0.2 seconds takes
0.2.) Of a GIF longer than 20 seconds, the first 20 play. The plugin reads the file once, on the
side, into the squares the dial shows; after you zoom or move it, the first picture stands still
for a second or two while they are cut again. The game's value over it still changes about once
a second, drawn over the next picture. With Motion set to still pictures, the first picture
stays, and the dial is sent a new picture only when the value changes.

**A moving picture is more work for HubDeck than a still one:** while a GIF or video plays, HubDeck
draws up to ten pictures a second on the dial, on the same computer as your game, for as long as
the dial shows it. With Motion set to still pictures it doesn't: the game face is then sent a new
picture only when its value changes, once a second at most. If your game loses frames with a
moving picture, set Motion to still pictures.

A video (MP4, MOV, WebM or MKV) plays the same way: its first 20 seconds, ten pictures a second,
round and round, without its sound. That is up to 200 pictures in a round. The plugin does not
read the video itself: it runs ffmpeg, which the computer must have, when the file is set or
changed, and again after you zoom or move the picture. ffmpeg makes the video's first picture
and the dial's 240 x 240 squares, as small JPEG files, and ends; nothing of it runs while the
video plays. It is started with no shell, reads that one file and nothing the file may point
to, unpacks the video on one thread at low priority, and is stopped if it takes more than 30
seconds, or when the plugin ends. A video filmed with the phone upright stands upright. If
ffmpeg is missing or can't read the file, the dial says so.

## Phone notifications (optional)

Phone notifications on the dial are optional and off unless you turn them on. They need
[KDE Connect](https://kdeconnect.kde.org/) installed on this computer and paired with your phone,
the phone connected, and the KDE Connect app on the phone allowed to read its notifications (its
Notification sync, with the phone's notification access granted to it). Off, the plugin does
nothing with KDE Connect at all: no `busctl`, nothing on the bus.

Turn them on with the dial's **Phone notifications** setting: *A new message takes the dial*.

- **A new notification** from the phone takes the screen: its app and how long ago, its title
  (often who it is from) and its text. A thin ring shows the time left before the face comes back
  (10 seconds unless you set another).
- **Turn** to go through all the notifications the phone has, round and round: dots show which
  one this is, or "8 of 23" when there are more than seven.
- **Press** to dismiss the one shown, on the phone too. One the phone won't let go (music playing,
  a download under way) says "The phone keeps this one" and stays.
- **Back to the face**: after the time set, untouched, the face comes back. While messages wait,
  the game, clock and weather faces (and "No game logging") show how many, e.g. "2 new", at the top.
- **With messages waiting, a press shows them first**, the newest first, instead of the dial's own
  job: it doesn't start or stop the logging, go to the next face or play / pause until none wait.
  (A place still to be picked on the weather face comes first.) With **Turning does** set to *Go
  through messages*, turning the game or clock face shows them too, the newest first, and says
  "No messages" when none wait.
- **The dial holds exactly what the phone still has**: a notification cleared on the phone leaves
  the dial.

While a message shows, turning goes through the messages and a press dismisses, whatever
**Turning does**, **Pressing does** and **Picture: turning the dial** are set to: the volume, the
game's value, the face and the picture stay as they are, and the logging is not started or
stopped. The message is drawn on the dial's own background, not over your picture; a GIF or video
behind the face goes on in time without being sent, and plays on where it is when the face comes
back.

If KDE Connect isn't running, or the phone isn't connected, the dial works as it does with
notifications off, and says so once, for five seconds: "KDE Connect not found" or "No phone
connected" (and in HubDeck's log). It notices at once when KDE Connect starts or a phone comes,
and looks again every minute in case it missed it.

| Setting | What it does |
|---|---|
| **Phone notifications (optional: needs KDE Connect installed and paired)** | Off (the default), or *A new message takes the dial*. |
| **Phone notifications: phone** | The phone's name as KDE Connect shows it, or its id; blank for the first one connected. |
| **Phone notifications: from these apps** | Only these apps' notifications take the dial and count in the badge, e.g. `Messages, WhatsApp, Discord`; part of a name will do (`whats`). Blank for all. |
| **Phone notifications: back to the face after (seconds)** | 10 unless you set another, 3 to 120. |

What it does not do: **only the phone's notifications are shown.** Calls (KDE Connect's "incoming
call" and "missed call"), the phone's battery and signal, its media volume, ringing the phone,
texts (SMS), the clipboard and away mode are not in this plugin: use the KDE Connect plugin,
[hubdeck-kdeconnect](https://github.com/CatJak/hubdeck-kdeconnect), for those. KDE Connect's own
call alerts are left out; if the phone sends a notification about a call (some phone apps post
one for a missed call), it shows as any other notification. It can't reply to a message.

Limits:

- **What the phone doesn't send, the dial can't show.** Which apps' notifications KDE Connect
  sends is set in the KDE Connect app on the phone.
- **The messages are shown on the deck as they are**: anyone who can see the dial can read them.
  They are kept in memory only, never written to a file, and the debug log never has their
  words, apps, who they are from or the phone's name.
- **One phone per dial.** Two dials can follow two phones.
- **Turning it on may start KDE Connect.** The plugin asks the KDE Connect daemon on the session
  bus; where KDE Connect is installed but not running, the bus may start it for that.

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
- **The background picture is named by its path, not picked.** HubDeck (0.2.5) gives a plugin
  no setting that opens a file chooser for a picture.
- **A WebP stored sideways shows sideways.** Phones often store a photo turned, with a note to
  show it upright. The plugin follows that note for a JPEG or PNG; a WebP goes to HubDeck as it
  is, and HubDeck's renderer does not read the note.
- **A WebP background is not shrunk.** The file goes to HubDeck as it is, which is why it has a
  small size limit. An animated WebP is not taken: save it as a GIF.
- **A video plays its first 20 seconds, without sound,** at ten pictures a second, and needs
  ffmpeg on the computer.
- **A HEIC or AVIF photo is not taken.** Save it as a JPEG or PNG.
- **A JPEG in CMYK colours is not shown.** Those come from print work, not from cameras;
  neither the plugin nor HubDeck's renderer reads them, and the dial says so. Save the picture
  as RGB.
- **A few rare kinds of JPEG are not read by the plugin**: 12 bits, arithmetic coding and
  lossless JPEG. Such a file goes to HubDeck as it is when it is small enough for that (500 KB,
  4 million pixels), and HubDeck may draw it wrong; a bigger one is refused. Save it as an
  ordinary JPEG or a PNG.
- **Of the phone, only its notifications.** Calls, the battery, media and texts are the KDE
  Connect plugin's: see [Phone notifications](#phone-notifications-optional).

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
   HubDeck sent and what the plugin did with it: events, the settings' choices and counts, and
   what became of the background picture (its size, or why it isn't shown), and how many
   phones and notifications KDE Connect has; never folders, cities, game names, the picture's
   path, the phone's name, or the notifications' words, apps or senders. While it is on it also
   notes, when it starts and every ten minutes, how much memory and processor the plugin and
   HubDeck take, how many pictures were sent to HubDeck, and whether a moving picture is playing:
   the lines with `memory:`. Delete the file to turn it off. (`debug.log` is emptied when it
   passes 1 MB.)

6. If the phone's notifications don't come, check that KDE Connect sees the phone, connected (it
   should say "paired and reachable"), and that the phone's notifications reach this computer:
   KDE Connect shows them on the desktop too, unless you turned that off.

   ```bash
   kdeconnect-cli -a
   ```

Please include that log when you open an issue.

## Testing on your deck

The plugin's automated tests (see [Tests](#tests)) run it against a fake HubDeck, fake logs, a
fake MangoHud socket and a fake KDE Connect, not a real deck, a real game or a real phone. This is
what to try on the real thing, what you should see, and what to collect when you don't. For any
step that fails, turn on the debug log first (step 5 of
[If something doesn't work](#if-something-doesnt-work)), do the step again, and keep `debug.log`.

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
11. **A still picture.** Set **Background picture** to a photo of yours, e.g. `~/Pictures/dial.jpg`,
    and **Motion** to still pictures. Within a second or two the photo fills the round screen
    behind the game face, darkened, with the game's value over it; the clock face has it too, the
    weather face not. Try each **Picture: darken**. Quit the game: "No game logging" shows over
    the photo. If the dial says the file can't be used, or the plain background stays, collect the
    debug log's lines with `background picture`.
12. **A GIF.** Set **Background picture** to a GIF that moves and **Motion** to the moving one: it
    plays behind the game face as fast as it does in a browser, and the game's value over it still
    changes about once a second. Set **Motion** to still pictures: its first picture stays.
13. **Zooming and moving.** Set **Picture: turning the dial** to *Zooms the picture* and turn the
    dial on the game face: the picture shows brighter, with "Zoom 105%", "Zoom 110%" and so on,
    and the game face comes back over it a moment after the last turn. Do the same with *Moves the
    picture left and right* and *up and down*, and on the clock face. Set it back to *Does its usual
    job*: turning goes through the values again. Restart HubDeck: the picture sits where you put
    it. If it doesn't, collect `cat ~/.local/share/dev.hubdeck.app/plugins/io.github.catjak.mangohud/pictures.json`.
14. **The game's FPS with a moving picture.** A GIF or video that plays makes HubDeck draw up to
    ten pictures a second on the dial while the game runs, on the same computer as the game;
    *Still pictures* avoids it. Turn on the debug log, play for ten minutes in one place in the game
    with a GIF playing behind the game face, and note the FPS MangoHud shows; then set **Motion** to
    still pictures and do the same. If the FPS differ, or HubDeck feels slow, collect the debug
    log's `memory:` lines (`grep memory: debug.log` in the plugin's folder) and the FPS you saw
    each time.
15. **A video**, if the computer has ffmpeg: set **Background picture** to a short MP4. Its first
    picture shows within a few seconds, then it plays, round and round. Without ffmpeg, the dial
    says "The picture is a video; ffmpeg is needed to play it". If it says ffmpeg can't read the
    file or it took too long, collect the debug log's lines with `background picture` and
    `ffmpeg -i` of the file.

The phone's notifications (see [Phone notifications](#phone-notifications-optional)). Their
debug log lines (`phone notifications:` and `message` in them) have counts only, never the
messages' words, so the log can be shared.

16. **Notifications off, as they come.** Leave **Phone notifications** Off and do the steps above:
    nothing changes. While the dial shows, run `pgrep -af busctl`: no line of this plugin's, which
    would be a `busctl --user --json=short monitor` with `org.kde.kdeconnect` in it. (If you also
    use the KDE Connect plugin, its own such line is there: then turn on the debug log, and its
    `memory:` lines say "other programs it started: 0", unless the dial is scrolling or reading a
    video.) If it is there, collect the `pgrep -af busctl` output and the debug log.
17. **Turning them on.** Check that `kdeconnect-cli -a` lists the phone as paired and reachable.
    Set **Phone notifications** to *A new message takes the dial*: the dial goes on showing the
    game, and `pgrep -af busctl` now shows one `monitor` line. If the dial says "KDE Connect not
    found" or "No phone connected", collect `kdeconnect-cli -a` and the plugin's lines in
    HubDeck's log.
18. **A message during a game.** With a game running and logging, have someone send you a message
    (or send one from another app). As the phone shows it, the dial shows its app, title and text,
    with a thin ring running down; ten seconds later the game face is back, its FPS still coming,
    with "1 new" at the top. If nothing comes, note whether the phone showed the notification and
    whether KDE Connect showed it on the desktop, and collect the debug log.
19. **Going through and dismissing.** Get two or three messages. Press the dial while it shows
    "N new": the newest shows, and the logging is not stopped. Turn: the others, with a dot for
    each. Press: the one shown goes, from the phone too. A notification the phone keeps (music
    playing) says "The phone keeps this one". Clear one on the phone: it leaves the dial.
20. **Only some apps.** Set **Phone notifications: from these apps** to one app, e.g. `whatsapp`:
    other apps' messages no longer take the dial or count in "N new".
21. **The phone going away.** Turn off the phone's Wi-Fi: once KDE Connect notices, which can take
    a while, "N new" goes, and the dial says "No phone connected" (the first time only). Turn it
    on: "N new" comes back once KDE Connect has the phone again.
22. **Turning them off.** Set **Phone notifications** back to Off: `pgrep -af busctl` shows no line
    of the plugin's any more.

## How it works

`plugin.js` talks to HubDeck over a local WebSocket (see HubDeck's
[`docs/PLUGINS.md`](https://github.com/Przemotar/hubdeck/blob/main/docs/PLUGINS.md)). While one of
its controls is on screen it reads, once a second, the newest MangoHud log in each folder the
controls name, once per folder however many controls show it; with none on screen it reads no logs
and draws nothing (it only looks for the debug log's file every few seconds).
A dial whose face moves (the sky, the clock's seconds) is drawn again five times a second while it
shows that face, and so is one that shows a phone message (its ring of time left). A GIF or video
behind a face has a timer of its own, which sends the dial the next picture when it is due, ten a
second at most; the game's value and the clock are drawn over the next picture rather than as a
picture of their own. With no dial on screen that timer stops too.

`picture.js` reads a background picture's kind and size from the file's first bytes. A PNG or JPEG
is read into pixels by `png.js` and `jpeg.js` (the plugin's own readers: Node's zlib and nothing
else), made smaller by `shrink.js`, and the square the dial shows goes into the dial's SVG as a
small PNG; `picture-worker.js` does the reading on a thread of its own, one file at a time. A GIF
is read by `gif.js`, also the plugin's own; one that moves becomes the dial's squares on that
thread, each with how long the file shows it. A video is not read by the plugin: `video.js` runs
ffmpeg on it, for its first picture and for the dial's squares as JPEG files, and they play as a
GIF's do. A WebP goes into the SVG as the file it is, and HubDeck's renderer draws it. How each
picture was zoomed and moved is remembered in `pictures.json` in the plugin's folder.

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

With phone notifications on, the plugin talks to the KDE Connect daemon (kdeconnectd) over the
D-Bus session bus with `busctl`, as the KDE Connect plugin does: it lists the phones connected
(`deviceNames`), reads the notifications a phone has (`activeNotifications`, and each one's app,
title, text and whether it can be dismissed) and dismisses the one shown when you press. A
`busctl monitor` hears KDE Connect's signals (a notification posted, updated or removed, a phone
coming or going, KDE Connect starting or quitting), so nothing is asked over and over; the phones
are looked at again once a minute too, in case a change went unannounced. A notification updated
many times a second (a download's progress) is read a few times a second at most. The monitor
is started through `setpriv --pdeathsig`, so that it ends with the plugin even when HubDeck ends
the plugin by killing it; without setpriv, busctl is started as it is and stopped when the plugin
quits. The first dial with notifications on starts all this and the last one to leave stops it;
with none on, there is none of it. The notifications are kept in memory only.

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
in `test/bin`, and an `ffmpeg` that runs the computer's own but never ends for a video named to
be slow. The background pictures are made by the tests themselves; the videos with the computer's
ffmpeg, and without one the steps that play a video are skipped. The tests need Python 3 (for
scrolling) and no MangoHud running on the computer: they would press it, so they stop and say so
if one is.

`test/phone.mjs` tries the dial's phone notifications: the plugin against the fake KDE Connect
daemon of the KDE Connect plugin's tests (`test/mock-kdeconnect.py`, a Python program that plays
a phone named "Pixel"), with the computer's own `busctl`, each call recorded by
`test/phone-bin/busctl`. They run on a session bus of their own, which they start with
`dbus-run-session`, so they need no phone and never reach a KDE Connect of yours. They need
`dbus-run-session` (the `dbus` package), `busctl`, Python 3 and dbus-next, and stop and say so
without them. dbus-next is the distribution's `python3-dbus-next` package where it has one, or:

```bash
pip install dbus-next
```

```bash
npm install
```

```bash
npm test
```

## Credits

The dial's drawing, the font metrics, scrolling, the weather, the clock and the background
picture (the PNG, JPEG and GIF readers, the shrinking and the video through ffmpeg), and the phone
notifications (talking to KDE Connect, the messages on the dial, and the fake KDE Connect daemon
the tests use) come from the same author's HubDeck plugin for KDE Connect,
[hubdeck-kdeconnect](https://github.com/CatJak/hubdeck-kdeconnect).

## License

Copyright (C) 2026 CatJak

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, version 3.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
[GNU General Public License](LICENSE) for more details.
