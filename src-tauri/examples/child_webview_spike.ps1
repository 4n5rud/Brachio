# Win32 probes for the child web view spike. They only read window state and never activate a window.
#   watch   -LogPath <file>                  until killed, counts samples where a spike process is in front
#   windows -TargetId <pid>                  lists the host window's direct children, topmost first
#   capture -TargetId <pid> -LogPath <png>   saves the composed window with PrintWindow
param(
    [Parameter(Mandatory)] [ValidateSet('watch', 'windows', 'capture')] [string] $Mode,
    [int] $TargetId,
    [string] $LogPath
)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
public static class Probe {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    public static IntPtr Host(int id) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) => {
            uint owner; GetWindowThreadProcessId(h, out owner);
            var title = new StringBuilder(256); GetWindowText(h, title, 256);
            if (owner == id && title.ToString() == "child web view spike") { found = h; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static List<string> Children(IntPtr host) {
        var origin = new Point(0, 0); ClientToScreen(host, ref origin);
        var list = new List<string>();
        for (var h = GetWindow(host, 5); h != IntPtr.Zero; h = GetWindow(h, 2)) {
            RECT r; GetWindowRect(h, out r);
            var name = new StringBuilder(128); GetClassName(h, name, 128);
            list.Add(String.Format("{0} visible={1} at {2},{3} size {4}x{5}",
                name, IsWindowVisible(h), r.L - origin.X, r.T - origin.Y, r.R - r.L, r.B - r.T));
        }
        return list;
    }

    public static void Capture(IntPtr host, string path) {
        RECT r; GetWindowRect(host, out r);
        using (var image = new Bitmap(r.R - r.L, r.B - r.T))
        using (var graphics = Graphics.FromImage(image)) {
            var dc = graphics.GetHdc();
            PrintWindow(host, dc, 2);
            graphics.ReleaseHdc(dc);
            image.Save(path);
        }
    }
}
'@
[void] [Probe]::SetProcessDpiAwarenessContext([IntPtr] -4)

if ($Mode -eq 'watch') {
    $samples = 0
    $owned = 0
    while ($true) {
        $owner = [uint32] 0
        [void] [Probe]::GetWindowThreadProcessId([Probe]::GetForegroundWindow(), [ref] $owner)
        $samples++
        if ((Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName -eq 'child_webview_spike') { $owned++ }
        Set-Content -Path $LogPath -Value "samples=$samples foreground_owned=$owned"
        Start-Sleep -Milliseconds 50
    }
    return
}

$window = [Probe]::Host($TargetId)
if ($window -eq [IntPtr]::Zero) { throw 'host window not found' }
if ($Mode -eq 'windows') { [Probe]::Children($window) } else { [Probe]::Capture($window, $LogPath) }
