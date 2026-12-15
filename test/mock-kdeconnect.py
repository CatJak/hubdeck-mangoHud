#!/usr/bin/env python3
"""A stand-in for the KDE Connect daemon on the session bus, for testing without a phone.

Serves the parts of org.kde.kdeconnect the plugin uses, for one phone with id "phone1".
Reads commands on stdin to fake phone events:
  battery <percent> <charging 0|1>   ring <name>   missed <name>   answered
  notify <id> <app> <title>          sticky <id> <app> <title> (can't be dismissed)
  unnotify <id>                      reachable <0|1>
  flood <id> <times> (that notification is updated that many times at once)
  signal <type> <strength>           media <playing 0|1> <title>|<artist>
A title may carry the text after a "|": notify n1 Messages Mum|Dinner on Sunday?
Also plays a computer media player (org.mpris.MediaPlayer2.mock) and the phone's media volume.
Like the real daemon, "ring" sends callReceived("callReceived", ...) and "answered" closes the
call's desktop notification (a CloseNotification call), which is all the daemon does then.
Logs each method the plugin calls to stdout as "CALL <member> <args>", and each time a
notification is read as "CALL read <id>".
Needs: pip install dbus-next
"""
import asyncio
import sys

from dbus_next import Message
from dbus_next.aio import MessageBus
from dbus_next.service import ServiceInterface, dbus_property, method, signal, PropertyAccess

DEV = "phone1"
BASE = f"/modules/kdeconnect/devices/{DEV}"


def log(*a):
    print("CALL", *a, flush=True)


