"""ClassChat tray icon.

Starts ClassChat through scripts/start.ps1 (the same checks as start.bat: Node version, first-run
npm ci, the shared Cloudflare tunnel), opens the teacher console, shows whether the server and the
tunnel are up, and stops ClassChat through scripts/stop.ps1 on quit. cloudflared is never stopped:
the tunnel is shared by other sites.
"""

from __future__ import annotations

import ctypes
import logging
import subprocess
import tempfile
import threading
import urllib.request
from pathlib import Path

import pystray
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
LOG_DIR = ROOT / "logs"
ICON_FILE = ROOT / "public" / "img" / "icon-192.png"
PUBLIC_URL_FILE = ROOT / "公網網址.txt"
ADMIN_PORT = 28490
HEALTH_URL = f"http://127.0.0.1:{ADMIN_PORT}/api/admin/overview"
POLL_SECONDS = 5
NO_WINDOW = subprocess.CREATE_NO_WINDOW
MUTEX_NAME = "Local\\ClassChatTray"
ERROR_ALREADY_EXISTS = 183
MB_YESNO, MB_ICONQUESTION, MB_TOPMOST, MB_SETFOREGROUND, IDYES = 0x4, 0x20, 0x40000, 0x10000, 6

STATE_TEXT = {"starting": "啟動中…", "running": "執行中", "stopped": "已停止", "error": "啟動失敗"}
STATE_COLOR = {
    "starting": (240, 173, 40),
    "running": (46, 170, 90),
    "stopped": (150, 150, 150),
    "error": (220, 60, 60),
}

LOG_DIR.mkdir(exist_ok=True)
logging.basicConfig(
    filename=LOG_DIR / "tray.log",
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    encoding="utf-8",
)
log = logging.getLogger("classchat-tray")


def run_ps(script: str, *args: str, timeout: int = 600) -> tuple[int, str]:
    """Run one of the project's PowerShell scripts without a window; returns (exit code, output)."""
    path = SCRIPTS / script
    command = (
        "[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); "
        f"try {{ & '{path}' {' '.join(args)}; exit $LASTEXITCODE }} "
        "catch { Write-Host \"[錯誤] $($_.Exception.Message)\"; exit 1 }"
    )
    # Output goes to a temp file, not a pipe: start.ps1 launches node and cloudflared, which inherit
    # PowerShell's handles; with a pipe, reading would wait until those long-lived processes exit.
    with tempfile.TemporaryFile() as out:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            timeout=timeout,
            creationflags=NO_WINDOW,
            cwd=ROOT,
        )
        out.seek(0)
        output = out.read().decode("utf-8", "replace").strip()
    return result.returncode, output


def open_admin() -> None:
    """Open the teacher console window (Chrome/Edge app window); does not wait for it."""
    subprocess.Popen(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(SCRIPTS / "open-admin.ps1")],
        creationflags=NO_WINDOW,
        cwd=ROOT,
    )


def server_up() -> bool:
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=3) as r:
            return r.status == 200
    except OSError:
        return False


def tunnel_running() -> bool:
    out = subprocess.run(
        ["tasklist", "/FI", "IMAGENAME eq cloudflared.exe", "/NH"],
        capture_output=True,
        creationflags=NO_WINDOW,
    ).stdout.decode("cp950", "replace")
    return "cloudflared.exe" in out.lower()


def public_url() -> str | None:
    try:
        return PUBLIC_URL_FILE.read_text(encoding="utf-8").strip() or None
    except FileNotFoundError:
        return None


def error_summary(output: str) -> str:
    """The script's [錯誤] lines, else its last line, short enough for a Windows notification."""
    lines = [ln.strip() for ln in output.splitlines() if ln.strip()]
    errors = [ln for ln in lines if "[錯誤]" in ln]
    text = " ".join(errors) if errors else (lines[-1] if lines else "沒有輸出訊息")
    return text[:200]


def make_icons() -> dict[str, Image.Image]:
    base = Image.open(ICON_FILE).convert("RGBA").resize((64, 64), Image.LANCZOS)
    icons = {}
    for state, color in STATE_COLOR.items():
        img = base.copy()
        draw = ImageDraw.Draw(img)
        draw.ellipse([38, 38, 63, 63], fill=color, outline=(255, 255, 255), width=3)
        icons[state] = img
    return icons


def confirm(message: str) -> bool:
    flags = MB_YESNO | MB_ICONQUESTION | MB_TOPMOST | MB_SETFOREGROUND
    return ctypes.windll.user32.MessageBoxW(None, message, "ClassChat", flags) == IDYES


