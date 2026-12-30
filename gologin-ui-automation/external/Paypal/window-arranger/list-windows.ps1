param(
    [string]$Keyword = ""
)

Set-StrictMode -Version 2.0

function Add-Win32Types {
    if (([System.Management.Automation.PSTypeName]'OrbitaWindowListerWin32').Type) {
        return
    }

    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class OrbitaWindowListerWin32
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern UInt32 GetWindowThreadProcessId(IntPtr hWnd, out UInt32 lpdwProcessId);
}
'@
}

function Format-Hwnd {
    param([IntPtr]$Hwnd)
    return ("0x{0:X}" -f $Hwnd.ToInt64())
}

function Get-ProcessInfoSafe {
    param([int]$ProcessId)

    $name = ""
    $path = ""

    try {
        $process = Get-Process -Id $ProcessId -ErrorAction Stop
        $name = $process.ProcessName
        try {
            if ($process.MainModule -and $process.MainModule.FileName) {
                $path = $process.MainModule.FileName
            }
        }
        catch {
            try {
                if ($process.Path) {
                    $path = $process.Path
                }
            }
            catch {
                $path = ""
            }
        }
    }
    catch {
        $name = ""
        $path = ""
    }

    return [pscustomobject]@{
        ProcessName = $name
        Path        = $path
    }
}

function Test-KeywordMatch {
    param(
        [object]$Window,
        [string]$KeywordValue
    )

    if ([string]::IsNullOrWhiteSpace($KeywordValue)) {
        return $true
    }

    $fields = @(
        [string]$Window.Title,
        [string]$Window.ProcessName,
        [string]$Window.Path
    )

    foreach ($field in $fields) {
        if ($field.IndexOf($KeywordValue, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $true
        }
    }

    return $false
}

function Get-VisibleWindows {
    Add-Win32Types

    $items = New-Object System.Collections.ArrayList
    $callback = [OrbitaWindowListerWin32+EnumWindowsProc]{
        param([IntPtr]$hWnd, [IntPtr]$lParam)

        if (-not [OrbitaWindowListerWin32]::IsWindowVisible($hWnd)) {
            return $true
        }

        $length = [OrbitaWindowListerWin32]::GetWindowTextLength($hWnd)
        if ($length -le 0) {
            return $true
        }

        $builder = New-Object System.Text.StringBuilder ($length + 1)
        [void][OrbitaWindowListerWin32]::GetWindowText($hWnd, $builder, $builder.Capacity)
        $title = $builder.ToString().Trim()
        if ([string]::IsNullOrWhiteSpace($title)) {
            return $true
        }

        $processId = [UInt32]0
        [void][OrbitaWindowListerWin32]::GetWindowThreadProcessId($hWnd, [ref]$processId)
        if ($processId -eq 0) {
            return $true
        }

        $info = Get-ProcessInfoSafe -ProcessId ([int]$processId)
        [void]$items.Add([pscustomobject]@{
                HWND        = Format-Hwnd -Hwnd $hWnd
                PID         = [int]$processId
                ProcessName = $info.ProcessName
                Path        = $info.Path
                Title       = $title
            })

        return $true
    }

    [void][OrbitaWindowListerWin32]::EnumWindows($callback, [IntPtr]::Zero)
    return @($items.ToArray())
}

$windows = Get-VisibleWindows | Where-Object { Test-KeywordMatch -Window $_ -KeywordValue $Keyword }

if (@($windows).Count -eq 0) {
    if ([string]::IsNullOrWhiteSpace($Keyword)) {
        Write-Host "No visible windows found."
    }
    else {
        Write-Host ("No visible windows matched keyword: {0}" -f $Keyword)
    }
    exit 0
}

$windows | Format-Table HWND, PID, ProcessName, Path, Title -AutoSize
