@echo off
setlocal DisableDelayedExpansion
set "ERRORLEVEL="
set "ALIASMODE_SCRIPT=%~f0"
set "ALIASMODE_PWSH=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not exist "%ALIASMODE_PWSH%" for %%P in (pwsh.exe) do set "ALIASMODE_PWSH=%%~$PATH:P"
if not defined ALIASMODE_PWSH (
    >&2 echo PowerShell 7 or later is required. Install it or add pwsh.exe to PATH.
    pause
    exit /b 1
)
"%ALIASMODE_PWSH%" -NoLogo -NoProfile -STA -Command "if ($PSVersionTable.PSVersion.Major -lt 7) { [Console]::Error.WriteLine('PowerShell 7 or later is required.'); exit 1 }; try { $parts = [IO.File]::ReadAllText($env:ALIASMODE_SCRIPT, [Text.Encoding]::UTF8) -split '(?m)^# PowerShell payload\r?$', 2; if ($parts.Count -ne 2) { throw 'Missing payload' }; & ([scriptblock]::Create($parts[1])); Start-Sleep -Seconds 3; exit 0 } catch { [Console]::Error.WriteLine('Unable to run the AliasMode launcher.'); exit 1 }"
set "ALIASMODE_EXIT=%ERRORLEVEL%"
if "%ALIASMODE_EXIT%"=="0" exit /b 0
pause
exit /b %ALIASMODE_EXIT%

# PowerShell payload
$ErrorActionPreference = 'Stop'
$sessionId = (Get-Process -Id $PID).SessionId

function Initialize-TrayAutomation {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class AliasModeLauncherNative
{
    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X, Y;
        public uint Data, Flags, Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Type; public MouseInput Mouse; }

    private delegate bool WindowCallback(IntPtr window, IntPtr data);

    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string title);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint relation);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint relation);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPhysicalPoint(Point point);
    [DllImport("user32.dll")]
    private static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")]
    private static extern bool GetPhysicalCursorPos(out Point point);
    [DllImport("user32.dll")]
    private static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    public static int WindowProcess(IntPtr window)
    {
        int processId;
        return GetWindowThreadProcessId(window, out processId) == 0 ? 0 : processId;
    }

    public static IntPtr[] VisibleWindows(int[] processIds)
    {
        var windows = new List<IntPtr>();
        EnumWindows((window, data) => {
            if (IsWindowVisible(window) && Array.IndexOf(processIds, WindowProcess(window)) >= 0)
                windows.Add(window);
            return true;
        }, IntPtr.Zero);
        return windows.ToArray();
    }

    public static bool IsPopup(IntPtr window)
    {
        return (GetWindowLong(window, -16) & unchecked((int)0x80000000)) != 0; // WS_POPUP
    }

    public static bool HitsWindow(int x, int y, IntPtr root)
    {
        var hit = WindowFromPhysicalPoint(new Point { X = x, Y = y });
        return hit != IntPtr.Zero && (hit == root || GetAncestor(hit, 2) == root); // GA_ROOT
    }

    public static bool Click(int x, int y, IntPtr root, bool right)
    {
        Point current;
        if (!HitsWindow(x, y, root) || !SetPhysicalCursorPos(x, y) ||
            !GetPhysicalCursorPos(out current) || current.X != x || current.Y != y ||
            !HitsWindow(x, y, root))
            return false;

        var input = new Input[] {
            new Input { Mouse = new MouseInput { Flags = right ? 0x0008u : 0x0002u } },
            new Input { Mouse = new MouseInput { Flags = right ? 0x0010u : 0x0004u } }
        };
        int size = Marshal.SizeOf(typeof(Input));
        uint sent = SendInput(2, input, size);
        if (sent == 1) SendInput(1, new Input[] { input[1] }, size);
        return sent == 2;
    }
}
'@
}

function Get-AppProcesses($name) {
    Get-Process -Name $name -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -eq $sessionId }
}

function Get-VisibleElements($window, $condition) {
    if ($window -eq [IntPtr]::Zero -or -not [AliasModeLauncherNative]::IsWindowVisible($window)) { return }
    $root = [Windows.Automation.AutomationElement]::FromHandle($window)
    $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition) |
        Where-Object { -not $_.Current.IsOffscreen }
}

function Find-TrayIcon($container, $name, [switch]$classic) {
    $icons = @(Get-VisibleElements $container ([Windows.Automation.Condition]::TrueCondition) |
        Where-Object {
            $properties = $_.Current
            $properties.Name.Trim() -eq $name -and (
                $properties.AutomationId -eq 'NotifyItemIcon' -or
                $properties.ClassName -in @('NotifyIconView', 'SystemTray.NotifyIconView') -or
                ($classic -and $properties.ControlType -eq [Windows.Automation.ControlType]::Button))
        })
    if ($icons.Count -gt 1) { throw 'Ambiguous tray icon' }
    if ($icons.Count -eq 1) { return $icons[0] }
}

