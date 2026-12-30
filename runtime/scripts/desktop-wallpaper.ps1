param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('get', 'set')]
    [string]$Action,
    [string]$MonitorId = '',
    [string]$Path = '',
    [string]$Position = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace InframeWallpaperBridge
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    [ComImport]
    [Guid("B92B56A9-8B55-4E14-9A89-0199BBB6F93B")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IDesktopWallpaper
    {
        [PreserveSig] int SetWallpaper([MarshalAs(UnmanagedType.LPWStr)] string monitorId, [MarshalAs(UnmanagedType.LPWStr)] string wallpaper);
        [PreserveSig] int GetWallpaper([MarshalAs(UnmanagedType.LPWStr)] string monitorId, out IntPtr wallpaper);
        [PreserveSig] int GetMonitorDevicePathAt(uint monitorIndex, out IntPtr monitorId);
        [PreserveSig] int GetMonitorDevicePathCount(out uint count);
        [PreserveSig] int GetMonitorRECT([MarshalAs(UnmanagedType.LPWStr)] string monitorId, out RECT displayRect);
        [PreserveSig] int SetBackgroundColor(uint color);
        [PreserveSig] int GetBackgroundColor(out uint color);
        [PreserveSig] int SetPosition(int position);
        [PreserveSig] int GetPosition(out int position);
    }

    public static class Api
    {
        [DllImport("ole32.dll")]
        private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);

        [DllImport("ole32.dll")]
        private static extern int CoCreateInstance(
            ref Guid rclsid,
            IntPtr pUnkOuter,
            uint dwClsContext,
            ref Guid riid,
            out IntPtr ppv);

        private static readonly Guid CLSID_DesktopWallpaper = new Guid("C2CF3110-460E-4FC1-B9D0-8A1C0C9CC4BD");
        private static readonly Guid IID_IDesktopWallpaper = new Guid("B92B56A9-8B55-4E14-9A89-0199BBB6F93B");

        private static void Check(int hr)
        {
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
        }

        private static IDesktopWallpaper Create()
        {
            // COINIT_MULTITHREADED; accept RPC_E_CHANGED_MODE when PowerShell already initialized an STA.
            CoInitializeEx(IntPtr.Zero, 0);
            Guid clsid = CLSID_DesktopWallpaper;
            Guid iid = IID_IDesktopWallpaper;
            IntPtr ppv;
            Check(CoCreateInstance(ref clsid, IntPtr.Zero, 23, ref iid, out ppv));
            try
            {
                object instance = Marshal.GetObjectForIUnknown(ppv);
                return (IDesktopWallpaper)instance;
            }
            finally
            {
                Marshal.Release(ppv);
            }
        }

        public static string[] MonitorIds()
        {
            IDesktopWallpaper wallpaper = Create();
            uint count;
            Check(wallpaper.GetMonitorDevicePathCount(out count));
            string[] ids = new string[count];
            for (uint index = 0; index < count; index++)
            {
                IntPtr rawId;
                Check(wallpaper.GetMonitorDevicePathAt(index, out rawId));
                try
                {
                    ids[index] = Marshal.PtrToStringUni(rawId) ?? "";
                }
                finally
                {
                    if (rawId != IntPtr.Zero) Marshal.FreeCoTaskMem(rawId);
                }
            }
            return ids;
        }

        public static string GetWallpaperFor(string monitorId)
        {
            IDesktopWallpaper wallpaper = Create();
            IntPtr rawPath;
            Check(wallpaper.GetWallpaper(monitorId, out rawPath));
            try
            {
                return Marshal.PtrToStringUni(rawPath) ?? "";
            }
            finally
            {
                if (rawPath != IntPtr.Zero) Marshal.FreeCoTaskMem(rawPath);
            }
        }

        public static void SetWallpaperFor(string monitorId, string wallpaperPath)
        {
            IDesktopWallpaper wallpaper = Create();
            Check(wallpaper.SetWallpaper(monitorId, wallpaperPath));
        }

        public static string GetPositionName()
        {
            IDesktopWallpaper wallpaper = Create();
            int position;
            Check(wallpaper.GetPosition(out position));
            switch (position)
            {
                case 0: return "center";
                case 1: return "tile";
                case 2: return "stretch";
                case 3: return "fit";
                case 4: return "fill";
                case 5: return "span";
                default: throw new InvalidOperationException("unknown wallpaper position: " + position);
            }
        }

        public static int ParsePositionName(string name)
        {
            string lower = (name ?? "").Trim().ToLowerInvariant();
            switch (lower)
            {
                case "center": return 0;
                case "tile": return 1;
                case "stretch": return 2;
                case "fit": return 3;
                case "fill": return 4;
                case "span": return 5;
                default: throw new InvalidOperationException("WALLPAPER_INVALID_REQUEST: unknown wallpaper position: " + name);
            }
        }

        public static void SetPositionByName(string name)
        {
            int position = ParsePositionName(name);
            IDesktopWallpaper wallpaper = Create();
            Check(wallpaper.SetPosition(position));
        }
    }
}
'@