class Daemon(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.daemon")

    @method()
    def devices(self, onlyReachable: "b", onlyPaired: "b") -> "as":
        return [DEV] if (state["reachable"] or not onlyReachable) else []

    @method()
    def deviceNames(self, onlyReachable: "b", onlyPaired: "b") -> "a{ss}":
        return {DEV: "Pixel"} if (state["reachable"] or not onlyReachable) else {}

    @signal()
    def deviceListChanged(self):
        pass


class Device(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device")

    @dbus_property(access=PropertyAccess.READ, name="name")
    def device_name(self) -> "s":
        return "Pixel"

    @dbus_property(access=PropertyAccess.READ)
    def isReachable(self) -> "b":
        return state["reachable"]

    @signal()
    def reachableChanged(self, r) -> "b":
        return r


class Battery(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.battery")

    @dbus_property(access=PropertyAccess.READ)
    def charge(self) -> "i":
        return state["charge"]

    @dbus_property(access=PropertyAccess.READ)
    def isCharging(self) -> "b":
        return state["charging"]

    @signal()
    def refreshed(self, c, n) -> "bi":
        return [c, n]


class Telephony(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.telephony")

    @signal()
    def callReceived(self, e, n, c) -> "sss":
        return [e, n, c]


class FindMyPhone(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.findmyphone")

    @method()
    def ring(self):
        log("ring")


class Clipboard(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.clipboard")

    @method()
    def sendClipboard(self):
        log("sendClipboard")


class Notifications(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.notifications")

    @method()
    def activeNotifications(self) -> "as":
        return list(state["notes"])

    @signal()
    def notificationPosted(self, i) -> "s":
        return i

    @signal()
    def notificationRemoved(self, i) -> "s":
        return i

    @signal()
    def notificationUpdated(self, i) -> "s":
        return i


class Note(ServiceInterface):
    def __init__(self, nid, app, title, dismissable=True):
        super().__init__("org.kde.kdeconnect.device.notifications.notification")
        title, _, text = title.partition("|")
        self.nid, self._app, self._title, self._text, self._dismissable = nid, app, title, text or "body", dismissable

    @dbus_property(access=PropertyAccess.READ)
    def appName(self) -> "s":
        log("read", self.nid)
        return self._app

    @dbus_property(access=PropertyAccess.READ)
    def title(self) -> "s":
        return self._title

    @dbus_property(access=PropertyAccess.READ)
    def text(self) -> "s":
        return self._text

    @dbus_property(access=PropertyAccess.READ)
    def dismissable(self) -> "b":
        return self._dismissable

    @method()
    def dismiss(self):
        log("dismiss", self.nid)
        if self._dismissable:  # like the real one: a no-op for notes the phone keeps
            loop.call_soon(remove_note, self.nid)


class NotificationServer(ServiceInterface):
    """The desktop's notification server, so the daemon has someone to close its notification with."""

    def __init__(self):
        super().__init__("org.freedesktop.Notifications")

    @method()
    def CloseNotification(self, id: "u"):
        pass


class Connectivity(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.connectivity_report")

    @dbus_property(access=PropertyAccess.READ)
    def cellularNetworkType(self) -> "s":
        return state["network"][0]

    @dbus_property(access=PropertyAccess.READ)
    def cellularNetworkStrength(self) -> "i":
        return state["network"][1]

    @signal()
    def refreshed(self, t, s) -> "si":
        return [t, s]


class MprisRemote(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.mprisremote")

    @dbus_property(access=PropertyAccess.READWRITE)
    def volume(self) -> "i":
        return state["phone_volume"]

    @volume.setter
    def volume(self, v: "i"):
        state["phone_volume"] = v
        log("phonevolume", v)

    @dbus_property(access=PropertyAccess.READ)
    def player(self) -> "s":
        return state["media"]["player"]

    @dbus_property(access=PropertyAccess.READ)
    def isPlaying(self) -> "b":
        return state["media"]["playing"]

    @dbus_property(access=PropertyAccess.READ, name="title")
    def song_title(self) -> "s":
        return state["media"]["title"]

    @dbus_property(access=PropertyAccess.READ)
    def artist(self) -> "s":
        return state["media"]["artist"]

    @method()
    def sendAction(self, action: "s"):
        log("media", action)

    @signal()
    def propertiesChanged(self):
        pass


class Player(ServiceInterface):
    """A media player on the computer."""

    def __init__(self):
        super().__init__("org.mpris.MediaPlayer2.Player")

    @dbus_property(access=PropertyAccess.READ)
    def PlaybackStatus(self) -> "s":
        return "Paused"

    @method()
    def PlayPause(self):
        log("PlayPause")


class Conversations(ServiceInterface):
    def __init__(self):
        super().__init__("org.kde.kdeconnect.device.conversations")

    # the real one takes a list of (s) structs; kdeconnect-cli builds it, the plugin uses the cli
    @method()
    def sendWithoutConversation(self, addresses: "av", text: "s", attachments: "av"):
        log("sms", text)


state = {"reachable": True, "charge": 80, "charging": False, "notes": {}, "network": ["LTE", 3], "phone_volume": 50, "media": {"player": "", "playing": False, "title": "", "artist": ""}}
bus = None
ifaces = {}
loop = None


def remove_note(nid):
    if nid in state["notes"]:
        bus.unexport(f"{BASE}/notifications/{nid}")
        del state["notes"][nid]
        ifaces["notes"].notificationRemoved(nid)


async def stdin_lines():
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    while line := await reader.readline():
        yield line.decode().strip().split(" ", 3)


async def main():
    global bus, loop
    loop = asyncio.get_running_loop()
    bus = await MessageBus().connect()
    ifaces.update(daemon=Daemon(), device=Device(), battery=Battery(), tel=Telephony(), notes=Notifications())
    bus.export("/modules/kdeconnect", ifaces["daemon"])
    bus.export(BASE, ifaces["device"])
    bus.export(f"{BASE}/battery", ifaces["battery"])
    bus.export(f"{BASE}/telephony", ifaces["tel"])
    bus.export(f"{BASE}/findmyphone", FindMyPhone())
    bus.export(f"{BASE}/clipboard", Clipboard())
    bus.export(f"{BASE}/notifications", ifaces["notes"])
    bus.export(BASE, Conversations())
    ifaces["net"] = Connectivity()
    bus.export(f"{BASE}/connectivity_report", ifaces["net"])
    ifaces["media"] = MprisRemote()
    bus.export(f"{BASE}/mprisremote", ifaces["media"])
    desktop = await MessageBus().connect()
    desktop.export("/org/freedesktop/Notifications", NotificationServer())
    desktop.export("/org/mpris/MediaPlayer2", Player())
    await desktop.request_name("org.mpris.MediaPlayer2.mock")
    await desktop.request_name("org.freedesktop.Notifications")
    await bus.request_name("org.kde.kdeconnect")
    print("READY", flush=True)
    async for cmd in stdin_lines():
        match cmd:
            case ["battery", pct, chg]:
                state["charge"], state["charging"] = int(pct), chg == "1"
                ifaces["battery"].refreshed(state["charging"], state["charge"])
            case ["ring", name]:
                ifaces["tel"].callReceived("callReceived", "+100", name)
            case ["missed", name]:
                ifaces["tel"].callReceived("missedCall", "+100", name)
            case ["answered"]:
                await bus.call(Message(destination="org.freedesktop.Notifications", path="/org/freedesktop/Notifications",
                                       interface="org.freedesktop.Notifications", member="CloseNotification",
                                       signature="u", body=[7]))
            case ["notify" | "sticky" as kind, nid, app, title]:
                note = Note(nid, app, title, dismissable=kind == "notify")
                state["notes"][nid] = note
                bus.export(f"{BASE}/notifications/{nid}", note)
                ifaces["notes"].notificationPosted(nid)
            case ["unnotify", nid]:
                remove_note(nid)
            case ["flood", nid, times]:
                for _ in range(int(times)):
                    ifaces["notes"].notificationUpdated(nid)
            case ["signal", kind, strength]:
                state["network"] = [kind, int(strength)]
                ifaces["net"].refreshed(kind, int(strength))
            case ["media", playing, *words]:
                title, _, artist = " ".join(words).partition("|")
                state["media"] = {"player": "Spotify", "playing": playing == "1", "title": title, "artist": artist}
                ifaces["media"].propertiesChanged()
            case ["reachable", r]:
                state["reachable"] = r == "1"
                ifaces["device"].reachableChanged(state["reachable"])
                ifaces["daemon"].deviceListChanged()
        print("OK", *cmd, flush=True)


asyncio.run(main())
