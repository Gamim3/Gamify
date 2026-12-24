#!/usr/bin/env python3
"""
Dedicated org.mpris.MediaPlayer2.gamify D-Bus bridge for Gamify Desktop / Flatpak.

Why a dedicated bus name instead of Chromium's built-in MPRIS2?
Chromium always registers as `org.mpris.MediaPlayer2.chromium.instance<PID>`,
which KDE Connect intentionally blacklists whenever `plasma-browser-integration`
is running. Owning `org.mpris.MediaPlayer2.gamify` with Identity="Gamify" makes
KDE Connect, KDE Plasma, GNOME, Waybar, and playerctl all discover and control
Gamify as a first-class native music player.
"""

import atexit
import base64
import hashlib
import json
import os
import shutil
import ssl
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

from gi.repository import Gio, GLib

BUS_NAME = "org.mpris.MediaPlayer2.gamify"
OBJECT_PATH = "/org/mpris/MediaPlayer2"

INTROSPECTION_XML = """
<node>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <method name="Seek">
      <arg name="Offset" type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg name="TrackId" type="o" direction="in"/>
      <arg name="Position" type="x" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg name="Position" type="x"/>
    </signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="readwrite"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Volume" type="d" access="readwrite"/>
    <property name="Position" type="x" access="read"/>
    <property name="MinimumRate" type="d" access="read"/>
    <property name="MaximumRate" type="d" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
  </interface>
</node>
"""


def emit_cmd(action: str, **extra):
    payload = {"action": action, **extra}
    try:
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