try {
    if ($Action -eq 'get') {
        $ids = @([InframeWallpaperBridge.Api]::MonitorIds())
        if ($ids.Count -eq 0) {
            throw 'WALLPAPER_DESKTOP_UNAVAILABLE: IDesktopWallpaper reported zero monitors'
        }
        $effectiveMonitorId = $null
        $selectedIds = @($ids)
        if ($MonitorId -ne '') {
            if ($selectedIds -notcontains $MonitorId) {
                throw "WALLPAPER_MONITOR_NOT_FOUND: no such monitor id: $MonitorId (available: $($ids -join ', '))"
            }
            $selectedIds = @($MonitorId)
            $effectiveMonitorId = $MonitorId
        }
        $paths = @()
        foreach ($id in $selectedIds) {
            $paths += ,([string][InframeWallpaperBridge.Api]::GetWallpaperFor([string]$id))
        }
        if ($paths.Count -eq 0) {
            throw 'WALLPAPER_SOURCE_MISSING: IDesktopWallpaper returned no wallpaper source path'
        }
        if ($effectiveMonitorId -eq $null) {
            $reference = $paths[0]
            for ($index = 1; $index -lt $paths.Count; $index++) {
                if (-not [string]::Equals($paths[$index], $reference, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "WALLPAPER_MONITOR_ID_REQUIRED: monitors have different wallpapers; pass -MonitorId (available: $($ids -join ', '))"
                }
            }
        }
        $positionName = [InframeWallpaperBridge.Api]::GetPositionName()
        $result = [ordered]@{
            ok = $true
            monitorId = $effectiveMonitorId
            wallpaperPath = $paths[0]
            position = $positionName
        }
        [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress -Depth 4))
        exit 0
    }

    if ($Action -eq 'set') {
        if ($Path -eq '' -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
            throw "WALLPAPER_SOURCE_MISSING: wallpaper file does not exist: $Path"
        }
        $resolvedPath = (Resolve-Path -LiteralPath $Path).ProviderPath
        if ($Position -ne '') {
            [InframeWallpaperBridge.Api]::ParsePositionName($Position) | Out-Null
        }
        $ids = @([InframeWallpaperBridge.Api]::MonitorIds())
        if ($ids.Count -eq 0) {
            throw 'WALLPAPER_DESKTOP_UNAVAILABLE: IDesktopWallpaper reported zero monitors'
        }
        if ($MonitorId -ne '') {
            if ($ids -notcontains $MonitorId) {
                throw "WALLPAPER_MONITOR_NOT_FOUND: no such monitor id: $MonitorId (available: $($ids -join ', '))"
            }
            [InframeWallpaperBridge.Api]::SetWallpaperFor($MonitorId, $resolvedPath)
        } else {
            foreach ($id in $ids) {
                [InframeWallpaperBridge.Api]::SetWallpaperFor([string]$id, $resolvedPath)
            }
        }
        if ($Position -ne '') {
            [InframeWallpaperBridge.Api]::SetPositionByName($Position)
        }
        $effectiveMonitorId = if ($MonitorId -ne '') { $MonitorId } else { $null }
        $result = [ordered]@{
            ok = $true
            monitorId = $effectiveMonitorId
            wallpaperPath = $resolvedPath
            position = if ($Position -ne '') { $Position.Trim().ToLowerInvariant() } else { $null }
        }
        [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress -Depth 4))
        exit 0
    }

    throw "WALLPAPER_INVALID_REQUEST: unsupported wallpaper helper action: $Action"
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
