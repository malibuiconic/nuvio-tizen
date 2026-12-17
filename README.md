# nuvio-tizen

Nuvio on a Tizen 6 TV (Samsung Q60A, Chromium 76), as a TizenBrew app module.

Upstream is [sharktie/nuvio-uwp-vlc](https://github.com/sharktie/nuvio-uwp-vlc) (GPL-3.0): the same
`web/` client, with the UWP host's message bridge replaced by `web/tizen/host.js`. The bridge contract
is unchanged — see upstream `docs/bridge.md` — so the UI does not know the difference.

**What the host swaps:**

| Xbox host (Windows) | Tizen host |
|---|---|
| `net.fetch` through WebView2 (no CORS) | `net.fetch` to `tools/tizen_proxy.py` on the LAN |
| `player.*` to LibVLC (any container, AC3, HEVC) | `player.*` to `<video>`; the proxy remuxes MKV/AC3 into HLS |
| controller events | remote keycodes (OK/BACK/colours) |
| `app.textInput` → on-screen keyboard dialog | `window.prompt()` (Tizen's own keyboard) |

Remuxing is `ffmpeg -c copy`: no transcode, no quality loss, CPU-light. HEVC titles stay HEVC, so a
set without HEVC support in the webview will still fall over — transcoding those needs a GPU host.

## Run

```bash
python3 tools/tizen_proxy.py --port 8099          # on a LAN host with ffmpeg
```

Then open the module. Without `?proxy=` it assumes `http://<page host>:8099`, which is wrong for a
TizenBrew app (served from `127.0.0.1:8081`), so pass it explicitly:

```
web/index.html?proxy=http%3A%2F%2F192.168.0.16%3A8099
```

`?tizenHost` forces the host in a desktop browser; the web app's own `?mockNative` takes precedence
and pretends to be the Xbox app, which is the easiest way to check the UI without a TV.

## Known gaps

- No torrent engine: debrid and direct HTTP streams only, same as upstream.
- HEVC, Dolby Vision and TrueHD are passed through, not converted — playback depends on the TV.
- Subtitle tracks only as far as `<video>`'s `textTracks`; upstream's ASS renderer is not wired in.
- The proxy is unauthenticated and LAN-facing. Debrid keys are per-request headers for now; they
  belong in the proxy config so they leave the TV.

## Licence

GPL-3.0, inherited. `web/` is upstream's work; `web/tizen/host.js` and `tools/tizen_proxy.py` are ours.
