# Open a folder in Explorer and bring that window to the foreground.
# Called by the (windowless) node server. Steps follow the GBrain page windows-explorer-foreground:
# snapshot CabinetWClass windows -> open -> find the new window (or a reused one by title)
# -> AttachThreadInput + SetForegroundWindow -> guard for 2 s in case Windows hands focus back.
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CcExplorer {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder b, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder b, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  static Dictionary<IntPtr, string> Windows() {
    var found = new Dictionary<IntPtr, string>();
    var buf = new StringBuilder(512);
    EnumWindows((h, l) => {
      buf.Clear();
      GetClassNameW(h, buf, 512);
      if (buf.ToString() == "CabinetWClass" && IsWindowVisible(h)) {
        buf.Clear();
        GetWindowTextW(h, buf, 512);
        found[h] = buf.ToString();
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  static bool Shows(string title, string folder) {
    string name = Path.GetFileName(folder.TrimEnd('\\'));
    foreach (var n in new[] { name, folder }) {
      if (!string.IsNullOrEmpty(n) && (title == n || title.StartsWith(n + " - "))) return true;
    }
    return false;
  }

  static bool Activate(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    IntPtr fg = GetForegroundWindow();
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, IntPtr.Zero) : 0;
    uint me = GetCurrentThreadId();
    bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
    try {
      BringWindowToTop(h);
      return SetForegroundWindow(h);
    } finally {
      if (attached) AttachThreadInput(me, fgThread, false);
    }
  }

  public static string Show(string folder) {
    var before = new HashSet<IntPtr>(Windows().Keys);
    Process.Start("explorer.exe", "\"" + folder + "\"");
    var sw = Stopwatch.StartNew();
    IntPtr target = IntPtr.Zero;
    while (sw.ElapsedMilliseconds < 3000 && target == IntPtr.Zero) {
      var now = Windows();
      foreach (var h in now.Keys) if (!before.Contains(h)) { target = h; break; }
      if (target == IntPtr.Zero && sw.ElapsedMilliseconds >= 1000) {
        foreach (var kv in now) if (Shows(kv.Value, folder)) { target = kv.Key; break; }
      }
      if (target == IntPtr.Zero) Thread.Sleep(100);
    }
    if (target == IntPtr.Zero) return "FAIL no explorer window within 3s";
    IntPtr previous = GetForegroundWindow();
    if (!Activate(target)) return "FAIL SetForegroundWindow refused";
    int again = 0;
    var hold = Stopwatch.StartNew();
    while (hold.ElapsedMilliseconds < 2000) {
      Thread.Sleep(100);
      if (previous != target && GetForegroundWindow() == previous) { Activate(target); again++; }
    }
    return "OK foreground" + (again > 0 ? " (re-activated " + again + "x)" : "");
  }
}
'@

if (-not (Test-Path -LiteralPath $Path)) { Write-Output "FAIL path not found"; exit 1 }
Write-Output ([CcExplorer]::Show((Resolve-Path -LiteralPath $Path).ProviderPath))
