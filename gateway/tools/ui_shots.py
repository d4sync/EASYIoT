"""Screenshot the web UI with headless Chrome (CDP) — dev tool for checking the 3D views.

The agent has no screen: this is how UI work is verified (see docs/DEV_GUIDE.md §5.5).
Each step is ``name=<JS expression>``: the expression runs in the page (awaited if it returns a
Promise), then a screenshot ``<outdir>/<name>.png`` is taken. Uncaught exceptions and console
errors/warnings are printed. Chrome renders WebGL with SwiftShader (CPU): expect ~1–3 fps, so
wait for animations with ``new Promise(r => setTimeout(r, ms))`` inside the step.

    python tools/ui_shots.py "http://localhost:8091/?theme=holo#/violet" <outdir> \
        "main=new Promise(r=>setTimeout(r,3000))" \
        "panel=H3.view._zoomTo([...H3.view.devs.values()][0]); new Promise(r=>setTimeout(r,3000))"

Env: CHROME (path to chrome.exe), W / H (viewport, default 1500x950). Needs `websockets`
(already a gateway dependency).
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import sys
import time
import urllib.request
from typing import Any

import websockets

CHROME = os.environ.get("CHROME", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
PORT = 9333


def _page_ws() -> str:
    for _ in range(50):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/list", timeout=1))
            return next(t for t in tabs if t["type"] == "page")["webSocketDebuggerUrl"]
        except Exception:  # noqa: BLE001 - Chrome is still starting
            time.sleep(0.2)
    raise SystemExit("Chrome DevTools did not come up")


async def run(url: str, outdir: str, steps: list[str]) -> None:
    w, h = int(os.environ.get("W", 1500)), int(os.environ.get("H", 950))
    os.makedirs(outdir, exist_ok=True)
    chrome = subprocess.Popen(
        [CHROME, "--headless=new", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
         f"--user-data-dir={outdir}/chrome-profile", f"--window-size={w},{h}",
         f"--remote-debugging-port={PORT}", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        async with websockets.connect(_page_ws(), max_size=50_000_000) as ws:
            n = 0

            async def cmd(method: str, **params: Any) -> dict[str, Any]:
                nonlocal n
                n += 1
                await ws.send(json.dumps({"id": n, "method": method, "params": params}))
                while True:
                    m = json.loads(await ws.recv())
                    if m.get("method") == "Runtime.exceptionThrown":
                        ed = m["params"]["exceptionDetails"]
                        print("EXCEPTION", (ed.get("exception", {}).get("description") or ed.get("text", ""))[:700])
                    elif m.get("method") == "Runtime.consoleAPICalled" and m["params"]["type"] in ("error", "warning"):
                        txt = " ".join(str(a.get("value", a.get("description", "")))[:300] for a in m["params"]["args"])
                        print("CONSOLE", m["params"]["type"], txt[:600])
                    if m.get("id") == n:
                        return m.get("result", m.get("error")) or {}

            await cmd("Emulation.setDeviceMetricsOverride", width=w, height=h, deviceScaleFactor=1, mobile=False)
            await cmd("Page.enable")
            await cmd("Runtime.enable")
            await cmd("Page.navigate", url=url)
            await asyncio.sleep(6)
            for step in steps:
                name, _, expr = step.partition("=")
                if expr:
                    r = await cmd("Runtime.evaluate", expression=expr, awaitPromise=True)
                    print(name, "->", r.get("result", {}).get("value"))
                    if r.get("exceptionDetails"):
                        print(name, "JS error:", r["exceptionDetails"].get("exception", {}).get("description"))
                await asyncio.sleep(2.5)
                shot = await cmd("Page.captureScreenshot", format="png")
                with open(f"{outdir}/{name}.png", "wb") as f:
                    f.write(base64.b64decode(shot["data"]))
                print("saved", f"{outdir}/{name}.png")
    finally:
        chrome.terminate()


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    asyncio.run(run(sys.argv[1], sys.argv[2], sys.argv[3:]))