class ClassChatTray:
    def __init__(self) -> None:
        self.icons = make_icons()
        self.state = "starting"
        self.tunnel = False
        self.busy = False  # starting, restarting or quitting: a down server is expected
        self.quit_event = threading.Event()
        self.icon = pystray.Icon("ClassChat", self.icons["starting"], "ClassChat 啟動中…", self.build_menu())

    # --- state ---
    def set_state(self, state: str) -> None:
        self.state = state
        self.icon.icon = self.icons[state]
        url = public_url()
        title = f"ClassChat：{STATE_TEXT[state]}"
        if url:
            title += f"\n學員：{url}"
        self.icon.title = title
        self.icon.update_menu()

    def refresh(self) -> None:
        self.tunnel = tunnel_running()
        if self.busy:
            self.icon.update_menu()
            return
        if server_up():
            self.set_state("running")
        elif self.state == "running":
            log.warning("Server stopped unexpectedly")
            self.set_state("stopped")
            self.icon.notify("ClassChat 已停止，學員暫時連不上。可從托盤選單按「重新啟動 ClassChat」。", "ClassChat")
        else:
            self.icon.update_menu()

    def poll(self) -> None:
        while not self.quit_event.wait(POLL_SECONDS):
            try:
                self.refresh()
            except Exception:
                log.exception("Status check failed")

    # --- actions ---
    def start(self, open_console: bool) -> None:
        self.busy = True
        self.set_state("starting")
        try:
            code, output = run_ps("start.ps1", "-FromTray")
        except Exception as e:
            code, output = 1, f"[錯誤] 無法執行 start.ps1：{e}"
        log.info("start.ps1 exit %s\n%s", code, output)
        self.busy = False
        if code != 0:
            self.set_state("error")
            self.icon.notify(error_summary(output) + "（詳細內容在 logs\\tray.log）", "ClassChat 啟動失敗")
            return
        self.set_state("running" if server_up() else "error")
        if open_console:
            open_admin()

    def stop_server(self) -> bool:
        code, output = run_ps("stop.ps1", timeout=60)
        log.info("stop.ps1 exit %s\n%s", code, output)
        if code != 0:
            self.icon.notify(error_summary(output), "ClassChat 沒有完全關閉")
        return code == 0

    def restart(self) -> None:
        self.busy = True
        self.set_state("starting")
        self.stop_server()
        self.start(open_console=False)

    def quit(self) -> None:
        self.busy = True
        self.quit_event.set()
        self.set_state("starting")
        self.icon.title = "ClassChat 關閉中…"
        self.stop_server()
        self.icon.stop()

    # --- menu ---
    def on_open(self, icon: pystray.Icon, item: pystray.MenuItem) -> None:
        open_admin()

    def on_restart(self, icon: pystray.Icon, item: pystray.MenuItem) -> None:
        threading.Thread(target=self.restart, daemon=True).start()

    def on_logs(self, icon: pystray.Icon, item: pystray.MenuItem) -> None:
        subprocess.Popen(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
             str(SCRIPTS / "reveal.ps1"), "-Path", str(LOG_DIR)],
            creationflags=NO_WINDOW,
        )

    def on_quit(self, icon: pystray.Icon, item: pystray.MenuItem) -> None:
        # The dialog gets its own thread: shown inside pystray's message loop it ignores mouse clicks.
        threading.Thread(target=self.confirm_quit, daemon=True).start()

    def confirm_quit(self) -> None:
        if self.busy and self.quit_event.is_set():
            return
        if confirm("結束後學員會暫時連不上聊天室；Tunnel（cloudflared）維持執行，不影響其他網站。\n\n確定要結束 ClassChat？"):
            self.quit()

    def build_menu(self) -> pystray.Menu:
        idle = lambda item: not self.busy  # noqa: E731
        return pystray.Menu(
            pystray.MenuItem("開啟講師介面", self.on_open, default=True),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(lambda item: f"伺服器：{STATE_TEXT[self.state]}", None, enabled=False),
            pystray.MenuItem(lambda item: f"Tunnel：{'執行中' if self.tunnel else '沒有執行'}", None, enabled=False),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("重新啟動 ClassChat", self.on_restart, enabled=idle),
            pystray.MenuItem("開啟記錄檔資料夾", self.on_logs),
            pystray.MenuItem("結束 ClassChat", self.on_quit, enabled=idle),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("製作者：黃政文", None, enabled=False),
        )

    def setup(self, icon: pystray.Icon) -> None:
        icon.visible = True
        threading.Thread(target=self.start, kwargs={"open_console": True}, daemon=True).start()
        threading.Thread(target=self.poll, daemon=True).start()

    def run(self) -> None:
        log.info("=== ClassChat tray starting ===")
        self.icon.run(setup=self.setup)
        log.info("=== ClassChat tray stopped ===")


def main() -> None:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    mutex = kernel32.CreateMutexW(None, False, MUTEX_NAME)
    if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        # Already in the tray: starting again just brings up the teacher console.
        log.info("Tray already running; opening the teacher console")
        open_admin()
        return
    try:
        ClassChatTray().run()
    finally:
        kernel32.CloseHandle(ctypes.c_void_p(mutex))


if __name__ == "__main__":
    main()