function Click-TrayElement($element, $shellWindow, [bool]$right) {
    $bounds = $element.Current.BoundingRectangle
    if ($bounds.IsEmpty -or $bounds.Width -lt 2 -or $bounds.Height -lt 2) { return $false }

    $x = [int][Math]::Floor($bounds.X + $bounds.Width / 2)
    $y = [int][Math]::Floor($bounds.Y + $bounds.Height / 2)
    if (-not [AliasModeLauncherNative]::HitsWindow($x, $y, $shellWindow)) { return $false }

    $hit = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($x, $y))
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    for ($depth = 0; $null -ne $hit -and $depth -lt 12; $depth++) {
        if ([Windows.Automation.Automation]::Compare($element, $hit)) {
            return [AliasModeLauncherNative]::Click($x, $y, $shellWindow, $right)
        }
        $hit = $walker.GetParent($hit)
    }
    return $false
}

function Find-OverflowIcon($name) {
    foreach ($class in @('TopLevelWindowForOverflowXamlIsland', 'NotifyIconOverflowWindow')) {
        $window = [AliasModeLauncherNative]::FindWindow($class, [NullString]::Value)
        $element = Find-TrayIcon $window $name -classic:($class -eq 'NotifyIconOverflowWindow')
        if ($null -ne $element) { return @{ Element = $element; Window = $window } }
    }
}

function Find-NotificationIcon($name) {
    $taskbar = [AliasModeLauncherNative]::FindWindow('Shell_TrayWnd', [NullString]::Value)
    $element = Find-TrayIcon $taskbar $name
    if ($null -eq $element -and $taskbar -ne [IntPtr]::Zero) {
        $classicTray = [AliasModeLauncherNative]::FindWindowEx($taskbar, [IntPtr]::Zero, 'TrayNotifyWnd', [NullString]::Value)
        $element = Find-TrayIcon $classicTray $name -classic
    }
    if ($null -ne $element) { return @{ Element = $element; Window = $taskbar } }

    $icon = Find-OverflowIcon $name
    if ($null -ne $icon) { return $icon }

    $chevrons = @(Get-VisibleElements $taskbar ([Windows.Automation.Condition]::TrueCondition) |
        Where-Object {
            $_.Current.Name.Trim() -in @('Show hidden icons', '显示隐藏的图标', 'Notification Chevron') -and
            ($_.Current.AutomationId -eq 'SystemTrayIcon' -or $_.Current.Name -eq 'Notification Chevron')
        })
    if ($chevrons.Count -ne 1) { return }
    if (-not (Click-TrayElement $chevrons[0] $taskbar $false)) { return }

    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $icon = Find-OverflowIcon $name
        if ($null -ne $icon) { return $icon }
        Start-Sleep -Milliseconds 100
    } while ($timer.Elapsed.TotalSeconds -lt 2)
}

function Test-MenuItem($item, $popupRoot) {
    # Both Win32 and Electron Views can expose a menu below the popup root.
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    $parent = $walker.GetParent($item)
    $inMenu = $false
    for ($depth = 0; $null -ne $parent -and $depth -lt 12; $depth++) {
        if ($parent.Current.ControlType -eq [Windows.Automation.ControlType]::Menu) { $inMenu = $true }
        if ([Windows.Automation.Automation]::Compare($parent, $popupRoot)) { return $inMenu }
        $parent = $walker.GetParent($parent)
    }
    return $false
}

function Invoke-TrayQuit($icon, $appName, [int[]]$appIds, $quitLabel) {
    $existing = [AliasModeLauncherNative]::VisibleWindows($appIds)
    if (-not (Click-TrayElement $icon.Element $icon.Window $true)) { return $false }

    $typeProperty = [Windows.Automation.AutomationElement]::ControlTypeProperty
    $menuItems = [Windows.Automation.PropertyCondition]::new($typeProperty, [Windows.Automation.ControlType]::MenuItem)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $candidates = @(
            foreach ($window in [AliasModeLauncherNative]::VisibleWindows($appIds)) {
                if ($window -in $existing -or -not [AliasModeLauncherNative]::IsPopup($window)) { continue }
                $ownerId = [AliasModeLauncherNative]::WindowProcess($window)
                if ($ownerId -notin $appIds) { continue }
                $root = [Windows.Automation.AutomationElement]::FromHandle($window)
                foreach ($item in (Get-VisibleElements $window $menuItems)) {
                    $properties = $item.Current
                    if ($properties.ProcessId -eq $ownerId -and $properties.IsEnabled -and
                        $properties.Name.Trim() -eq $quitLabel -and (Test-MenuItem $item $root)) {
                        @{ Window = $window; Owner = $ownerId; Item = $item }
                    }
                }
            }
        )
        if ($candidates.Count -gt 1) { return $false }
        if ($candidates.Count -eq 1) {
            $candidate = $candidates[0]
            $pattern = $null
            if (-not $candidate.Item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
                return $false
            }
            $currentIds = @(Get-AppProcesses $appName | ForEach-Object { $_.Id })
            if ($candidate.Owner -notin $currentIds -or
                [AliasModeLauncherNative]::WindowProcess($candidate.Window) -ne $candidate.Owner -or
                -not [AliasModeLauncherNative]::IsWindowVisible($candidate.Window)) { return $false }
            $pattern.Invoke()
            return $true
        }
        Start-Sleep -Milliseconds 100
    } while ($timer.Elapsed.TotalSeconds -lt 3)
    return $false
}