class GamifyMprisService:
    def __init__(self):
        self.conn = None
        self.reg_id = 0
        self.state = {
            "trackId": "",
            "title": "",
            "artist": "",
            "album": "",
            "coverArtUrl": "",
            "durationSec": 0.0,
            "positionSec": 0.0,
            "isPlaying": False,
            "volume": 1.0,
        }
        self.last_pos_ts = time.monotonic()
        self.cached_art_url = ""
        self.cached_art_file = ""
        self.art_dir = self._init_art_dir()
        self.node_info = Gio.DBusNodeInfo.new_for_xml(INTROSPECTION_XML)

    def _init_art_dir(self) -> str:
        # In Flatpak, XDG_RUNTIME_DIR is sandboxed; prefer XDG_CACHE_HOME (host-accessible
        # at ~/.var/app/<id>/cache) so host KDE Plasma / KDE Connect can read file:// artUrls.
        flatpak_id = os.environ.get("FLATPAK_ID", "").strip()
        if flatpak_id:
            cache_home = os.environ.get("XDG_CACHE_HOME", "").strip() or os.path.expanduser("~/.cache")
            target = os.path.join(cache_home, "gamify-mpris")
            try:
                os.makedirs(target, mode=0o755, exist_ok=True)
                os.chmod(target, 0o755)
                return target
            except Exception:
                pass
        runtime_dir = os.environ.get("XDG_RUNTIME_DIR", "").strip()
        if runtime_dir and os.path.isdir(runtime_dir):
            target = os.path.join(runtime_dir, "gamify-mpris")
            try:
                os.makedirs(target, mode=0o755, exist_ok=True)
                os.chmod(target, 0o755)
                return target
            except Exception:
                pass
        tmp_dir = tempfile.mkdtemp(prefix="gamify-mpris-")
        try:
            os.chmod(tmp_dir, 0o755)
        except Exception:
            pass
        atexit.register(lambda d=tmp_dir: shutil.rmtree(d, ignore_errors=True))
        return tmp_dir

    def current_position_us(self) -> int:
        pos = float(self.state.get("positionSec") or 0.0)
        if self.state.get("isPlaying"):
            pos += max(0.0, time.monotonic() - self.last_pos_ts)
        dur = float(self.state.get("durationSec") or 0.0)
        if dur > 0:
            pos = min(pos, dur)
        return max(0, int(pos * 1_000_000))

    def build_metadata_dict(self) -> dict:
        tid = self.state.get("trackId") or "none"
        safe_tid = "".join(c if c.isalnum() else "_" for c in str(tid))[:48] or "none"
        meta = {
            "mpris:trackid": GLib.Variant("o", f"/dev/emify/client/track/{safe_tid}"),
        }
        dur = float(self.state.get("durationSec") or 0.0)
        if dur > 0:
            meta["mpris:length"] = GLib.Variant("x", int(dur * 1_000_000))
        title = (self.state.get("title") or "").strip()
        if title:
            meta["xesam:title"] = GLib.Variant("s", title)
        artist = (self.state.get("artist") or "").strip()
        if artist:
            meta["xesam:artist"] = GLib.Variant("as", [artist])
        album = (self.state.get("album") or "").strip()
        if album:
            meta["xesam:album"] = GLib.Variant("s", album)
        if self.cached_art_file and os.path.isfile(self.cached_art_file):
            meta["mpris:artUrl"] = GLib.Variant("s", f"file://{self.cached_art_file}")
        return meta

    def playback_status(self) -> str:
        if not self.state.get("title"):
            return "Stopped"
        return "Playing" if self.state.get("isPlaying") else "Paused"

    def handle_method_call(
        self, connection, sender, object_path, interface_name, method_name, parameters, invocation
    ):
        if interface_name == "org.mpris.MediaPlayer2":
            if method_name == "Raise":
                emit_cmd("raise")
            elif method_name == "Quit":
                emit_cmd("quit")
            invocation.return_value(None)
            return

        if interface_name == "org.mpris.MediaPlayer2.Player":
            if method_name == "Play":
                emit_cmd("play")
            elif method_name == "Pause":
                emit_cmd("pause")
            elif method_name == "PlayPause":
                emit_cmd("toggle_play")
            elif method_name == "Stop":
                emit_cmd("stop")
            elif method_name == "Next":
                emit_cmd("next")
            elif method_name == "Previous":
                emit_cmd("prev")
            elif method_name == "Seek":
                offset_us = parameters.unpack()[0]
                emit_cmd("seek_offset", offsetSec=float(offset_us) / 1_000_000.0)
            elif method_name == "SetPosition":
                _track_id, pos_us = parameters.unpack()
                emit_cmd("seek", positionSec=max(0.0, float(pos_us) / 1_000_000.0))
            invocation.return_value(None)

    def handle_get_property(self, connection, sender, object_path, interface_name, property_name):
        if interface_name == "org.mpris.MediaPlayer2":
            if property_name == "CanQuit":
                return GLib.Variant("b", True)
            if property_name == "CanRaise":
                return GLib.Variant("b", True)
            if property_name == "HasTrackList":
                return GLib.Variant("b", False)
            if property_name == "Identity":
                return GLib.Variant("s", "Gamify")
            if property_name == "DesktopEntry":
                return GLib.Variant("s", "dev.emify.client")
            if property_name == "SupportedUriSchemes":
                return GLib.Variant("as", ["http", "https", "file"])
            if property_name == "SupportedMimeTypes":
                return GLib.Variant(
                    "as", ["audio/mpeg", "audio/flac", "audio/ogg", "audio/opus", "audio/mp4"]
                )
        elif interface_name == "org.mpris.MediaPlayer2.Player":
            if property_name == "PlaybackStatus":
                return GLib.Variant("s", self.playback_status())
            if property_name == "Rate":
                return GLib.Variant("d", 1.0)
            if property_name == "MinimumRate":
                return GLib.Variant("d", 1.0)
            if property_name == "MaximumRate":
                return GLib.Variant("d", 1.0)
            if property_name == "Metadata":
                return GLib.Variant("a{sv}", self.build_metadata_dict())
            if property_name == "Volume":
                return GLib.Variant("d", float(self.state.get("volume", 1.0)))
            if property_name == "Position":
                return GLib.Variant("x", self.current_position_us())
            if property_name in (
                "CanGoNext",
                "CanGoPrevious",
                "CanPlay",
                "CanPause",
                "CanSeek",
                "CanControl",
            ):
                return GLib.Variant("b", True)
        return None

    def handle_set_property(
        self, connection, sender, object_path, interface_name, property_name, value
    ):
        if interface_name == "org.mpris.MediaPlayer2.Player" and property_name == "Volume":
            vol = max(0.0, min(1.0, float(value.unpack())))
            self.state["volume"] = vol
            emit_cmd("set_volume", volume=vol)
            return True
        return False

    def emit_properties_changed(self, changed: dict):
        if not self.conn or not changed:
            return
        try:
            self.conn.emit_signal(
                None,
                OBJECT_PATH,
                "org.freedesktop.DBus.Properties",
                "PropertiesChanged",
                GLib.Variant(
                    "(sa{sv}as)",
                    ("org.mpris.MediaPlayer2.Player", changed, []),
                ),
            )
        except Exception:
            pass

    def _detect_img_ext(self, data: bytes) -> str:
        if len(data) < 16:
            return ""
        if data.startswith(b"\x89PNG"):
            return "png"
        if data.startswith(b"\xff\xd8\xff"):
            return "jpg"
        if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            return "webp"
        if data.startswith(b"GIF8"):
            return "gif"
        return ""

    def _write_art_bytes(self, key: str, data: bytes) -> str:
        ext = self._detect_img_ext(data)
        if not ext:
            return ""
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]
        out_path = os.path.join(self.art_dir, f"art-{digest}.{ext}")
        fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            os.chmod(out_path, 0o644)
        except Exception:
            pass
        return out_path

    def fetch_cover_art_async(self, url: str):
        if not url:
            return

        # Support local file:// paths directly
        if url.startswith("file://"):
            local_path = urllib.parse.unquote(url[7:])
            if os.path.isfile(local_path):
                self.cached_art_url = url
                self.cached_art_file = local_path
                self.emit_properties_changed(
                    {"Metadata": GLib.Variant("a{sv}", self.build_metadata_dict())}
                )
            return

        # Support data:image/...;base64,... inline covers directly
        if url.startswith("data:image/") and ";base64," in url:
            try:
                b64 = url.split(";base64,", 1)[1]
                data = base64.b64decode(b64)
                out_path = self._write_art_bytes(url[:128], data)
                if out_path:
                    self.cached_art_url = url
                    self.cached_art_file = out_path
                    self.emit_properties_changed(
                        {"Metadata": GLib.Variant("a{sv}", self.build_metadata_dict())}
                    )
            except Exception:
                pass
            return

        if not (url.startswith("http://") or url.startswith("https://")):
            return

        def worker():
            # Try standard TLS first, then retry once (with relaxed TLS for self-signed LAN servers)
            attempts = [None, ssl._create_unverified_context()]
            data = b""
            for idx, ctx in enumerate(attempts):
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": "Gamify/2.7"})
                    kwargs = {"timeout": 8}
                    if ctx is not None and url.startswith("https://"):
                        kwargs["context"] = ctx
                    with urllib.request.urlopen(req, **kwargs) as resp:
                        data = resp.read(5 * 1024 * 1024)
                    if len(data) >= 128 and self._detect_img_ext(data):
                        break
                    data = b""
                except Exception:
                    data = b""
                    if idx == 0:
                        time.sleep(0.35)
            if not data:
                return
            try:
                out_path = self._write_art_bytes(url, data)
                if not out_path:
                    return

                def on_done():
                    if self.state.get("coverArtUrl") == url:
                        self.cached_art_url = url
                        self.cached_art_file = out_path
                        self.emit_properties_changed(
                            {"Metadata": GLib.Variant("a{sv}", self.build_metadata_dict())}
                        )
                    return False

                GLib.idle_add(on_done)
            except Exception:
                pass

        threading.Thread(target=worker, daemon=True).start()

    def apply_state(self, incoming: dict):
        prev_status = self.playback_status()
        prev_tid = self.state.get("trackId")
        prev_title = self.state.get("title")
        prev_art_file = self.cached_art_file
        prev_pos = self.current_position_us()

        for k in (
            "trackId",
            "title",
            "artist",
            "album",
            "coverArtUrl",
            "coverArtFile",
            "durationSec",
            "positionSec",
            "isPlaying",
            "volume",
        ):
            if k in incoming and incoming[k] is not None:
                self.state[k] = incoming[k]
        self.last_pos_ts = time.monotonic()

        art_file = (self.state.get("coverArtFile") or "").strip()
        art_url = (self.state.get("coverArtUrl") or "").strip()
        if art_file and os.path.isfile(art_file):
            self.cached_art_url = art_url or f"file://{art_file}"
            self.cached_art_file = art_file
        elif art_url and art_url != self.cached_art_url:
            if self.state.get("trackId") != prev_tid:
                self.cached_art_file = ""
            self.fetch_cover_art_async(art_url)
        elif not art_url and not art_file:
            self.cached_art_url = ""
            self.cached_art_file = ""

        changed = {}
        new_status = self.playback_status()
        if new_status != prev_status:
            changed["PlaybackStatus"] = GLib.Variant("s", new_status)
        if (
            self.state.get("trackId") != prev_tid
            or self.state.get("title") != prev_title
            or self.cached_art_file != prev_art_file
        ):
            changed["Metadata"] = GLib.Variant("a{sv}", self.build_metadata_dict())
        if changed:
            self.emit_properties_changed(changed)

        new_pos = self.current_position_us()
        if abs(new_pos - prev_pos) > 1_500_000 and self.conn:
            try:
                self.conn.emit_signal(
                    None,
                    OBJECT_PATH,
                    "org.mpris.MediaPlayer2.Player",
                    "Seeked",
                    GLib.Variant("(x)", (new_pos,)),
                )
            except Exception:
                pass

    def on_bus_acquired(self, connection, name):
        self.conn = connection
        for iface in self.node_info.interfaces:
            connection.register_object(
                OBJECT_PATH,
                iface,
                self.handle_method_call,
                self.handle_get_property,
                self.handle_set_property,
            )

    def start(self):
        Gio.bus_own_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            self.on_bus_acquired,
            None,
            None,
        )

        loop = GLib.MainLoop()

        def stdin_reader():
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    data = json.loads(line)
                    if isinstance(data, dict):
                        GLib.idle_add(lambda d=data: (self.apply_state(d), False)[1])
                except Exception:
                    pass
            GLib.idle_add(loop.quit)

        threading.Thread(target=stdin_reader, daemon=True).start()
        loop.run()


if __name__ == "__main__":
    GamifyMprisService().start()
