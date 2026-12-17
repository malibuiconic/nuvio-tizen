#!/usr/bin/env python3
"""LAN proxy for the Nuvio Tizen host (web/tizen/host.js).

Two jobs, both of which the TV's webview cannot do for itself:

  POST /fetch   HTTP with no CORS rules, so addon and debrid APIs work. Debrid keys can live here
                instead of on the set.
  POST /play    Turn a debrid URL into something `<video>` accepts. MP4/H.264/AAC is passed through,
                MKV/AC3/E-AC3/HEVC is remuxed (ffmpeg -c copy) into HLS and served from /hls/<id>/.
                Copy only: no transcode, so malibudev keeps up and quality is untouched.

  GET  /hls/<id>/<file>   the remux output
  GET  /health

Stdlib only, no dependencies. ffmpeg must be on PATH. LAN-facing by design; no auth.
    python3 tools/tizen_proxy.py --port 8099
"""
import argparse, base64, json, os, re, shutil, subprocess, threading, time, uuid
import urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/76.0.3809.146 Safari/537.36"
MAX_BODY = 16 * 1024 * 1024     # the bridge refuses responses over 16 MB; keep the same ceiling
HLS_ROOT = Path(os.environ.get("HLS_ROOT", "/tmp/nuvio-hls"))
HLS_TTL_S = 60 * 60 * 6         # a session's remux output lives six hours
PASSTHROUGH_EXT = (".mp4", ".m4v", ".webm", ".m3u8")


# ------------------------------------------------------------------------------- /fetch

def do_fetch(payload: dict) -> dict:
    url = payload.get("url") or ""
    if not url.startswith(("http://", "https://")):
        return {"error": "http(s) URLs only"}
    body = payload.get("body")
    if isinstance(body, str):
        body = body.encode()
    req = urllib.request.Request(url, method=(payload.get("method") or "GET").upper(), data=body,
                                 headers={"User-Agent": UA, **(payload.get("headers") or {})})
    try:
        with urllib.request.urlopen(req, timeout=45) as r:
            raw = r.read(MAX_BODY + 1)
            if len(raw) > MAX_BODY:
                return {"error": "response over 16 MB"}
            return {"status": r.status, "url": r.geturl(),
                    "headers": {k.lower(): v for k, v in r.getheaders()},
                    "bodyBase64": base64.b64encode(raw).decode()}
    except urllib.error.HTTPError as e:
        # an HTTP error is a real answer to the app (403 from a debrid API must reach it)
        raw = e.read(MAX_BODY)
        return {"status": e.code, "url": url, "headers": {k.lower(): v for k, v in e.headers.items()},
                "bodyBase64": base64.b64encode(raw).decode()}
    except Exception as e:
        return {"error": str(e)}


# -------------------------------------------------------------------------------- /play

def probe(url: str, headers: dict) -> dict:
    """Container + codecs, so we only remux when we have to."""
    p = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams",
                        "-headers", "".join(f"{k}: {v}\r\n" for k, v in headers.items()), url],
                       capture_output=True, text=True, timeout=60)
    try:
        return json.loads(p.stdout or "{}")
    except ValueError:
        return {}


def start_remux(url: str, headers: dict, job: str) -> None:
    """Remux into HLS in the background; ffmpeg writes segments while the TV starts on the first one."""
    out = HLS_ROOT / job
    out.mkdir(parents=True, exist_ok=True)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    if headers:
        cmd += ["-headers", "".join(f"{k}: {v}\r\n" for k, v in headers.items())]
    cmd += ["-i", url, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
            "-f", "hls", "-hls_time", "4", "-hls_list_size", "0",
            "-hls_segment_filename", str(out / "seg%05d.ts"), str(out / "index.m3u8")]
    log = open(out / "ffmpeg.log", "w")
    subprocess.Popen(cmd, stdout=log, stderr=log)


def do_play(payload: dict) -> dict:
    url = payload.get("url") or ""
    if not url.startswith(("http://", "https://")):
        return {"error": "http(s) URLs only"}
    headers = payload.get("headers") or {}
    info = probe(url, headers)
    fmt = ((info.get("format") or {}).get("format_name") or "").lower()
    codecs = " ".join((s.get("codec_name") or "") for s in (info.get("streams") or [])).lower()
    path = urllib.parse.urlparse(url).path.lower()

    if path.endswith(".m3u8"):
        return {"playlist": url, "remuxed": False}          # already HLS
    container_ok = path.endswith(PASSTHROUGH_EXT) or "mp4" in fmt
    audio_ok = "ac3" not in codecs and "eac3" not in codecs
    if container_ok and "h264" in codecs and audio_ok:
        return {"playlist": url, "remuxed": False}          # the webview takes it as it is

    job = uuid.uuid4().hex[:12]
    start_remux(url, headers, job)
    deadline = time.time() + 20
    while time.time() < deadline:                 # wait for the playlist to exist before answering
        if (HLS_ROOT / job / "index.m3u8").exists():
            return {"playlist": f"/hls/{job}/index.m3u8", "remuxed": True}
        time.sleep(0.25)
    return {"error": "remux did not start (see ffmpeg.log)"}


def sweep() -> None:
    """Drop HLS jobs older than the TTL."""
    while True:
        cutoff = time.time() - HLS_TTL_S
        for d in HLS_ROOT.glob("*"):
            try:
                if d.is_dir() and d.stat().st_mtime < cutoff:
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass
        time.sleep(600)


# ------------------------------------------------------------------------------ handler

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, obj, status=200):
        raw = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self._cors()
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/health":
            return self._json({"ok": True, "jobs": len(list(HLS_ROOT.glob("*")))})
        m = re.fullmatch(r"/hls/([0-9a-f]+)/([A-Za-z0-9._-]+)", path)
        if not m:
            return self._json({"error": "not found"}, 404)
        f = HLS_ROOT / m.group(1) / m.group(2)
        if not f.is_file():
            return self._json({"error": "not found"}, 404)
        ctype = "application/vnd.apple.mpegurl" if f.suffix == ".m3u8" else "video/mp2t"
        raw = f.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path not in ("/fetch", "/play"):
            return self._json({"error": "not found"}, 404)
        length = int(self.headers.get("Content-Length") or 0)
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._json({"error": "bad JSON"}, 400)
        return self._json(do_fetch(payload) if path == "/fetch" else do_play(payload))

    def log_message(self, fmt, *args):
        print("%s %s" % (self.address_string(), fmt % args))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8099)
    ap.add_argument("--host", default="0.0.0.0")
    a = ap.parse_args()
    HLS_ROOT.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=sweep, daemon=True).start()
    print(f"tizen proxy on {a.host}:{a.port}, hls in {HLS_ROOT}")
    ThreadingHTTPServer((a.host, a.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