function Close-AppMainWindow($processes, $name) {
    $appIds = @($processes | ForEach-Object { $_.Id })
    $matches = @(
        foreach ($process in $processes) {
            $window = $process.MainWindowHandle
            if ($window -eq [IntPtr]::Zero -or $process.MainWindowTitle -ne $name -or
                -not [AliasModeLauncherNative]::IsWindowVisible($window) -or
                -not [AliasModeLauncherNative]::IsWindowEnabled($window) -or
                [AliasModeLauncherNative]::GetWindow($window, 4) -ne [IntPtr]::Zero -or
                [AliasModeLauncherNative]::WindowProcess($window) -ne $process.Id) { continue }

            $root = [Windows.Automation.AutomationElement]::FromHandle($window)
            $pattern = $null
            if ($root.Current.ClassName -ne '#32770' -and $root.Current.Name -eq $name -and
                $root.TryGetCurrentPattern([Windows.Automation.WindowPattern]::Pattern, [ref]$pattern) -and
                -not $pattern.Current.IsModal) {
                @{ Window = $window; Owner = $process.Id }
            }
        }
    )
    if ($matches.Count -ne 1) { return $false }
    $candidate = $matches[0]
    $visibleWindows = [AliasModeLauncherNative]::VisibleWindows($appIds)
    if ($visibleWindows.Count -ne 1 -or $visibleWindows[0] -ne $candidate.Window -or
        [AliasModeLauncherNative]::WindowProcess($candidate.Window) -ne $candidate.Owner -or
        -not [AliasModeLauncherNative]::IsWindowEnabled($candidate.Window)) { return $false }

    # WM_CLOSE follows the app's normal window close behavior.
    return [AliasModeLauncherNative]::PostMessage($candidate.Window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
}

function Wait-AppExit($name, $seconds) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (@(Get-AppProcesses $name).Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 250
    } while ($timer.Elapsed.TotalSeconds -lt $seconds)
    return @(Get-AppProcesses $name).Count -eq 0
}

function Close-App($name, $quitLabel, $quitSeconds) {
    $processes = @(Get-AppProcesses $name)
    if ($processes.Count -eq 0) { return $true }

    $icon = Find-NotificationIcon $name
    if ($null -ne $icon) {
        $appIds = @($processes | ForEach-Object { $_.Id })
        if (Invoke-TrayQuit $icon $name $appIds $quitLabel) {
            Write-Host "已请求 $name 退出，正在等待应用完成清理。"
            return Wait-AppExit $name $quitSeconds
        }
    } elseif ($name -eq 'AliasMode Manager' -and (Close-AppMainWindow $processes $name)) {
        return Wait-AppExit $name 10
    }
    return @(Get-AppProcesses $name).Count -eq 0
}

$stage = 'AliasMode'
try {
    if (@(Get-AppProcesses 'AliasMode').Count -eq 0 -and
        @(Get-AppProcesses 'AliasMode Manager').Count -eq 0) { return }

    Initialize-TrayAutomation
    # AliasMode's sidecar cleanup can take up to eight minutes.
    if (Close-App 'AliasMode' 'Quit' 500) {
        $stage = 'AliasMode Manager'
        if (Close-App 'AliasMode Manager' '退出' 60) { return }
    }
} catch {
    # Native and accessibility errors can contain machine-specific information.
}

if ($stage -eq 'AliasMode') {
    [Console]::Error.WriteLine('未确认 AliasMode 已退出。请在 AliasMode 托盘菜单中选择 Quit 或处理应用提示，然后重试。')
} else {
    [Console]::Error.WriteLine('未确认 AliasMode Manager 已退出。请在 Manager 托盘菜单中选择“退出”或处理应用提示，然后重试。')
}
exit 1
