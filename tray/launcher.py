"""Wrapper: redirect stdout/stderr BEFORE any import (pythonw has no console)."""
import os
import runpy
import sys
import traceback

_HERE = os.path.dirname(os.path.abspath(__file__))
_LOG_DIR = os.path.join(os.path.dirname(_HERE), "logs")
os.makedirs(_LOG_DIR, exist_ok=True)
_log = open(os.path.join(_LOG_DIR, "tray.err.log"), "a", buffering=1, encoding="utf-8")

if sys.stdout is None:
    sys.stdout = _log
if sys.stderr is None:
    sys.stderr = _log

try:
    os.chdir(_HERE)
    runpy.run_path(os.path.join(_HERE, "classchat_tray.py"), run_name="__main__")
except SystemExit as e:
    _log.write(f"[launcher] SystemExit: {e}\n")
except Exception:
    traceback.print_exc(file=_log)
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(
            None, "ClassChat 托盤無法啟動，詳細原因在 logs\\tray.err.log。\n可改用 scripts\\start.ps1 啟動。", "ClassChat", 0x10
        )
    except Exception:
        pass
finally:
    _log.flush()
