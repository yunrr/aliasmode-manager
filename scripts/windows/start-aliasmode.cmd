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

function Test-AppRunning($name) {
    $processes = @(Get-Process -Name $name -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -eq $sessionId })
    return $processes.Count -gt 0
}

function Resolve-StartEntry($names, $appName) {
    foreach ($name in $names) {
        $matches = @($startApps | Where-Object { $_.Name -eq $name })
        if ($matches.Count -eq 0) { continue }
        if ($matches.Count -ne 1) {
            throw "$appName 的开始菜单入口有多个，请检查后重试。"
        }
        try {
            $item = $matches[0].Item
            if ($item.Verbs().Count -gt 0) { return $item }
        } catch {
            # Report the app name without COM error details or registration paths.
        }
        throw "$appName 的开始菜单入口无法打开，请检查后重试。"
    }
    throw "找不到 $appName 的开始菜单入口。"
}

function Start-RegisteredApp($name, $entry) {
    if (Test-AppRunning $name) { return }
    if ($null -eq $entry) {
        throw "$name 在启动期间已退出，请重试。"
    }

    try {
        $entry.InvokeVerb()
    } catch {
        throw "无法从开始菜单启动 $name。"
    }

    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (Test-AppRunning $name) { return }
        Start-Sleep -Milliseconds 200
    } while ($timer.Elapsed.TotalSeconds -lt 30)
    throw "等待 $name 启动超时。"
}

try {
    $managerRunning = Test-AppRunning 'AliasMode Manager'
    $aliasRunning = Test-AppRunning 'AliasMode'
    if ($managerRunning -and $aliasRunning) { return }

    try {
        $shell = New-Object -ComObject Shell.Application
        $appsFolder = $shell.NameSpace('shell:AppsFolder')
        if ($null -eq $appsFolder) { throw 'No AppsFolder' }

        $items = $appsFolder.Items()
        $itemCount = $items.Count
        $startApps = @(
            for ($index = 0; $index -lt $itemCount; $index++) {
                $item = $items.Item($index)
                if ($null -ne $item) {
                    @{ Name = $item.Name; Item = $item }
                }
            }
        )
    } catch {
        throw '无法读取 Windows 开始菜单。'
    }

    # Resolve every required entry before starting either app.
    $managerEntry = $null
    $aliasEntry = $null
    if (-not $managerRunning) {
        $managerEntry = Resolve-StartEntry @('AliasMode-Manager-x64-portable', 'AliasMode Manager') 'AliasMode Manager'
    }
    if (-not $aliasRunning) {
        $aliasEntry = Resolve-StartEntry @('AliasMode') 'AliasMode'
    }

    Start-RegisteredApp 'AliasMode Manager' $managerEntry
    Start-RegisteredApp 'AliasMode' $aliasEntry
    return
} catch {
    if ($_.FullyQualifiedErrorId -eq $_.Exception.Message) {
        [Console]::Error.WriteLine($_.Exception.Message)
    } else {
        [Console]::Error.WriteLine('无法检查或启动 AliasMode 应用，请检查后重试。')
    }
    exit 1
}
