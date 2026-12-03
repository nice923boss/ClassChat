# Native file / folder picker for the (windowless) node server.
# Prints a JSON array of absolute paths ([] when cancelled). ASCII-only on purpose:
# Windows PowerShell 5.1 reads BOM-less scripts as ANSI, so UI text comes in via -Title.
# Uses the modern IFileOpenDialog for both modes (multi-select files, or multi-select folders;
# WinForms' FolderBrowserDialog is the old tree view on .NET Framework).
# A hidden TopMost owner form is pushed to the foreground first (AttachThreadInput), so the
# dialog does not open behind the browser.
param(
  [ValidateSet('files', 'folder')][string]$Mode = 'files',
  [string]$Title = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class CcPick {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  public static bool Activate(IntPtr h) {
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

  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogCoClass {}

  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int fdap);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
    void GetResults(out IShellItemArray ppenum);
    void GetSelectedItems(out IShellItemArray ppsai);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, out IntPtr ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [ComImport, Guid("b63ea76d-1f85-456f-a19c-48159efa858b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemArray {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppvOut);
    void GetPropertyStore(int flags, ref Guid riid, out IntPtr ppv);
    void GetPropertyDescriptionList(IntPtr keyType, ref Guid riid, out IntPtr ppv);
    void GetAttributes(int dwAttribFlags, uint sfgaoMask, out uint psfgaoAttribs);
    void GetCount(out uint pdwNumItems);
    void GetItemAt(uint dwIndex, out IShellItem ppsi);
    void EnumItems(out IntPtr ppenumShellItems);
  }

  const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_ALLOWMULTISELECT = 0x200,
             FOS_PATHMUSTEXIST = 0x800, FOS_FILEMUSTEXIST = 0x1000;
  const uint SIGDN_FILESYSPATH = 0x80058000;
  const int ERROR_CANCELLED = unchecked((int)0x800704C7);

  public static string[] Show(IntPtr owner, bool folders, string title) {
    var dlg = (IFileOpenDialog)new FileOpenDialogCoClass();
    try {
      uint opts = FOS_FORCEFILESYSTEM | FOS_ALLOWMULTISELECT | FOS_PATHMUSTEXIST;
      opts |= folders ? FOS_PICKFOLDERS : FOS_FILEMUSTEXIST;
      dlg.SetOptions(opts);
      if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
      int hr = dlg.Show(owner);
      if (hr == ERROR_CANCELLED) return new string[0];
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      IShellItemArray items;
      dlg.GetResults(out items);
      uint n;
      items.GetCount(out n);
      var paths = new List<string>();
      for (uint i = 0; i < n; i++) {
        IShellItem item;
        items.GetItemAt(i, out item);
        IntPtr p;
        item.GetDisplayName(SIGDN_FILESYSPATH, out p);
        try { paths.Add(Marshal.PtrToStringUni(p)); } finally { Marshal.FreeCoTaskMem(p); }
      }
      return paths.ToArray();
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
'@

$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.Opacity = 0
$owner.Size = New-Object System.Drawing.Size(1, 1)
# The dialog opens at the owner's top-left, so place the owner where a ~960x560 dialog ends up
# centred on the screen under the mouse (otherwise it hangs off the bottom-right corner).
$wa = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(
  ($wa.X + [Math]::Max(0, [int](($wa.Width - 960) / 2))),
  ($wa.Y + [Math]::Max(0, [int](($wa.Height - 560) / 2))))
$owner.Show()
[void][CcPick]::Activate($owner.Handle)

try {
  $paths = [CcPick]::Show($owner.Handle, ($Mode -eq 'folder'), $Title)
} finally {
  $owner.Close()
}
Write-Output (ConvertTo-Json -InputObject @($paths) -Compress)
