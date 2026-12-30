[CmdletBinding()]
param(
    [ValidateSet("Gui", "Scan", "Arrange")]
    [string]$Mode = "Gui",
    [string]$Keyword = "profile",
    [int]$Columns = 3,
    [switch]$AutoColumns,
    [int]$MaxPrimary = 6,
    [int]$Gap = 0,
    [int]$MarginLeft = 0,
    [int]$MarginTop = 0,
    [int]$MarginRight = 0,
    [int]$MarginBottom = 0,
    [switch]$NoSort,
    [switch]$NoRestore,
    [switch]$Json,
    [switch]$FramedJson
)

Set-StrictMode -Version 2.0

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:CurrentWindows = @()
$script:Screens = @()
$script:LogTextBox = $null
$script:WindowListView = $null
$script:KeywordTextBox = $null
$script:ColumnsNumber = $null
$script:MaxPrimaryNumber = $null
$script:SortCheckBox = $null
$script:RestoreCheckBox = $null
$script:GapNumber = $null
$script:MarginLeftNumber = $null
$script:MarginTopNumber = $null
$script:MarginRightNumber = $null
$script:MarginBottomNumber = $null
$script:SendHotkeysCheckBox = $null
$script:FocusDelayNumber = $null
$script:HotkeyDelayNumber = $null
$script:ImportWaitNumber = $null
$script:VerifyForegroundCheckBox = $null
$script:StatusChipLabel = $null
$script:MonitorMetaLabel = $null
$script:WindowCountLabel = $null
$script:EmptyStateLabel = $null
$script:EmptyScrollCover = $null
$script:FontCache = @{}
$script:EnumWindowIndex = 0
$script:HeadlessJsonOutput = [bool]$Json
$script:HeadlessModeExitCode = 0
$script:DebugSessionId = Get-Date -Format "yyyyMMdd-HHmmss"
$script:ScriptRoot = if ([string]::IsNullOrWhiteSpace($PSScriptRoot)) { (Get-Location).Path } else { $PSScriptRoot }
$script:DebugLogPath = Join-Path $script:ScriptRoot "arranger-debug.log"
$script:DataFilePath = Join-Path (Split-Path -Parent $script:ScriptRoot) "UZBEKISTAN.txt"
$script:UiColors = @{
    Background          = [System.Drawing.ColorTranslator]::FromHtml("#050607")
    BackgroundTop       = [System.Drawing.ColorTranslator]::FromHtml("#08090B")
    HeaderTop           = [System.Drawing.ColorTranslator]::FromHtml("#090A0D")
    HeaderBottom        = [System.Drawing.ColorTranslator]::FromHtml("#050607")
    BackgroundGlow      = [System.Drawing.Color]::FromArgb(20, 216, 170, 79)
    Surface             = [System.Drawing.ColorTranslator]::FromHtml("#0E1014")
    SurfaceCard         = [System.Drawing.ColorTranslator]::FromHtml("#14171D")
    SurfaceCardTop      = [System.Drawing.ColorTranslator]::FromHtml("#171B23")
    SurfaceCardBottom   = [System.Drawing.ColorTranslator]::FromHtml("#101319")
    SurfaceCardHover    = [System.Drawing.ColorTranslator]::FromHtml("#1A1E26")
    SurfaceElevated     = [System.Drawing.ColorTranslator]::FromHtml("#14171D")
    SurfaceStrip        = [System.Drawing.ColorTranslator]::FromHtml("#11141A")
    Field               = [System.Drawing.ColorTranslator]::FromHtml("#07090D")
    TableBackground     = [System.Drawing.ColorTranslator]::FromHtml("#07090D")
    TableHeader         = [System.Drawing.ColorTranslator]::FromHtml("#10131A")
    RowHover            = [System.Drawing.ColorTranslator]::FromHtml("#141820")
    LogBackground       = [System.Drawing.ColorTranslator]::FromHtml("#07090D")
    Border              = [System.Drawing.ColorTranslator]::FromHtml("#2A2E38")
    BorderStrong        = [System.Drawing.ColorTranslator]::FromHtml("#343946")
    BorderSoft          = [System.Drawing.ColorTranslator]::FromHtml("#252B35")
    BorderGoldSubtle    = [System.Drawing.Color]::FromArgb(46, 216, 170, 79)
    BorderGoldHover     = [System.Drawing.Color]::FromArgb(115, 216, 170, 79)
    Gold                = [System.Drawing.ColorTranslator]::FromHtml("#D8AA4F")
    GoldTop             = [System.Drawing.ColorTranslator]::FromHtml("#F7DE91")
    GoldHighlight       = [System.Drawing.ColorTranslator]::FromHtml("#F2D27A")
    GoldDeep            = [System.Drawing.ColorTranslator]::FromHtml("#A97824")
    TextPrimary         = [System.Drawing.ColorTranslator]::FromHtml("#F3F0E8")
    TextSecondary       = [System.Drawing.ColorTranslator]::FromHtml("#B8C1CC")
    TextSubtle          = [System.Drawing.ColorTranslator]::FromHtml("#A8B0BD")
    TextBody            = [System.Drawing.ColorTranslator]::FromHtml("#CDD5E0")
    TextMuted           = [System.Drawing.ColorTranslator]::FromHtml("#7A8493")
    LogTimestamp        = [System.Drawing.ColorTranslator]::FromHtml("#7A8493")
    LogMeta             = [System.Drawing.ColorTranslator]::FromHtml("#8C95A3")
    Success             = [System.Drawing.ColorTranslator]::FromHtml("#48D597")
    Warning             = [System.Drawing.ColorTranslator]::FromHtml("#E5B85C")
    Error               = [System.Drawing.ColorTranslator]::FromHtml("#EF5C5C")
    DangerText          = [System.Drawing.ColorTranslator]::FromHtml("#FF8A8A")
    DangerMuted         = [System.Drawing.ColorTranslator]::FromHtml("#3A171A")
    Focus               = [System.Drawing.ColorTranslator]::FromHtml("#D8AA4F")
    FocusRing           = [System.Drawing.Color]::FromArgb(41, 216, 170, 79)
    SelectedRow         = [System.Drawing.ColorTranslator]::FromHtml("#242018")
    StatusReadyBack     = [System.Drawing.ColorTranslator]::FromHtml("#0B2118")
    StatusReadyText     = [System.Drawing.ColorTranslator]::FromHtml("#CFFFE3")
    StatusRunningBack   = [System.Drawing.ColorTranslator]::FromHtml("#151B24")
    StatusWarningBack   = [System.Drawing.ColorTranslator]::FromHtml("#2A210F")
    StatusErrorBack     = [System.Drawing.ColorTranslator]::FromHtml("#2A1114")
}
$script:UiRadius = @{
    Card   = 12
    Button = 10
    Input  = 8
    Pill   = 14
}
$script:UiSpacing = @{
    App  = 18
    Card = 18
    Gap  = 14
}

function Add-Win32Types {
    if (([System.Management.Automation.PSTypeName]'OrbitaArrangerWin32').Type) {
        return
    }

    # Win32 API used only for window enumeration, restore/move/focus, and keyboard SendInput.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class OrbitaArrangerWin32
{
    public const int SW_RESTORE = 9;
    public const UInt32 WM_GETMINMAXINFO = 0x0024;
    public const UInt32 SMTO_ABORTIFHUNG = 0x0002;
    public const UInt32 INPUT_KEYBOARD = 1;
    public const UInt32 KEYEVENTF_KEYUP = 0x0002;
    public const UInt32 KEYEVENTF_SCANCODE = 0x0008;

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MINMAXINFO
    {
        public POINT Reserved;
        public POINT MaxSize;
        public POINT MaxPosition;
        public POINT MinTrackSize;
        public POINT MaxTrackSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public UInt32 type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion
    {
        [FieldOffset(0)]
        public MOUSEINPUT mi;

        [FieldOffset(0)]
        public KEYBDINPUT ki;

        [FieldOffset(0)]
        public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public Int32 dx;
        public Int32 dy;
        public UInt32 mouseData;
        public UInt32 dwFlags;
        public UInt32 time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public UInt16 wVk;
        public UInt16 wScan;
        public UInt32 dwFlags;
        public UInt32 time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT
    {
        public UInt32 uMsg;
        public UInt16 wParamL;
        public UInt16 wParamH;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern UInt32 GetWindowThreadProcessId(IntPtr hWnd, out UInt32 lpdwProcessId);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessageTimeout(
        IntPtr hWnd,
        UInt32 Msg,
        IntPtr wParam,
        ref MINMAXINFO lParam,
        UInt32 fuFlags,
        UInt32 uTimeout,
        out IntPtr lpdwResult);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetActiveWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetFocus(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool AttachThreadInput(UInt32 idAttach, UInt32 idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("kernel32.dll")]
    public static extern UInt32 GetCurrentThreadId();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern UInt32 SendInput(UInt32 nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("dwmapi.dll", PreserveSig = true)]
    public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("uxtheme.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int SetWindowTheme(IntPtr hwnd, string pszSubAppName, string pszSubIdList);

    private static INPUT CreateScanCodeInput(UInt16 scanCode, bool keyUp)
    {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.U.ki.wVk = 0;
        input.U.ki.wScan = scanCode;
        input.U.ki.dwFlags = KEYEVENTF_SCANCODE | (keyUp ? KEYEVENTF_KEYUP : 0);
        input.U.ki.time = 0;
        input.U.ki.dwExtraInfo = IntPtr.Zero;
        return input;
    }

    public static UInt32 SendCtrlShiftNumberScanCode(UInt16 numberScanCode)
    {
        INPUT[] inputs = new INPUT[6];
        inputs[0] = CreateScanCodeInput(0x1D, false);
        inputs[1] = CreateScanCodeInput(0x2A, false);
        inputs[2] = CreateScanCodeInput(numberScanCode, false);
        inputs[3] = CreateScanCodeInput(numberScanCode, true);
        inputs[4] = CreateScanCodeInput(0x2A, true);
        inputs[5] = CreateScanCodeInput(0x1D, true);
        return SendInput((UInt32)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static int GetInputStructSize()
    {
        return Marshal.SizeOf(typeof(INPUT));
    }

    public static IntPtr FindChromeRenderWidgetHost(IntPtr parent)
    {
        IntPtr found = IntPtr.Zero;
        EnumChildWindows(parent, delegate(IntPtr child, IntPtr lParam) {
            StringBuilder className = new StringBuilder(256);
            GetClassName(child, className, className.Capacity);
            if (className.ToString() == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(child))
            {
                found = child;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static bool FocusChromeRenderWidgetHost(IntPtr topLevelWindow)
    {
        IntPtr child = FindChromeRenderWidgetHost(topLevelWindow);
        if (child == IntPtr.Zero)
        {
            return false;
        }

        UInt32 processId;
        UInt32 targetThread = GetWindowThreadProcessId(child, out processId);
        UInt32 foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out processId);
        UInt32 currentThread = GetCurrentThreadId();

        bool attachedTarget = false;
        bool attachedForeground = false;
        try
        {
            if (targetThread != 0 && targetThread != currentThread)
            {
                attachedTarget = AttachThreadInput(currentThread, targetThread, true);
            }
            if (foregroundThread != 0 && foregroundThread != currentThread && foregroundThread != targetThread)
            {
                attachedForeground = AttachThreadInput(currentThread, foregroundThread, true);
            }

            IntPtr focused = SetFocus(child);
            return focused != IntPtr.Zero;
        }
        finally
        {
            if (attachedForeground)
            {
                AttachThreadInput(currentThread, foregroundThread, false);
            }
            if (attachedTarget)
            {
                AttachThreadInput(currentThread, targetThread, false);
            }
        }
    }
}
'@
}

function Format-Hwnd {
    param([IntPtr]$Hwnd)
    return ("0x{0:X}" -f $Hwnd.ToInt64())
}

function Write-Status {
    param([string]$Message)

    $timestamp = Get-Date -Format "HH:mm:ss.fff"
    $line = "[{0}] [session:{1}] {2}" -f $timestamp, $script:DebugSessionId, $Message
    try {
        Add-Content -LiteralPath $script:DebugLogPath -Value $line -Encoding UTF8
    }
    catch {}

    try {
        Set-AppStatusFromMessage -Message $Message
    }
    catch {}

    if ($script:LogTextBox -and -not $script:LogTextBox.IsDisposed) {
        if ($script:LogTextBox -is [System.Windows.Forms.RichTextBox]) {
            $logColor = $script:UiColors.TextBody
            if ($Message -match "ERROR|Exception|FOCUS_FAIL") {
                $logColor = $script:UiColors.Error
            }
            elseif ($Message -match "^(WARN)|failed|Failed|timeout") {
                $logColor = $script:UiColors.Warning
            }
            elseif ($Message -match "done|SUCCESS|Copied log|Ready") {
                $logColor = $script:UiColors.Success
            }

            $script:LogTextBox.SelectionStart = $script:LogTextBox.TextLength
            $script:LogTextBox.SelectionColor = $script:UiColors.LogTimestamp
            $script:LogTextBox.AppendText(("[{0}] " -f $timestamp))
            $script:LogTextBox.SelectionColor = $script:UiColors.LogMeta
            $script:LogTextBox.AppendText(("[session:{0}] " -f $script:DebugSessionId))
            $script:LogTextBox.SelectionColor = $logColor
            $script:LogTextBox.AppendText($Message + [Environment]::NewLine)
            $script:LogTextBox.SelectionColor = $script:UiColors.TextBody
        }
        else {
            $script:LogTextBox.AppendText($line + [Environment]::NewLine)
        }
        $script:LogTextBox.SelectionStart = $script:LogTextBox.TextLength
        $script:LogTextBox.ScrollToCaret()
        [System.Windows.Forms.Application]::DoEvents()
    }
    else {
        if (-not $script:HeadlessJsonOutput) {
            Write-Host $line
        }
    }
}

function Get-DataFileLineCountSafe {
    param([switch]$Quiet)

    if ([string]::IsNullOrWhiteSpace($script:DataFilePath)) {
        if (-not $Quiet) {
            Write-Status "WARN: Data file path is not configured."
        }
        return $null
    }

    if (-not (Test-Path -LiteralPath $script:DataFilePath)) {
        if (-not $Quiet) {
            Write-Status ("WARN: Data file not found: {0}" -f $script:DataFilePath)
        }
        return $null
    }

    try {
        $lines = @(Get-Content -LiteralPath $script:DataFilePath -ErrorAction Stop)
        return [int]$lines.Count
    }
    catch {
        if (-not $Quiet) {
            Write-Status ("WARN: Cannot read data file line count: {0}" -f $_.Exception.Message)
        }
        return $null
    }
}

function Wait-ForDataFileConsume {
    param(
        [AllowNull()][object]$BeforeLineCount,
        [int]$ExpectedDecrease = 7,
        [int]$TimeoutMs = 8000,
        [int]$PollMs = 250
    )

    if ($null -eq $BeforeLineCount) {
        Write-Status "WARN: IMPORT_WAIT cannot verify import because UZBEKISTAN.txt line count was unknown before sending the hotkey."
        return $false
    }

    $before = [int]$BeforeLineCount
    $expected = [Math]::Max(1, $ExpectedDecrease)
    $timeout = [Math]::Max(0, $TimeoutMs)
    $poll = [Math]::Max(50, $PollMs)
    $target = [Math]::Max(0, $before - $expected)
    $lastKnown = $null
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

    Write-Status ("IMPORT_WAIT begin dataFile='{0}' beforeLines={1} targetLines<={2} timeoutMs={3}" -f $script:DataFilePath, $before, $target, $timeout)

    while ($stopwatch.ElapsedMilliseconds -le $timeout) {
        $current = Get-DataFileLineCountSafe -Quiet
        if ($null -ne $current) {
            $lastKnown = [int]$current
            if ($lastKnown -eq $target) {
                $decreased = $before - $lastKnown
                Write-Status ("IMPORT_WAIT done beforeLines={0} afterLines={1} decreased={2} elapsedMs={3}" -f $before, $lastKnown, $decreased, $stopwatch.ElapsedMilliseconds)
                return $true
            }
            if ($lastKnown -lt $target) {
                $decreased = $before - $lastKnown
                Write-Status ("WARN: UZBEKISTAN.txt decreased by {0} lines, expected exactly {1}. Another import may have consumed data concurrently; this import is not confirmed." -f $decreased, $expected)
                return $false
            }
        }

        Start-Sleep -Milliseconds $poll
        [System.Windows.Forms.Application]::DoEvents()
    }

    $lastText = if ($null -eq $lastKnown) { "<unreadable>" } else { [string]$lastKnown }
    Write-Status ("WARN: IMPORT_WAIT timeout beforeLines={0} lastLines={1} expectedDecrease={2} timeoutMs={3}. Tool will not advance this import as successful." -f $before, $lastText, $expected, $timeout)
    return $false
}

function Wait-ForImportTitleMarker {
    param(
        [IntPtr]$Hwnd,
        [int]$TimeoutMs = 8000,
        [int]$PollMs = 250
    )

    $timeout = [Math]::Max(0, $TimeoutMs)
    $poll = [Math]::Max(50, $PollMs)
    $successPattern = [regex]::Escape("[IMPORT OK]")
    $errorPattern = [regex]::Escape("[IMPORT ERROR]")
    $lastTitle = ""
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

    Write-Status ("IMPORT_ACK_WAIT begin hwnd={0} timeoutMs={1}" -f (Format-Hwnd -Hwnd $Hwnd), $timeout)

    while ($stopwatch.ElapsedMilliseconds -le $timeout) {
        Add-Win32Types
        if (-not [OrbitaArrangerWin32]::IsWindow($Hwnd)) {
            Write-Status ("WARN: IMPORT_ACK_WAIT target window disappeared: {0}" -f (Format-Hwnd -Hwnd $Hwnd))
            return $false
        }

        $lastTitle = Get-WindowTitleSafe -Hwnd $Hwnd
        if ($lastTitle -match $errorPattern) {
            Write-Status ("WARN: IMPORT_ACK_WAIT saw IMPORT ERROR marker after {0}ms. title='{1}'" -f $stopwatch.ElapsedMilliseconds, $lastTitle)
            return $false
        }

        if ($lastTitle -match $successPattern) {
            Write-Status ("IMPORT_ACK_WAIT done elapsedMs={0} title='{1}'" -f $stopwatch.ElapsedMilliseconds, $lastTitle)
            return $true
        }

        Start-Sleep -Milliseconds $poll
        [System.Windows.Forms.Application]::DoEvents()
    }

    Write-Status ("WARN: IMPORT_ACK_WAIT timeout lastTitle='{0}' timeoutMs={1}. Extension did not confirm import on this exact profile." -f $lastTitle, $timeout)
    return $false
}

function Get-WindowTitleSafe {
    param([IntPtr]$Hwnd)

    Add-Win32Types
    try {
        if ($Hwnd.ToInt64() -eq 0 -or -not [OrbitaArrangerWin32]::IsWindow($Hwnd)) {
            return ""
        }

        $length = [OrbitaArrangerWin32]::GetWindowTextLength($Hwnd)
        if ($length -le 0) {
            return ""
        }

        $builder = New-Object System.Text.StringBuilder ($length + 1)
        [void][OrbitaArrangerWin32]::GetWindowText($Hwnd, $builder, $builder.Capacity)
        return $builder.ToString()
    }
    catch {
        return ""
    }
}

function Get-WindowPidSafe {
    param([IntPtr]$Hwnd)

    Add-Win32Types
    try {
        if ($Hwnd.ToInt64() -eq 0 -or -not [OrbitaArrangerWin32]::IsWindow($Hwnd)) {
            return 0
        }

        $pidValue = [UInt32]0
        [void][OrbitaArrangerWin32]::GetWindowThreadProcessId($Hwnd, [ref]$pidValue)
        return [int]$pidValue
    }
    catch {
        return 0
    }
}

function Get-WindowDebugSummary {
    param([IntPtr]$Hwnd)

    if ($Hwnd.ToInt64() -eq 0) {
        return "HWND=0x0 PID=0 Title=<none>"
    }

    $title = Get-WindowTitleSafe -Hwnd $Hwnd
    $pidValue = Get-WindowPidSafe -Hwnd $Hwnd
    $processInfo = if ($pidValue -gt 0) { Get-ProcessInfoSafe -ProcessId $pidValue } else { [pscustomobject]@{ ProcessName = ""; Path = "" } }
    return ("HWND={0} PID={1} Process={2} Title='{3}' Path='{4}'" -f (Format-Hwnd -Hwnd $Hwnd), $pidValue, $processInfo.ProcessName, $title, $processInfo.Path)
}

function Add-ItemsToArrayList {
    param(
        [System.Collections.ArrayList]$List,
        [AllowNull()][object]$Items
    )

    if ($null -eq $Items) {
        return
    }

    foreach ($item in @($Items)) {
        if ($null -ne $item) {
            [void]$List.Add($item)
        }
    }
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

function Test-IsExcludedTitle {
    param([string]$Title)

    if ([string]::IsNullOrWhiteSpace($Title)) {
        return $true
    }

    if (Test-IsProfileTitle -Title $Title) {
        return $false
    }

    $excluded = @("DevTools", "Extensions", "Settings", "Task Manager", "Downloads", "History")
    foreach ($word in $excluded) {
        if ($Title.IndexOf($word, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $true
        }
    }

    return $false
}

function Test-IsProfileTitle {
    param([string]$Title)

    if ([string]::IsNullOrWhiteSpace($Title)) {
        return $false
    }

    return (
        $Title -match '^\s*profile\b' -or
        $Title -match '^\s*[A-Z]{2}-\d{3,}\s+-\s+\S+' -or
        $Title -match '^\s*\d+\.\s+\S+' -or
        $Title -match '^\s*[^@\s]+@[^@\s]+\.[^\s]+'
    )
}

function Test-IsNormalBrowserProcess {
    param([string]$ProcessName)

    if ([string]::IsNullOrWhiteSpace($ProcessName)) {
        return $false
    }

    $normalBrowsers = @("chrome", "brave", "msedge", "firefox")
    return ($normalBrowsers -contains $ProcessName.ToLowerInvariant())
}

function Test-IsOrbitaWindow {
    param([object]$Window)

    $processName = ""
    $path = ""
    $title = ""

    if ($Window.ProcessName) { $processName = [string]$Window.ProcessName }
    if ($Window.Path) { $path = [string]$Window.Path }
    if ($Window.Title) { $title = [string]$Window.Title }

    $nameLower = $processName.ToLowerInvariant()
    $pathLower = $path.ToLowerInvariant()
    $titleLower = $title.ToLowerInvariant()

    $isGoLoginManager = (
        $nameLower -eq "gologin" -and
        $pathLower.EndsWith("\gologin.exe") -and
        $titleLower.Contains("browser profiles")
    )
    if ($isGoLoginManager) {
        return $false
    }

    $nameSignal = ($nameLower.Contains("orbita") -or $nameLower.Contains("gologin"))
    $gpmPathSignal = (
        $pathLower.Contains("\gpmlogin\gpm_browser\") -or
        $pathLower.Contains("/gpmlogin/gpm_browser/") -or
        $pathLower.Contains("\gpmloginglobal\browsers\") -or
        $pathLower.Contains("/gpmloginglobal/browsers/")
    )
    $pathSignal = (
        $pathLower.Contains("orbita") -or
        $pathLower.Contains(".gologin\browser") -or
        $pathLower.Contains(".gologin/browser") -or
        $gpmPathSignal
    )
    $normalBrowser = Test-IsNormalBrowserProcess -ProcessName $processName

    if ($normalBrowser -and -not $pathSignal) {
        return $false
    }

    $gpmMainWindowTitle = $gpmPathSignal -and $titleLower.EndsWith(" - gpm-browser")
    if (-not (Test-IsProfileTitle -Title $title) -and -not $gpmMainWindowTitle) {
        return $false
    }

    return ($nameSignal -or $pathSignal)
}

function Get-VisibleWindows {
    param([string]$Keyword)

    Add-Win32Types

    $items = New-Object System.Collections.ArrayList
    $callback = [OrbitaArrangerWin32+EnumWindowsProc]{
        param([IntPtr]$hWnd, [IntPtr]$lParam)

        if (-not [OrbitaArrangerWin32]::IsWindowVisible($hWnd)) {
            return $true
        }

        $length = [OrbitaArrangerWin32]::GetWindowTextLength($hWnd)
        if ($length -le 0) {
            return $true
        }

        $builder = New-Object System.Text.StringBuilder ($length + 1)
        [void][OrbitaArrangerWin32]::GetWindowText($hWnd, $builder, $builder.Capacity)
        $title = $builder.ToString().Trim()

        if (Test-IsExcludedTitle -Title $title) {
            return $true
        }

        if (-not [string]::IsNullOrWhiteSpace($Keyword)) {
            if ($Keyword.Trim().Equals("profile", [System.StringComparison]::OrdinalIgnoreCase)) {
                if (-not (Test-IsProfileTitle -Title $title)) {
                    return $true
                }
            }
            else {
                if ($title.IndexOf($Keyword, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
                    return $true
                }
            }
        }

        $pidValue = [UInt32]0
        [void][OrbitaArrangerWin32]::GetWindowThreadProcessId($hWnd, [ref]$pidValue)
        if ($pidValue -eq 0) {
            return $true
        }

        $info = Get-ProcessInfoSafe -ProcessId ([int]$pidValue)
        $window = [pscustomobject]@{
            Handle        = $hWnd
            HandleValue   = $hWnd.ToInt64()
            Title         = $title
            PID           = [int]$pidValue
            ProcessName   = $info.ProcessName
            Path          = $info.Path
            EnumIndex     = $script:EnumWindowIndex
            TargetMonitor = ""
        }

        $script:EnumWindowIndex++
        if (Test-IsOrbitaWindow -Window $window) {
            [void]$items.Add($window)
        }

        return $true
    }

    $script:EnumWindowIndex = 0
    [void][OrbitaArrangerWin32]::EnumWindows($callback, [IntPtr]::Zero)

    return @($items.ToArray())
}

function Get-NaturalSortKey {
    param(
        [string]$Title,
        [int]$StableIndex = 0
    )

    if ($null -eq $Title) {
        $Title = ""
    }

    $parts = New-Object System.Collections.ArrayList
    $matches = [regex]::Matches($Title.ToLowerInvariant(), '\d+|\D+')

    foreach ($match in $matches) {
        $value = $match.Value
        if ($value -match '^\d+$') {
            try {
                $number = [UInt64]$value
                $parts.Add(("N{0:D20}:{1:D10}" -f $number, $value.Length)) | Out-Null
            }
            catch {
                $parts.Add(("S{0}" -f $value.PadLeft(40, "0"))) | Out-Null
            }
        }
        else {
            $parts.Add(("T{0}" -f $value)) | Out-Null
        }
    }

    return (($parts -join "|") + ("|I{0:D10}" -f $StableIndex))
}

function Sort-ProfileWindows {
    param(
        [AllowNull()][object]$Windows,
        [bool]$SortAlphabetically
    )

    $list = New-Object System.Collections.ArrayList
    Add-ItemsToArrayList -List $list -Items $Windows

    if (-not $SortAlphabetically) {
        return @($list.ToArray())
    }

    $decorated = for ($i = 0; $i -lt $list.Count; $i++) {
        [pscustomobject]@{
            Window    = $list[$i]
            SortKey   = Get-NaturalSortKey -Title $list[$i].Title -StableIndex $i
            StablePos = $i
        }
    }

    return @($decorated | Sort-Object SortKey, StablePos | ForEach-Object { $_.Window })
}

function Get-ScreenInfo {
    Add-Type -AssemblyName System.Windows.Forms
    return @([System.Windows.Forms.Screen]::AllScreens)
}

function Split-WindowsByMonitorRule {
    param(
        [AllowNull()][object]$Windows,
        [int]$MaxPrimary
    )

    $list = New-Object System.Collections.ArrayList
    Add-ItemsToArrayList -List $list -Items $Windows

    if ($list.Count -eq 0) {
        return [pscustomobject]@{
            Primary   = @()
            Secondary = @()
        }
    }

    if ($list.Count -le $MaxPrimary) {
        return [pscustomobject]@{
            Primary   = @($list.ToArray())
            Secondary = @()
        }
    }

    return [pscustomobject]@{
        Primary   = @($list.ToArray() | Select-Object -First $MaxPrimary)
        Secondary = @($list.ToArray() | Select-Object -Skip $MaxPrimary)
    }
}

function Calculate-GridLayout {
    param(
        [int]$Count,
        [System.Windows.Forms.Screen]$Screen,
        [int]$Columns,
        [int]$Gap,
        [int]$MarginLeft,
        [int]$MarginTop,
        [int]$MarginRight,
        [int]$MarginBottom
    )

    if ($Count -le 0) {
        return $null
    }
    if ($Columns -lt 1) {
        throw "Columns must be at least 1."
    }

    $rows = [int][Math]::Ceiling($Count / [double]$Columns)
    $workingArea = $Screen.WorkingArea
    $x0 = $workingArea.Left + $MarginLeft
    $y0 = $workingArea.Top + $MarginTop
    $availableWidth = $workingArea.Width - $MarginLeft - $MarginRight
    $availableHeight = $workingArea.Height - $MarginTop - $MarginBottom

    if ($availableWidth -le 0 -or $availableHeight -le 0) {
        throw "Available screen area is invalid after margins."
    }

    $cellWidth = [int][Math]::Floor(($availableWidth - (($Columns - 1) * $Gap)) / [double]$Columns)
    $cellHeight = [int][Math]::Floor(($availableHeight - (($rows - 1) * $Gap)) / [double]$rows)
    $occupiedArea = [Int64]$Count * [Int64]$cellWidth * [Int64]$cellHeight
    $workingAreaSize = [Int64]$workingArea.Width * [Int64]$workingArea.Height
    $coverageRatio = if ($workingAreaSize -gt 0) { $occupiedArea / [double]$workingAreaSize } else { 0.0 }
    $windowAspectPenalty = if ($cellWidth -gt 0 -and $cellHeight -gt 0) {
        [Math]::Abs([Math]::Log($cellWidth / [double]$cellHeight))
    }
    else {
        [double]::PositiveInfinity
    }

    return [pscustomobject]@{
        Count           = $Count
        Rows            = $rows
        Columns         = $Columns
        X0              = $x0
        Y0              = $y0
        AvailableWidth  = $availableWidth
        AvailableHeight = $availableHeight
        CellWidth       = $cellWidth
        CellHeight      = $cellHeight
        OccupiedArea    = $occupiedArea
        CoverageRatio   = $coverageRatio
        WindowAspectPenalty = $windowAspectPenalty
        WorkingArea     = $workingArea
    }
}

function Test-GridLayoutCandidateBetter {
    param(
        [object]$Candidate,
        [AllowNull()][object]$Current
    )

    if ($null -eq $Current) {
        return $true
    }
    if ($Candidate.OccupiedArea -ne $Current.OccupiedArea) {
        return $Candidate.OccupiedArea -gt $Current.OccupiedArea
    }
    if ([Math]::Abs($Candidate.WindowAspectPenalty - $Current.WindowAspectPenalty) -ge 0.000000001) {
        return $Candidate.WindowAspectPenalty -lt $Current.WindowAspectPenalty
    }
    return $Candidate.Columns -gt $Current.Columns
}

function Find-OptimalGridLayout {
    param(
        [int]$Count,
        [System.Windows.Forms.Screen]$Screen,
        [int]$Gap,
        [int]$MarginLeft,
        [int]$MarginTop,
        [int]$MarginRight,
        [int]$MarginBottom,
        [int]$MinimumWidth = 1,
        [int]$MinimumHeight = 1,
        [int]$MaxColumns = 12
    )

    if ($Count -le 0) {
        return $null
    }

    $best = $null
    $bestFeasible = $null
    $candidateLimit = [Math]::Min($Count, $MaxColumns)
    for ($candidateColumns = 1; $candidateColumns -le $candidateLimit; $candidateColumns++) {
        try {
            $candidate = Calculate-GridLayout -Count $Count -Screen $Screen -Columns $candidateColumns -Gap $Gap -MarginLeft $MarginLeft -MarginTop $MarginTop -MarginRight $MarginRight -MarginBottom $MarginBottom
        }
        catch {
            continue
        }

        if ($candidate.CellWidth -le 0 -or $candidate.CellHeight -le 0) {
            continue
        }

        if (Test-GridLayoutCandidateBetter -Candidate $candidate -Current $best) {
            $best = $candidate
        }
        if (
            $candidate.CellWidth -ge $MinimumWidth -and
            $candidate.CellHeight -ge $MinimumHeight -and
            (Test-GridLayoutCandidateBetter -Candidate $candidate -Current $bestFeasible)
        ) {
            $bestFeasible = $candidate
        }
    }

    if ($null -eq $best) {
        throw "No valid grid layout fits the available screen area."
    }

    $selected = if ($null -ne $bestFeasible) { $bestFeasible } else { $best }
    $respectsMinimumSize = $selected.CellWidth -ge $MinimumWidth -and $selected.CellHeight -ge $MinimumHeight
    $selected | Add-Member -NotePropertyName MinimumWidth -NotePropertyValue $MinimumWidth -Force
    $selected | Add-Member -NotePropertyName MinimumHeight -NotePropertyValue $MinimumHeight -Force
    $selected | Add-Member -NotePropertyName RespectsMinimumSize -NotePropertyValue $respectsMinimumSize -Force
    return $selected
}

function Resolve-GridLayout {
    param(
        [int]$Count,
        [System.Windows.Forms.Screen]$Screen,
        [int]$Columns,
        [bool]$UseAutoColumns,
        [int]$MinimumWidth = 1,
        [int]$MinimumHeight = 1,
        [int]$Gap,
        [int]$MarginLeft,
        [int]$MarginTop,
        [int]$MarginRight,
        [int]$MarginBottom
    )

    if ($UseAutoColumns) {
        return Find-OptimalGridLayout -Count $Count -Screen $Screen -Gap $Gap -MarginLeft $MarginLeft -MarginTop $MarginTop -MarginRight $MarginRight -MarginBottom $MarginBottom -MinimumWidth $MinimumWidth -MinimumHeight $MinimumHeight
    }

    return Calculate-GridLayout -Count $Count -Screen $Screen -Columns $Columns -Gap $Gap -MarginLeft $MarginLeft -MarginTop $MarginTop -MarginRight $MarginRight -MarginBottom $MarginBottom
}

function Get-WindowMinimumTrackSize {
    param([AllowNull()][object]$Windows)

    Add-Win32Types
    $list = New-Object System.Collections.ArrayList
    Add-ItemsToArrayList -List $list -Items $Windows
    $minimumWidth = 1
    $minimumHeight = 1
    $measuredCount = 0

    foreach ($window in @($list.ToArray())) {
        if (-not [OrbitaArrangerWin32]::IsWindow($window.Handle)) {
            continue
        }

        $minMaxInfo = New-Object OrbitaArrangerWin32+MINMAXINFO
        $messageResult = [IntPtr]::Zero
        $sent = [OrbitaArrangerWin32]::SendMessageTimeout(
            $window.Handle,
            [OrbitaArrangerWin32]::WM_GETMINMAXINFO,
            [IntPtr]::Zero,
            [ref]$minMaxInfo,
            [OrbitaArrangerWin32]::SMTO_ABORTIFHUNG,
            200,
            [ref]$messageResult)
        if ($sent -eq [IntPtr]::Zero) {
            continue
        }

        $minimumWidth = [Math]::Max($minimumWidth, [int]$minMaxInfo.MinTrackSize.X)
        $minimumHeight = [Math]::Max($minimumHeight, [int]$minMaxInfo.MinTrackSize.Y)
        $measuredCount++
    }

    return [pscustomobject]@{
        Width         = $minimumWidth
        Height        = $minimumHeight
        MeasuredCount = $measuredCount
        WindowCount   = $list.Count
    }
}

function Arrange-WindowsGrid {
    param(
        [AllowNull()][object]$Windows,
        [System.Windows.Forms.Screen]$Screen,
        [int]$Columns,
        [int]$Gap,
        [int]$MarginLeft,
        [int]$MarginTop,
        [int]$MarginRight,
        [int]$MarginBottom,
        [bool]$Restore,
        [bool]$UseAutoColumns = $false
    )

    Add-Win32Types

    $list = New-Object System.Collections.ArrayList
    Add-ItemsToArrayList -List $list -Items $Windows

    $moved = New-Object System.Collections.ArrayList
    if ($list.Count -eq 0) {
        return @()
    }

    $minimumSize = if ($UseAutoColumns) {
        Get-WindowMinimumTrackSize -Windows @($list.ToArray())
    }
    else {
        [pscustomobject]@{ Width = 1; Height = 1; MeasuredCount = 0; WindowCount = $list.Count }
    }

    try {
        $layout = Resolve-GridLayout -Count $list.Count -Screen $Screen -Columns $Columns -UseAutoColumns $UseAutoColumns -MinimumWidth $minimumSize.Width -MinimumHeight $minimumSize.Height -Gap $Gap -MarginLeft $MarginLeft -MarginTop $MarginTop -MarginRight $MarginRight -MarginBottom $MarginBottom
    }
    catch {
        Write-Status ("WARN: Cannot calculate grid for monitor '{0}': {1}" -f $Screen.DeviceName, $_.Exception.Message)
        return @()
    }

    Write-Status ("Grid on {0}: {1} columns x {2} rows, window size {3}x{4}, WorkingArea {5},{6} {7}x{8}" -f `
            $Screen.DeviceName, $layout.Columns, $layout.Rows, $layout.CellWidth, $layout.CellHeight, `
            $layout.WorkingArea.Left, $layout.WorkingArea.Top, $layout.WorkingArea.Width, $layout.WorkingArea.Height)
    if ($UseAutoColumns) {
        Write-Status ("Auto grid selected {0} columns with {1:P2} requested window coverage and {2:N3}:1 window aspect. MinimumTrackSize={3}x{4} measured={5}/{6}" -f `
                $layout.Columns, $layout.CoverageRatio, ($layout.CellWidth / [double]$layout.CellHeight), `
                $minimumSize.Width, $minimumSize.Height, $minimumSize.MeasuredCount, $minimumSize.WindowCount)
        if (-not $layout.RespectsMinimumSize) {
            Write-Status ("WARN: No grid can fit {0} windows inside {1} without going below the measured minimum size {2}x{3}." -f `
                    $list.Count, $Screen.DeviceName, $minimumSize.Width, $minimumSize.Height)
        }
    }

    if ($layout.CellWidth -lt 200 -or $layout.CellHeight -lt 150) {
        Write-Status ("WARN: Window cell is small on {0}: {1}x{2}" -f $Screen.DeviceName, $layout.CellWidth, $layout.CellHeight)
    }

    if ($layout.CellWidth -le 0 -or $layout.CellHeight -le 0) {
        Write-Status ("WARN: Skip monitor {0} because calculated window size is invalid." -f $Screen.DeviceName)
        return @()
    }

    for ($i = 0; $i -lt $list.Count; $i++) {
        $window = $list[$i]
        $row = [int][Math]::Floor($i / [double]$layout.Columns)
        $col = $i % $layout.Columns
        $x = [int]($layout.X0 + ($col * ($layout.CellWidth + $Gap)))
        $y = [int]($layout.Y0 + ($row * ($layout.CellHeight + $Gap)))

        if (-not [OrbitaArrangerWin32]::IsWindow($window.Handle)) {
            Write-Status ("WARN: Move skipped, window no longer exists: {0}" -f $window.Title)
            continue
        }

        if ($Restore) {
            [void][OrbitaArrangerWin32]::ShowWindow($window.Handle, [OrbitaArrangerWin32]::SW_RESTORE)
            Start-Sleep -Milliseconds 80
        }

        $ok = [OrbitaArrangerWin32]::MoveWindow($window.Handle, $x, $y, $layout.CellWidth, $layout.CellHeight, $true)
        if ($ok) {
            $actualRect = New-Object OrbitaArrangerWin32+RECT
            $rectRead = [OrbitaArrangerWin32]::GetWindowRect($window.Handle, [ref]$actualRect)
            $actualWidth = $actualRect.Right - $actualRect.Left
            $actualHeight = $actualRect.Bottom - $actualRect.Top
            $matchesRequestedBounds = $rectRead -and (
                $actualRect.Left -eq $x -and
                $actualRect.Top -eq $y -and
                $actualWidth -eq $layout.CellWidth -and
                $actualHeight -eq $layout.CellHeight
            )
            if ($matchesRequestedBounds) {
                Write-Status ("Moved: {0} -> {1},{2} {3}x{4}" -f $window.Title, $x, $y, $layout.CellWidth, $layout.CellHeight)
                [void]$moved.Add($window)
            }
            else {
                Write-Status ("WARN: Move verification mismatch for {0}. Requested={1},{2} {3}x{4}; Actual={5},{6} {7}x{8}" -f `
                        $window.Title, $x, $y, $layout.CellWidth, $layout.CellHeight, `
                        $actualRect.Left, $actualRect.Top, $actualWidth, $actualHeight)
            }
        }
        else {
            Write-Status ("WARN: MoveWindow failed for: {0}" -f $window.Title)
        }
    }

    return @($moved.ToArray())
}

function Get-ForegroundWindowHandle {
    Add-Win32Types
    return [OrbitaArrangerWin32]::GetForegroundWindow()
}

function Wait-ForForegroundWindow {
    param(
        [IntPtr]$Hwnd,
        [int]$Retries = 5,
        [int]$DelayMs = 150
    )

    for ($i = 0; $i -lt $Retries; $i++) {
        Start-Sleep -Milliseconds $DelayMs
        $foreground = Get-ForegroundWindowHandle
        if ($foreground.ToInt64() -eq $Hwnd.ToInt64()) {
            return $true
        }
    }

    return $false
}

function Focus-Window {
    param(
        [IntPtr]$Hwnd,
        [bool]$Verify,
        [bool]$Restore
    )

    Add-Win32Types

    if (-not [OrbitaArrangerWin32]::IsWindow($Hwnd)) {
        Write-Status ("FOCUS_FAIL target window no longer exists: {0}" -f (Format-Hwnd -Hwnd $Hwnd))
        return $false
    }

    Write-Status ("FOCUS_BEGIN target={0}" -f (Get-WindowDebugSummary -Hwnd $Hwnd))
    Write-Status ("FOCUS_BEFORE foreground={0}" -f (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)))

    $maxAttempts = 5
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        if ($Restore) {
            [void][OrbitaArrangerWin32]::ShowWindow($Hwnd, [OrbitaArrangerWin32]::SW_RESTORE)
        }

        [void][OrbitaArrangerWin32]::BringWindowToTop($Hwnd)
        [void][OrbitaArrangerWin32]::SetActiveWindow($Hwnd)
        $setOk = [OrbitaArrangerWin32]::SetForegroundWindow($Hwnd)
        $setLastError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        Write-Status ("FOCUS_ATTEMPT attempt={0} SetForegroundWindow={1} LastWin32Error={2} foreground={3}" -f $attempt, $setOk, $setLastError, (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)))

        if (-not $Verify) {
            $renderHwnd = [OrbitaArrangerWin32]::FindChromeRenderWidgetHost($Hwnd)
            $renderFocused = [OrbitaArrangerWin32]::FocusChromeRenderWidgetHost($Hwnd)
            Write-Status ("FOCUS_RENDER verify=false render={0} focused={1}" -f (Format-Hwnd -Hwnd $renderHwnd), $renderFocused)
            return $setOk
        }

        if (Wait-ForForegroundWindow -Hwnd $Hwnd -Retries 1 -DelayMs 180) {
            $renderHwnd = [OrbitaArrangerWin32]::FindChromeRenderWidgetHost($Hwnd)
            $contentFocused = [OrbitaArrangerWin32]::FocusChromeRenderWidgetHost($Hwnd)
            Write-Status ("FOCUS_RENDER render={0} focused={1}" -f (Format-Hwnd -Hwnd $renderHwnd), $contentFocused)
            if ($contentFocused) {
                Start-Sleep -Milliseconds 80
                Write-Status ("FOCUS_SUCCESS foreground={0}" -f (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)))
                return $true
            }

            Write-Status "WARN: Top-level window is foreground, but tab content could not be focused. Browser extension command hotkey will still be sent."
            Write-Status ("FOCUS_SUCCESS foreground={0}" -f (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)))
            return $true
        }
    }

    Write-Status ("FOCUS_FAIL target={0} foreground={1}" -f (Get-WindowDebugSummary -Hwnd $Hwnd), (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)))
    return $false
}

function Send-HotkeyCtrlShiftNumber {
    param([int]$Number)

    Add-Win32Types

    if ($Number -ne 7 -and $Number -ne 8) {
        throw "Only Ctrl+Shift+7 and Ctrl+Shift+8 are allowed."
    }

    $numberScanCode = if ($Number -eq 7) { [UInt16]0x08 } else { [UInt16]0x09 }

    Write-Status ("SENDINPUT_BEGIN Ctrl+Shift+{0} foreground={1} INPUTSize={2}" -f $Number, (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)), [OrbitaArrangerWin32]::GetInputStructSize())
    $sent = [OrbitaArrangerWin32]::SendCtrlShiftNumberScanCode($numberScanCode)
    $lastError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    Write-Status ("SENDINPUT_RESULT Ctrl+Shift+{0} sent={1}/6 LastWin32Error={2} foreground={3}" -f $Number, $sent, $lastError, (Get-WindowDebugSummary -Hwnd (Get-ForegroundWindowHandle)))
    if ($sent -ne 6) {
        throw ("SendInput failed for Ctrl+Shift+{0}. Sent={1}/6 LastWin32Error={2} INPUTSize={3}" -f $Number, $sent, $lastError, [OrbitaArrangerWin32]::GetInputStructSize())
    }
}

function Send-PostArrangeHotkeys {
    param(
        [AllowNull()][object]$Windows,
        [int]$Number,
        [int]$FocusDelayMs,
        [int]$HotkeyDelayMs,
        [int]$ImportWaitTimeoutMs = 8000,
        [bool]$VerifyForeground,
        [bool]$Restore
    )

    if ($Number -ne 7 -and $Number -ne 8) {
        throw "Only Ctrl+Shift+7 and Ctrl+Shift+8 are allowed."
    }

    $success = 0
    $failed = 0
    $list = New-Object System.Collections.ArrayList
    Add-ItemsToArrayList -List $list -Items $Windows

    foreach ($window in $list) {
        Write-Status ("Focusing: {0}" -f $window.Title)
        if ($window.Title -match '(?i)\bNew Tab\b') {
            Write-Status ("WARN: Browser New Tab cannot run the extension content hotkey. Open any http/https website before Import Data or Start: {0}" -f $window.Title)
        }
        $focused = Focus-Window -Hwnd $window.Handle -Verify $VerifyForeground -Restore $Restore

        if (-not $focused) {
            Write-Status ("WARN: Skip hotkeys because window could not be focused: {0}" -f $window.Title)
            $failed++
            continue
        }

        Write-Status ("Focused: {0}" -f $window.Title)
        Start-Sleep -Milliseconds $FocusDelayMs

        try {
            $dataLinesBefore = $null
            if ($Number -eq 7) {
                $dataLinesBefore = Get-DataFileLineCountSafe
                $lineText = if ($null -eq $dataLinesBefore) { "<unknown>" } else { [string]$dataLinesBefore }
                Write-Status ("IMPORT_BEFORE title='{0}' dataFile='{1}' lines={2}" -f $window.Title, $script:DataFilePath, $lineText)
                if ($null -eq $dataLinesBefore) {
                    throw ("Cannot read UZBEKISTAN.txt before importing {0}. Hotkey was not sent." -f $window.Title)
                }
                if ([int]$dataLinesBefore -lt 7) {
                    throw ("UZBEKISTAN.txt has only {0} line(s) before importing {1}. Need 7 lines per profile. Hotkey was not sent." -f $dataLinesBefore, $window.Title)
                }
            }

            Send-HotkeyCtrlShiftNumber -Number $Number
            Write-Status ("Sent Ctrl+Shift+{0} to: {1}" -f $Number, $window.Title)

            if ($Number -eq 7) {
                $consumed = Wait-ForDataFileConsume -BeforeLineCount $dataLinesBefore -ExpectedDecrease 7 -TimeoutMs $ImportWaitTimeoutMs
                if (-not $consumed) {
                    Write-Status ("WARN: Import Data did not confirm 7 consumed lines for: {0}. Check extension debug log before retrying this window." -f $window.Title)
                    $failed++
                    continue
                }

                $acknowledged = Wait-ForImportTitleMarker -Hwnd $window.Handle -TimeoutMs $ImportWaitTimeoutMs
                if (-not $acknowledged) {
                    Write-Status ("WARN: Import Data consumed file lines but this profile did not show [IMPORT OK]: {0}. Reload extension/profile and check debug log before retrying." -f $window.Title)
                    $failed++
                    continue
                }
            }

            Start-Sleep -Milliseconds $HotkeyDelayMs
            $success++
        }
        catch {
            Write-Status ("WARN: Skip remaining hotkeys for {0}: {1}" -f $window.Title, $_.Exception.Message)
            $failed++
        }
    }

    Write-Status ("Ctrl+Shift+{0} done. Success={1} Failed={2}" -f $Number, $success, $failed)
}

function Get-PrimaryAndSecondaryScreens {
    $screens = Get-ScreenInfo
    $primary = [System.Windows.Forms.Screen]::PrimaryScreen
    $secondary = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1

    return [pscustomobject]@{
        All       = @($screens)
        Primary   = $primary
        Secondary = $secondary
    }
}

function Refresh-ScreenList {
    $screenInfo = Get-PrimaryAndSecondaryScreens
    $script:Screens = $screenInfo.All

    if ($script:MonitorMetaLabel -and -not $script:MonitorMetaLabel.IsDisposed) {
        $script:MonitorMetaLabel.Text = ("{0} monitor{1} detected" -f $script:Screens.Count, $(if ($script:Screens.Count -eq 1) { "" } else { "s" }))
    }

    Write-Status ("Monitors refreshed. Count={0}" -f $script:Screens.Count)
    foreach ($screen in $script:Screens) {
        $wa = $screen.WorkingArea
        $role = if ($screen.Primary) { "Primary" } else { "Secondary" }
        Write-Status ("{0}: {1}, WorkingArea {2},{3} {4}x{5}" -f $role, $screen.DeviceName, $wa.Left, $wa.Top, $wa.Width, $wa.Height)
    }
}

function Set-TargetMonitorLabels {
    param(
        [object]$Split,
        [bool]$HasSecondary
    )

    foreach ($window in @($Split.Primary)) {
        $window.TargetMonitor = "Primary"
    }

    foreach ($window in @($Split.Secondary)) {
        if ($HasSecondary) {
            $window.TargetMonitor = "Secondary"
        }
        else {
            $window.TargetMonitor = "Secondary (missing)"
        }
    }
}

function Add-WindowsToListView {
    param([object[]]$Windows)

    $script:WindowListView.BeginUpdate()
    $script:WindowListView.Items.Clear()

    $index = 1
    foreach ($window in @($Windows)) {
        $item = New-Object System.Windows.Forms.ListViewItem([string]$index)
        [void]$item.SubItems.Add($window.TargetMonitor)
        [void]$item.SubItems.Add($window.Title)
        [void]$item.SubItems.Add($window.ProcessName)
        [void]$item.SubItems.Add([string]$window.PID)
        [void]$item.SubItems.Add((Format-Hwnd -Hwnd $window.Handle))
        $item.Tag = $window
        [void]$script:WindowListView.Items.Add($item)
        $index++
    }

    $script:WindowListView.EndUpdate()

    $count = @($Windows).Count
    if ($script:WindowCountLabel -and -not $script:WindowCountLabel.IsDisposed) {
        $script:WindowCountLabel.Text = ("{0} profile{1}" -f $count, $(if ($count -eq 1) { "" } else { "s" }))
        $script:WindowCountLabel.Invalidate()
    }

    if ($script:WindowListView -and -not $script:WindowListView.IsDisposed) {
        $script:WindowListView.Scrollable = ($count -gt 0)
    }

    if ($script:EmptyStateLabel -and -not $script:EmptyStateLabel.IsDisposed) {
        $script:EmptyStateLabel.Visible = ($count -eq 0)
        if ($script:EmptyStateLabel.Visible) {
            $script:EmptyStateLabel.BringToFront()
        }
    }

    if ($script:EmptyScrollCover -and -not $script:EmptyScrollCover.IsDisposed) {
        $script:EmptyScrollCover.Visible = ($count -eq 0)
        if ($script:EmptyScrollCover.Visible) {
            $script:EmptyScrollCover.BringToFront()
        }
    }
}

function Refresh-WindowList {
    $keyword = $script:KeywordTextBox.Text
    $sortAlphabetically = [bool]$script:SortCheckBox.Checked
    $maxPrimary = [int]$script:MaxPrimaryNumber.Value
    $columns = [int]$script:ColumnsNumber.Value
    $gap = [int]$script:GapNumber.Value
    $marginLeft = [int]$script:MarginLeftNumber.Value
    $marginTop = [int]$script:MarginTopNumber.Value
    $marginRight = [int]$script:MarginRightNumber.Value
    $marginBottom = [int]$script:MarginBottomNumber.Value

    $keywordForLog = if ([string]::IsNullOrWhiteSpace($keyword)) { "<empty>" } else { $keyword }
    Write-Status ("Scanning GoLogin/Orbita windows... Keyword={0}" -f $keywordForLog)
    $windows = Get-VisibleWindows -Keyword $keyword
    $windows = Sort-ProfileWindows -Windows $windows -SortAlphabetically $sortAlphabetically

    $screenInfo = Get-PrimaryAndSecondaryScreens
    $split = Split-WindowsByMonitorRule -Windows $windows -MaxPrimary $maxPrimary
    Set-TargetMonitorLabels -Split $split -HasSecondary ($null -ne $screenInfo.Secondary)

    $script:CurrentWindows = @($windows)
    Add-WindowsToListView -Windows $script:CurrentWindows

    Write-Status ("Found {0} matching windows. Primary={1} Secondary={2}" -f $script:CurrentWindows.Count, @($split.Primary).Count, @($split.Secondary).Count)
    foreach ($window in @($script:CurrentWindows)) {
        Write-Status ("SCAN_MATCH target={0} hwnd={1} pid={2} process={3} title='{4}' path='{5}'" -f $window.TargetMonitor, (Format-Hwnd -Hwnd $window.Handle), $window.PID, $window.ProcessName, $window.Title, $window.Path)
    }

    if ($script:CurrentWindows.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($keyword)) {
        Write-Status ("WARN: No matched window title contains keyword '{0}'. Try clearing Profile title keyword, or keep 'profile' for titles like 'profile 49', '49. name@email.com', and 'name@email.com'." -f $keyword)
    }

    if (@($split.Primary).Count -gt 0) {
        try {
            $layout = Calculate-GridLayout -Count @($split.Primary).Count -Screen $screenInfo.Primary -Columns $columns -Gap $gap -MarginLeft $marginLeft -MarginTop $marginTop -MarginRight $marginRight -MarginBottom $marginBottom
            Write-Status ("Primary planned grid: {0} columns x {1} rows, window size {2}x{3}" -f $layout.Columns, $layout.Rows, $layout.CellWidth, $layout.CellHeight)
        }
        catch {
            Write-Status ("WARN: Primary grid planning failed: {0}" -f $_.Exception.Message)
        }
    }

    if (@($split.Secondary).Count -gt 0) {
        if ($screenInfo.Secondary) {
            try {
                $layout = Calculate-GridLayout -Count @($split.Secondary).Count -Screen $screenInfo.Secondary -Columns $columns -Gap $gap -MarginLeft $marginLeft -MarginTop $marginTop -MarginRight $marginRight -MarginBottom $marginBottom
                Write-Status ("Secondary planned grid: {0} columns x {1} rows, window size {2}x{3}" -f $layout.Columns, $layout.Rows, $layout.CellWidth, $layout.CellHeight)
            }
            catch {
                Write-Status ("WARN: Secondary grid planning failed: {0}" -f $_.Exception.Message)
            }
        }
        else {
            Write-Status "WARN: Secondary windows exist but no secondary monitor was detected. They will not be moved or receive hotkeys."
        }
    }

    return [pscustomobject]@{
        Windows    = @($script:CurrentWindows)
        Split      = $split
        ScreenInfo = $screenInfo
    }
}

function Invoke-ArrangeCore {
    Write-Status "Arrange started. Scanning again before moving windows."
    $state = Refresh-WindowList

    if (@($state.Windows).Count -eq 0) {
        Write-Status "WARN: No GoLogin/Orbita windows found."
        return @()
    }

    $columns = [int]$script:ColumnsNumber.Value
    $gap = [int]$script:GapNumber.Value
    $marginLeft = [int]$script:MarginLeftNumber.Value
    $marginTop = [int]$script:MarginTopNumber.Value
    $marginRight = [int]$script:MarginRightNumber.Value
    $marginBottom = [int]$script:MarginBottomNumber.Value
    $restore = [bool]$script:RestoreCheckBox.Checked

    $arrangedPrimary = Arrange-WindowsGrid -Windows @($state.Split.Primary) -Screen $state.ScreenInfo.Primary -Columns $columns -Gap $gap -MarginLeft $marginLeft -MarginTop $marginTop -MarginRight $marginRight -MarginBottom $marginBottom -Restore $restore
    $arrangedSecondary = @()

    if (@($state.Split.Secondary).Count -gt 0) {
        if ($state.ScreenInfo.Secondary) {
            $arrangedSecondary = Arrange-WindowsGrid -Windows @($state.Split.Secondary) -Screen $state.ScreenInfo.Secondary -Columns $columns -Gap $gap -MarginLeft $marginLeft -MarginTop $marginTop -MarginRight $marginRight -MarginBottom $marginBottom -Restore $restore
        }
        else {
            Write-Status "WARN: No secondary monitor detected. Secondary windows were not moved and will not receive hotkeys."
        }
    }

    $arranged = @($arrangedPrimary) + @($arrangedSecondary)
    Write-Status ("Arrange done. Moved={0} FailedOrSkipped={1}" -f $arranged.Count, (@($state.Windows).Count - $arranged.Count))
    return @($arranged)
}

function Invoke-Arrange {
    [void](Invoke-ArrangeCore)
}

function Invoke-ArrangeAndSendHotkey {
    param([int]$Number)

    $arranged = Invoke-ArrangeCore
    if (@($arranged).Count -eq 0) {
        Write-Status ("WARN: No arranged windows available for Ctrl+Shift+{0}." -f $Number)
        return
    }

    Write-Status ("Sending Ctrl+Shift+{0} only to arranged windows." -f $Number)
    Send-PostArrangeHotkeys -Windows $arranged -Number $Number -FocusDelayMs ([int]$script:FocusDelayNumber.Value) -HotkeyDelayMs ([int]$script:HotkeyDelayNumber.Value) -ImportWaitTimeoutMs ([int]$script:ImportWaitNumber.Value) -VerifyForeground ([bool]$script:VerifyForegroundCheckBox.Checked) -Restore ([bool]$script:RestoreCheckBox.Checked)
}

function Get-WindowByHandleFromFreshScan {
    param([IntPtr]$Handle)

    $keyword = $script:KeywordTextBox.Text
    $fresh = Get-VisibleWindows -Keyword $keyword
    foreach ($window in @($fresh)) {
        if ($window.Handle.ToInt64() -eq $Handle.ToInt64()) {
            return $window
        }
    }

    return $null
}

function Test-HotkeysOnSelectedWindow {
    if ($script:WindowListView.SelectedItems.Count -eq 0) {
        Write-Status "WARN: Select one window in the list before testing hotkeys."
        return
    }

    $selected = $script:WindowListView.SelectedItems[0]
    $selectedWindow = $selected.Tag
    if ($null -eq $selectedWindow) {
        Write-Status "WARN: Selected row has no window data."
        return
    }

    $window = Get-WindowByHandleFromFreshScan -Handle $selectedWindow.Handle
    if ($null -eq $window) {
        Write-Status "WARN: Selected window no longer exists or no longer passes the filter."
        return
    }

    Write-Status ("Testing hotkeys on selected window: {0}" -f $window.Title)
    $focused = Focus-Window -Hwnd $window.Handle -Verify ([bool]$script:VerifyForegroundCheckBox.Checked) -Restore ([bool]$script:RestoreCheckBox.Checked)
    if (-not $focused) {
        Write-Status ("WARN: Test skipped because selected window could not be focused: {0}" -f $window.Title)
        return
    }

    try {
        Start-Sleep -Milliseconds ([int]$script:FocusDelayNumber.Value)
        Send-HotkeyCtrlShiftNumber -Number 7
        Write-Status ("Sent Ctrl+Shift+7 to selected window: {0}" -f $window.Title)
        Start-Sleep -Milliseconds ([int]$script:HotkeyDelayNumber.Value)
        Send-HotkeyCtrlShiftNumber -Number 8
        Write-Status ("Sent Ctrl+Shift+8 to selected window: {0}" -f $window.Title)
    }
    catch {
        Write-Status ("WARN: Test hotkeys failed for selected window: {0}" -f $_.Exception.Message)
    }
}

function Convert-RectangleForJson {
    param([System.Drawing.Rectangle]$Rectangle)

    return [pscustomobject]@{
        left   = $Rectangle.Left
        top    = $Rectangle.Top
        width  = $Rectangle.Width
        height = $Rectangle.Height
    }
}

function Convert-ScreenForJson {
    param([System.Windows.Forms.Screen]$Screen)

    return [pscustomobject]@{
        deviceName  = $Screen.DeviceName
        primary     = [bool]$Screen.Primary
        bounds      = Convert-RectangleForJson -Rectangle $Screen.Bounds
        workingArea = Convert-RectangleForJson -Rectangle $Screen.WorkingArea
    }
}

function Convert-WindowForJson {
    param([object]$Window)

    return [pscustomobject]@{
        hwnd          = Format-Hwnd -Hwnd $Window.Handle
        handleValue   = [Int64]$Window.HandleValue
        pid           = [int]$Window.PID
        processName   = [string]$Window.ProcessName
        title         = [string]$Window.Title
        path          = [string]$Window.Path
        targetMonitor = [string]$Window.TargetMonitor
        enumIndex     = [int]$Window.EnumIndex
    }
}

function Get-HeadlessWindowState {
    param(
        [string]$ProfileKeyword,
        [bool]$SortAlphabetically,
        [int]$MaxPrimaryWindows,
        [int]$GridColumns,
        [int]$GridGap,
        [int]$GridMarginLeft,
        [int]$GridMarginTop,
        [int]$GridMarginRight,
        [int]$GridMarginBottom,
        [bool]$UseAutoColumns
    )

    $keywordForLog = if ([string]::IsNullOrWhiteSpace($ProfileKeyword)) { "<empty>" } else { $ProfileKeyword }
    Write-Status ("Headless scan started. Keyword={0}" -f $keywordForLog)

    $windows = Get-VisibleWindows -Keyword $ProfileKeyword
    $windows = Sort-ProfileWindows -Windows $windows -SortAlphabetically $SortAlphabetically
    $screenInfo = Get-PrimaryAndSecondaryScreens
    $split = Split-WindowsByMonitorRule -Windows $windows -MaxPrimary $MaxPrimaryWindows
    Set-TargetMonitorLabels -Split $split -HasSecondary ($null -ne $screenInfo.Secondary)

    $script:CurrentWindows = @($windows)
    $script:Screens = @($screenInfo.All)
    $primaryColumns = $GridColumns
    $secondaryColumns = $GridColumns

    Write-Status ("Found {0} matching windows. Primary={1} Secondary={2}" -f @($windows).Count, @($split.Primary).Count, @($split.Secondary).Count)
    foreach ($window in @($windows)) {
        Write-Status ("SCAN_MATCH target={0} hwnd={1} pid={2} process={3} title='{4}' path='{5}'" -f $window.TargetMonitor, (Format-Hwnd -Hwnd $window.Handle), $window.PID, $window.ProcessName, $window.Title, $window.Path)
    }

    if (@($split.Primary).Count -gt 0) {
        try {
            $minimumSize = if ($UseAutoColumns) {
                Get-WindowMinimumTrackSize -Windows @($split.Primary)
            }
            else {
                [pscustomobject]@{ Width = 1; Height = 1 }
            }
            $layout = Resolve-GridLayout -Count @($split.Primary).Count -Screen $screenInfo.Primary -Columns $GridColumns -UseAutoColumns $UseAutoColumns -MinimumWidth $minimumSize.Width -MinimumHeight $minimumSize.Height -Gap $GridGap -MarginLeft $GridMarginLeft -MarginTop $GridMarginTop -MarginRight $GridMarginRight -MarginBottom $GridMarginBottom
            $primaryColumns = $layout.Columns
            Write-Status ("Primary planned grid: {0} columns x {1} rows, window size {2}x{3}" -f $layout.Columns, $layout.Rows, $layout.CellWidth, $layout.CellHeight)
        }
        catch {
            Write-Status ("WARN: Primary grid planning failed: {0}" -f $_.Exception.Message)
        }
    }

    if (@($split.Secondary).Count -gt 0) {
        if ($screenInfo.Secondary) {
            try {
                $minimumSize = if ($UseAutoColumns) {
                    Get-WindowMinimumTrackSize -Windows @($split.Secondary)
                }
                else {
                    [pscustomobject]@{ Width = 1; Height = 1 }
                }
                $layout = Resolve-GridLayout -Count @($split.Secondary).Count -Screen $screenInfo.Secondary -Columns $GridColumns -UseAutoColumns $UseAutoColumns -MinimumWidth $minimumSize.Width -MinimumHeight $minimumSize.Height -Gap $GridGap -MarginLeft $GridMarginLeft -MarginTop $GridMarginTop -MarginRight $GridMarginRight -MarginBottom $GridMarginBottom
                $secondaryColumns = $layout.Columns
                Write-Status ("Secondary planned grid: {0} columns x {1} rows, window size {2}x{3}" -f $layout.Columns, $layout.Rows, $layout.CellWidth, $layout.CellHeight)
            }
            catch {
                Write-Status ("WARN: Secondary grid planning failed: {0}" -f $_.Exception.Message)
            }
        }
        else {
            Write-Status "WARN: Secondary windows exist but no secondary monitor was detected. They will not be moved."
        }
    }

    return [pscustomobject]@{
        Windows    = @($windows)
        Split      = $split
        ScreenInfo = $screenInfo
        PrimaryColumns = $primaryColumns
        SecondaryColumns = $secondaryColumns
    }
}

function Convert-HeadlessStateForJson {
    param(
        [object]$State,
        [string]$RunMode,
        [object[]]$MovedWindows = @()
    )

    $effectiveColumns = if (@($State.Split.Primary).Count -gt 0) {
        [int]$State.PrimaryColumns
    }
    elseif (@($State.Split.Secondary).Count -gt 0) {
        [int]$State.SecondaryColumns
    }
    else {
        [int]$Columns
    }

    return [pscustomobject]@{
        ok           = $true
        mode         = $RunMode
        keyword      = $Keyword
        columns      = $effectiveColumns
        maxPrimary   = $MaxPrimary
        debugLogPath = $script:DebugLogPath
        summary      = [pscustomobject]@{
            windowCount    = @($State.Windows).Count
            primaryCount   = @($State.Split.Primary).Count
            secondaryCount = @($State.Split.Secondary).Count
            movedCount     = @($MovedWindows).Count
            skippedCount   = [Math]::Max(0, (@($State.Windows).Count - @($MovedWindows).Count))
        }
        monitors     = @(@($State.ScreenInfo.All) | ForEach-Object { Convert-ScreenForJson -Screen $_ })
        windows      = @(@($State.Windows) | ForEach-Object { Convert-WindowForJson -Window $_ })
        movedWindows = @(@($MovedWindows) | ForEach-Object { Convert-WindowForJson -Window $_ })
    }
}

function Invoke-HeadlessMode {
    try {
        $sortAlphabetically = -not [bool]$NoSort
        $restoreWindows = -not [bool]$NoRestore

        if ($Columns -lt 1) {
            throw "Columns must be at least 1."
        }
        if ($MaxPrimary -lt 1) {
            throw "MaxPrimary must be at least 1."
        }

        $state = Get-HeadlessWindowState -ProfileKeyword $Keyword -SortAlphabetically $sortAlphabetically -MaxPrimaryWindows $MaxPrimary -GridColumns $Columns -GridGap $Gap -GridMarginLeft $MarginLeft -GridMarginTop $MarginTop -GridMarginRight $MarginRight -GridMarginBottom $MarginBottom -UseAutoColumns ([bool]$AutoColumns)
        $moved = @()

        if ($Mode -eq "Arrange" -and @($state.Windows).Count -gt 0) {
            Write-Status "Headless arrange started."
            $arrangedPrimary = Arrange-WindowsGrid -Windows @($state.Split.Primary) -Screen $state.ScreenInfo.Primary -Columns $Columns -Gap $Gap -MarginLeft $MarginLeft -MarginTop $MarginTop -MarginRight $MarginRight -MarginBottom $MarginBottom -Restore $restoreWindows -UseAutoColumns ([bool]$AutoColumns)
            $arrangedSecondary = @()

            if (@($state.Split.Secondary).Count -gt 0) {
                if ($state.ScreenInfo.Secondary) {
                    $arrangedSecondary = Arrange-WindowsGrid -Windows @($state.Split.Secondary) -Screen $state.ScreenInfo.Secondary -Columns $Columns -Gap $Gap -MarginLeft $MarginLeft -MarginTop $MarginTop -MarginRight $MarginRight -MarginBottom $MarginBottom -Restore $restoreWindows -UseAutoColumns ([bool]$AutoColumns)
                }
                else {
                    Write-Status "WARN: No secondary monitor detected. Secondary windows were not moved."
                }
            }

            $moved = @($arrangedPrimary) + @($arrangedSecondary)
            Write-Status ("Headless arrange done. Moved={0} FailedOrSkipped={1}" -f @($moved).Count, (@($state.Windows).Count - @($moved).Count))
        }

        $result = Convert-HeadlessStateForJson -State $state -RunMode $Mode -MovedWindows $moved
        if ($Json) {
            if ($FramedJson) {
                [Console]::Out.WriteLine('GLA_ARRANGER_RESULT:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($result | ConvertTo-Json -Depth 8))))
            } else { Write-Output ($result | ConvertTo-Json -Depth 8) }
        }
        else {
            Write-Output $result
        }
        $script:HeadlessModeExitCode = 0
        return
    }
    catch {
        $result = [pscustomobject]@{
            ok           = $false
            mode         = $Mode
            keyword      = $Keyword
            debugLogPath = $script:DebugLogPath
            error        = $_.Exception.Message
        }
        if ($Json) {
            if ($FramedJson) {
                [Console]::Out.WriteLine('GLA_ARRANGER_RESULT:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($result | ConvertTo-Json -Depth 8))))
            } else { Write-Output ($result | ConvertTo-Json -Depth 8) }
        }
        else {
            Write-Error $_.Exception.Message
        }
        $script:HeadlessModeExitCode = 1
        return
    }
}

function New-Label {
    param(
        [string]$Text,
        [int]$X,
        [int]$Y,
        [int]$Width = 120,
        [int]$Height = 20,
        [System.Drawing.Color]$ForeColor = [System.Drawing.Color]::Empty,
        [float]$Size = 9.25,
        [bool]$Bold = $false
    )

    $label = New-Object System.Windows.Forms.Label
    $label.Text = $Text
    $label.Location = New-Object System.Drawing.Point($X, $Y)
    $label.Size = New-Object System.Drawing.Size($Width, $Height)
    if ($ForeColor.IsEmpty) {
        $label.ForeColor = $script:UiColors.TextSecondary
    }
    else {
        $label.ForeColor = $ForeColor
    }
    $style = if ($Bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
    $label.Font = New-UiFont -Size $Size -Style $style
    $label.BackColor = [System.Drawing.Color]::Transparent
    $label.AutoEllipsis = $true
    return $label
}

function Get-PreferredFontName {
    param([string[]]$Candidates)

    $cacheKey = $Candidates -join "|"
    if ($script:FontCache.ContainsKey($cacheKey)) {
        return $script:FontCache[$cacheKey]
    }

    $installedFonts = New-Object System.Drawing.Text.InstalledFontCollection
    try {
        $installed = @{}
        foreach ($family in $installedFonts.Families) {
            $installed[$family.Name.ToLowerInvariant()] = $family.Name
        }

        foreach ($candidate in $Candidates) {
            $key = $candidate.ToLowerInvariant()
            if ($installed.ContainsKey($key)) {
                $script:FontCache[$cacheKey] = $installed[$key]
                return $script:FontCache[$cacheKey]
            }
        }
    }
    finally {
        $installedFonts.Dispose()
    }

    $script:FontCache[$cacheKey] = $Candidates[-1]
    return $script:FontCache[$cacheKey]
}

function New-UiFont {
    param(
        [float]$Size,
        [System.Drawing.FontStyle]$Style = [System.Drawing.FontStyle]::Regular,
        [ValidateSet("Display", "Text", "Mono")]
        [string]$Role = "Text"
    )

    $candidates = switch ($Role) {
        "Display" { @("Inter Display", "Segoe UI Variable Display", "Segoe UI Semibold", "Segoe UI") }
        "Mono" { @("JetBrains Mono", "Cascadia Mono", "Consolas") }
        default { @("Inter", "Segoe UI Variable Text", "Segoe UI") }
    }

    $fontName = Get-PreferredFontName -Candidates $candidates
    return New-Object System.Drawing.Font($fontName, $Size, $Style)
}

function Convert-ColorToColorRef {
    param([System.Drawing.Color]$Color)

    return (($Color.R -shl 16) -bor ($Color.G -shl 8) -bor $Color.B)
}

function Enable-DarkWindowChrome {
    param([System.Windows.Forms.Form]$Form)

    if (-not $Form -or $Form.IsDisposed) {
        return
    }

    try {
        $enabled = 1
        [void][OrbitaArrangerWin32]::DwmSetWindowAttribute($Form.Handle, 20, [ref]$enabled, 4)
        [void][OrbitaArrangerWin32]::DwmSetWindowAttribute($Form.Handle, 19, [ref]$enabled, 4)

        $borderColor = 0x00252B35
        $captionColor = 0x00050607
        $captionTextColor = 0x00F3F0E8
        [void][OrbitaArrangerWin32]::DwmSetWindowAttribute($Form.Handle, 34, [ref]$borderColor, 4)
        [void][OrbitaArrangerWin32]::DwmSetWindowAttribute($Form.Handle, 35, [ref]$captionColor, 4)
        [void][OrbitaArrangerWin32]::DwmSetWindowAttribute($Form.Handle, 36, [ref]$captionTextColor, 4)
    }
    catch {}
}

function Enable-DarkControlTheme {
    param([System.Windows.Forms.Control]$Control)

    if (-not $Control -or $Control.IsDisposed -or $Control.Handle -eq [IntPtr]::Zero) {
        return
    }

    try {
        [void][OrbitaArrangerWin32]::SetWindowTheme($Control.Handle, "DarkMode_Explorer", $null)
    }
    catch {}
}

function New-RoundedRectPath {
    param(
        [System.Drawing.Rectangle]$Bounds,
        [int]$Radius
    )

    $diameter = [Math]::Max(1, $Radius * 2)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    if ($Radius -le 0) {
        $path.AddRectangle($Bounds)
        return $path
    }

    $path.AddArc($Bounds.X, $Bounds.Y, $diameter, $diameter, 180, 90)
    $path.AddArc(($Bounds.Right - $diameter), $Bounds.Y, $diameter, $diameter, 270, 90)
    $path.AddArc(($Bounds.Right - $diameter), ($Bounds.Bottom - $diameter), $diameter, $diameter, 0, 90)
    $path.AddArc($Bounds.X, ($Bounds.Bottom - $diameter), $diameter, $diameter, 90, 90)
    $path.CloseFigure()
    return $path
}

function Set-RoundedControlRegion {
    param(
        [System.Windows.Forms.Control]$Control,
        [int]$Radius
    )

    if ($Control.Width -le 1 -or $Control.Height -le 1) {
        return
    }

    $bounds = New-Object System.Drawing.Rectangle(0, 0, $Control.Width, $Control.Height)
    $path = New-RoundedRectPath -Bounds $bounds -Radius $Radius
    $Control.Region = New-Object System.Drawing.Region($path)
    $path.Dispose()
}

function Set-RoundedPanelStyle {
    param(
        [System.Windows.Forms.Panel]$Panel,
        [System.Drawing.Color]$BackColor,
        [System.Drawing.Color]$BorderColor,
        [int]$Radius = 10,
        [System.Drawing.Color]$BackColor2 = [System.Drawing.Color]::Empty,
        [System.Drawing.Color]$HoverBorderColor = [System.Drawing.Color]::Empty,
        [bool]$AccentEdge = $false,
        [bool]$InsetHighlight = $true,
        [bool]$Shadow = $true
    )

    $Panel.BackColor = [System.Drawing.Color]::Transparent
    $Panel.BorderStyle = [System.Windows.Forms.BorderStyle]::None
    $Panel.Tag = [pscustomobject]@{
        Hover            = $false
        BackColor        = $BackColor
        BackColor2       = $BackColor2
        BorderColor      = $BorderColor
        HoverBorderColor = $HoverBorderColor
        Radius           = $Radius
        AccentEdge       = $AccentEdge
        InsetHighlight   = $InsetHighlight
        Shadow           = $Shadow
    }
    $Panel.Add_SizeChanged({
        param($sender, $eventArgs)
        Set-RoundedControlRegion -Control $sender -Radius $sender.Tag.Radius
        $sender.Invalidate()
    })
    if (-not $HoverBorderColor.IsEmpty) {
        $Panel.Add_MouseEnter({
            param($sender, $eventArgs)
            $sender.Tag.Hover = $true
            $sender.Invalidate()
        })
        $Panel.Add_MouseLeave({
            param($sender, $eventArgs)
            $sender.Tag.Hover = $false
            $sender.Invalidate()
        })
    }
    $Panel.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $style = $sender.Tag
        if ($style.Shadow -and $sender.Width -gt 16 -and $sender.Height -gt 16) {
            $shadowBounds = New-Object System.Drawing.Rectangle(2, 5, ([Math]::Max(1, $sender.Width - 5)), ([Math]::Max(1, $sender.Height - 7)))
            $shadowPath = New-RoundedRectPath -Bounds $shadowBounds -Radius $style.Radius
            $shadowBrush = New-Object System.Drawing.SolidBrush(([System.Drawing.Color]::FromArgb(77, 0, 0, 0)))
            $eventArgs.Graphics.FillPath($shadowBrush, $shadowPath)
            $shadowBrush.Dispose()
            $shadowPath.Dispose()
        }
        $rightInset = if ($style.Shadow) { 4 } else { 0 }
        $bottomInset = if ($style.Shadow) { 5 } else { 0 }
        $bounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width - 1 - $rightInset)), ([Math]::Max(1, $sender.Height - 1 - $bottomInset)))
        $path = New-RoundedRectPath -Bounds $bounds -Radius $style.Radius
        if ($style.BackColor2.IsEmpty) {
            $brush = New-Object System.Drawing.SolidBrush($style.BackColor)
        }
        else {
            $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($bounds, $style.BackColor, $style.BackColor2, [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
        }
        $borderToUse = if ($style.Hover -and -not $style.HoverBorderColor.IsEmpty) { $style.HoverBorderColor } else { $style.BorderColor }
        $pen = New-Object System.Drawing.Pen($borderToUse, 1)
        $eventArgs.Graphics.FillPath($brush, $path)
        $eventArgs.Graphics.DrawPath($pen, $path)
        if ($style.InsetHighlight -and $sender.Width -gt 24) {
            $highlightPen = New-Object System.Drawing.Pen(([System.Drawing.Color]::FromArgb(10, 255, 255, 255)), 1)
            $eventArgs.Graphics.DrawLine($highlightPen, 12, 1, ($sender.Width - 13), 1)
            $highlightPen.Dispose()
        }
        if ($style.AccentEdge -and $sender.Width -gt 36) {
            $accentPen = New-Object System.Drawing.Pen($script:UiColors.BorderGoldSubtle, 1)
            $eventArgs.Graphics.DrawLine($accentPen, 18, 1, ([Math]::Min($sender.Width - 18, 188)), 1)
            $accentPen.Dispose()
        }
        $pen.Dispose()
        $brush.Dispose()
        $path.Dispose()
    })
    Set-RoundedControlRegion -Control $Panel -Radius $Radius
}

function New-CardPanel {
    param(
        [int]$X,
        [int]$Y,
        [int]$Width,
        [int]$Height,
        [string]$Anchor = "Top,Left"
    )

    $panel = New-Object System.Windows.Forms.Panel
    $panel.Location = New-Object System.Drawing.Point($X, $Y)
    $panel.Size = New-Object System.Drawing.Size($Width, $Height)
    $panel.Anchor = $Anchor
    Set-RoundedPanelStyle -Panel $panel -BackColor $script:UiColors.SurfaceCardTop -BackColor2 $script:UiColors.SurfaceCardBottom -BorderColor $script:UiColors.Border -HoverBorderColor $script:UiColors.BorderGoldSubtle -Radius $script:UiRadius.Card -AccentEdge $true
    return $panel
}

function New-SectionIcon {
    param(
        [ValidateSet("Profile", "Arrangement", "Timing", "WindowList", "Log")]
        [string]$Kind,
        [int]$X,
        [int]$Y
    )

    $icon = New-Object System.Windows.Forms.Panel
    $icon.Location = New-Object System.Drawing.Point($X, $Y)
    $icon.Size = New-Object System.Drawing.Size(18, 18)
    $icon.BackColor = [System.Drawing.Color]::Transparent
    $icon.Tag = $Kind
    $icon.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $goldPen = New-Object System.Drawing.Pen($script:UiColors.Gold, 1.35)
        $mutedPen = New-Object System.Drawing.Pen($script:UiColors.BorderGoldSubtle, 1)
        $goldBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(190, $script:UiColors.Gold.R, $script:UiColors.Gold.G, $script:UiColors.Gold.B))

        switch ($sender.Tag) {
            "Profile" {
                $eventArgs.Graphics.DrawEllipse($goldPen, 5, 3, 8, 8)
                $eventArgs.Graphics.DrawArc($mutedPen, 2, 8, 14, 10, 200, 140)
                $eventArgs.Graphics.DrawLine($goldPen, 4, 16, 14, 16)
            }
            "Arrangement" {
                $eventArgs.Graphics.DrawRectangle($goldPen, 3, 4, 5, 5)
                $eventArgs.Graphics.DrawRectangle($mutedPen, 10, 4, 5, 5)
                $eventArgs.Graphics.DrawRectangle($mutedPen, 3, 11, 5, 5)
                $eventArgs.Graphics.DrawRectangle($goldPen, 10, 11, 5, 5)
            }
            "Timing" {
                $eventArgs.Graphics.DrawEllipse($goldPen, 3, 3, 12, 12)
                $eventArgs.Graphics.DrawLine($goldPen, 9, 5, 9, 9)
                $eventArgs.Graphics.DrawLine($goldPen, 9, 9, 12, 11)
                $eventArgs.Graphics.FillEllipse($goldBrush, 8, 8, 2, 2)
            }
            "WindowList" {
                $eventArgs.Graphics.DrawRectangle($goldPen, 2, 4, 14, 11)
                $eventArgs.Graphics.DrawLine($mutedPen, 2, 8, 16, 8)
                $eventArgs.Graphics.DrawLine($mutedPen, 6, 8, 6, 15)
                $eventArgs.Graphics.DrawLine($mutedPen, 10, 8, 10, 15)
            }
            default {
                $eventArgs.Graphics.DrawRectangle($goldPen, 3, 3, 12, 12)
                $eventArgs.Graphics.DrawLine($mutedPen, 6, 7, 13, 7)
                $eventArgs.Graphics.DrawLine($mutedPen, 6, 10, 12, 10)
                $eventArgs.Graphics.DrawLine($mutedPen, 6, 13, 10, 13)
            }
        }

        $goldBrush.Dispose()
        $mutedPen.Dispose()
        $goldPen.Dispose()
    })
    return $icon
}

function Add-InputChrome {
    param(
        [System.Windows.Forms.Control]$Control,
        [int]$X,
        [int]$Y,
        [int]$Width,
        [int]$Height = 32
    )

    $inputHost = New-Object System.Windows.Forms.Panel
    $inputHost.Location = New-Object System.Drawing.Point($X, $Y)
    $inputHost.Size = New-Object System.Drawing.Size($Width, $Height)
    $inputHost.BackColor = $script:UiColors.Field
    $inputHost.Tag = [pscustomobject]@{
        Hover   = $false
        Focused = $false
    }
    $inputHost.Add_SizeChanged({
        param($sender, $eventArgs)
        Set-RoundedControlRegion -Control $sender -Radius $script:UiRadius.Input
        $sender.Invalidate()
    })
    $inputHost.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $bounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width - 1)), ([Math]::Max(1, $sender.Height - 1)))
        $path = New-RoundedRectPath -Bounds $bounds -Radius $script:UiRadius.Input
        $brush = New-Object System.Drawing.SolidBrush($script:UiColors.Field)
        $borderColor = if ($sender.Tag.Focused) {
            $script:UiColors.Focus
        }
        elseif ($sender.Tag.Hover) {
            $script:UiColors.BorderGoldHover
        }
        else {
            $script:UiColors.BorderStrong
        }
        $pen = New-Object System.Drawing.Pen($borderColor, 1)
        $eventArgs.Graphics.FillPath($brush, $path)
        if ($sender.Tag.Focused) {
            $ringBounds = New-Object System.Drawing.Rectangle(1, 1, ([Math]::Max(1, $sender.Width - 3)), ([Math]::Max(1, $sender.Height - 3)))
            $ringPath = New-RoundedRectPath -Bounds $ringBounds -Radius ([Math]::Max(1, $script:UiRadius.Input - 1))
            $ringPen = New-Object System.Drawing.Pen($script:UiColors.FocusRing, 3)
            $eventArgs.Graphics.DrawPath($ringPen, $ringPath)
            $ringPen.Dispose()
            $ringPath.Dispose()
        }
        $eventArgs.Graphics.DrawPath($pen, $path)
        $pen.Dispose()
        $brush.Dispose()
        $path.Dispose()
    })

    $isNumericInput = ($Control -is [System.Windows.Forms.NumericUpDown])
    $controlWidth = [Math]::Max(24, $Width - 20)
    $Control.Location = New-Object System.Drawing.Point(10, 6)
    $Control.Size = New-Object System.Drawing.Size($controlWidth, ([Math]::Max(18, $Height - 12)))
    $Control.Anchor = "Top,Left,Right"
    $Control.BackColor = $script:UiColors.Field
    $Control.ForeColor = $script:UiColors.TextPrimary
    if ($Control.PSObject.Properties.Name -contains "BorderStyle") {
        $Control.BorderStyle = [System.Windows.Forms.BorderStyle]::None
    }
    $Control.Add_GotFocus({
        param($sender, $eventArgs)
        if ($sender.Parent) {
            $sender.Parent.Tag.Focused = $true
            $sender.Parent.Invalidate()
        }
    })
    $Control.Add_LostFocus({
        param($sender, $eventArgs)
        if ($sender.Parent) {
            $sender.Parent.Tag.Focused = $false
            $sender.Parent.Invalidate()
        }
    })
    $Control.Add_MouseEnter({
        param($sender, $eventArgs)
        if ($sender.Parent) {
            $sender.Parent.Tag.Hover = $true
            $sender.Parent.Invalidate()
        }
    })
    $Control.Add_MouseLeave({
        param($sender, $eventArgs)
        if ($sender.Parent) {
            $sender.Parent.Tag.Hover = $false
            $sender.Parent.Invalidate()
        }
    })
    $inputHost.Add_MouseEnter({
        param($sender, $eventArgs)
        $sender.Tag.Hover = $true
        $sender.Invalidate()
    })
    $inputHost.Add_MouseLeave({
        param($sender, $eventArgs)
        $sender.Tag.Hover = $false
        $sender.Invalidate()
    })
    $inputHost.Controls.Add($Control)
    if ($isNumericInput) {
        $arrowPanel = New-Object System.Windows.Forms.Panel
        $arrowPanel.Location = New-Object System.Drawing.Point(($Width - 31), 4)
        $arrowPanel.Size = New-Object System.Drawing.Size(22, ([Math]::Max(22, $Height - 8)))
        $arrowPanel.Anchor = "Top,Right"
        $arrowPanel.Cursor = [System.Windows.Forms.Cursors]::Hand
        $arrowPanel.Tag = [pscustomobject]@{
            Numeric   = $Control
            HoverHalf = 0
        }
        $arrowPanel.Add_MouseMove({
            param($sender, $eventArgs)
            $half = if ($eventArgs.Y -lt ($sender.Height / 2)) { 1 } else { 2 }
            if ($sender.Tag.HoverHalf -ne $half) {
                $sender.Tag.HoverHalf = $half
                $sender.Invalidate()
            }
        })
        $arrowPanel.Add_MouseLeave({
            param($sender, $eventArgs)
            $sender.Tag.HoverHalf = 0
            $sender.Invalidate()
        })
        $arrowPanel.Add_MouseDown({
            param($sender, $eventArgs)
            $numeric = $sender.Tag.Numeric
            if (-not $numeric -or $numeric.IsDisposed) {
                return
            }
            if ($eventArgs.Y -lt ($sender.Height / 2)) {
                if ($numeric.Value -lt $numeric.Maximum) {
                    $numeric.Value = [decimal]([Math]::Min([double]$numeric.Maximum, ([double]$numeric.Value + [double]$numeric.Increment)))
                }
            }
            else {
                if ($numeric.Value -gt $numeric.Minimum) {
                    $numeric.Value = [decimal]([Math]::Max([double]$numeric.Minimum, ([double]$numeric.Value - [double]$numeric.Increment)))
                }
            }
            $numeric.Focus()
        })
        $arrowPanel.Add_Paint({
            param($sender, $eventArgs)

            $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
            $bounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width - 1)), ([Math]::Max(1, $sender.Height - 1)))
            $path = New-RoundedRectPath -Bounds $bounds -Radius 6
            $fill = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml("#0B0E13"))
            $borderPen = New-Object System.Drawing.Pen($script:UiColors.BorderStrong, 1)
            $eventArgs.Graphics.FillPath($fill, $path)
            $eventArgs.Graphics.DrawPath($borderPen, $path)
            $dividerPen = New-Object System.Drawing.Pen($script:UiColors.BorderSoft, 1)
            $eventArgs.Graphics.DrawLine($dividerPen, 4, [int]($sender.Height / 2), ($sender.Width - 5), [int]($sender.Height / 2))
            $upColor = if ($sender.Tag.HoverHalf -eq 1) { $script:UiColors.Gold } else { $script:UiColors.TextMuted }
            $downColor = if ($sender.Tag.HoverHalf -eq 2) { $script:UiColors.Gold } else { $script:UiColors.TextMuted }
            $upBrush = New-Object System.Drawing.SolidBrush($upColor)
            $downBrush = New-Object System.Drawing.SolidBrush($downColor)
            $midX = [int]($sender.Width / 2)
            $upPoints = [System.Drawing.Point[]]@(
                (New-Object System.Drawing.Point($midX, 7)),
                (New-Object System.Drawing.Point(($midX - 4), 11)),
                (New-Object System.Drawing.Point(($midX + 4), 11))
            )
            $downBase = $sender.Height - 6
            $downPoints = [System.Drawing.Point[]]@(
                (New-Object System.Drawing.Point(($midX - 4), ($downBase - 4))),
                (New-Object System.Drawing.Point(($midX + 4), ($downBase - 4))),
                (New-Object System.Drawing.Point($midX, $downBase))
            )
            $eventArgs.Graphics.FillPolygon($upBrush, $upPoints)
            $eventArgs.Graphics.FillPolygon($downBrush, $downPoints)
            $downBrush.Dispose()
            $upBrush.Dispose()
            $dividerPen.Dispose()
            $borderPen.Dispose()
            $fill.Dispose()
            $path.Dispose()
        })
        $inputHost.Controls.Add($arrowPanel)
        $arrowPanel.BringToFront()
    }
    Set-RoundedControlRegion -Control $inputHost -Radius $script:UiRadius.Input
    $Control | Add-Member -NotePropertyName HostPanel -NotePropertyValue $inputHost -Force
    return $Control
}

function New-TextInput {
    param(
        [int]$X,
        [int]$Y,
        [int]$Width,
        [string]$Text = ""
    )

    $textBox = New-Object System.Windows.Forms.TextBox
    $textBox.Text = $Text
    $textBox.Font = New-UiFont -Size 9.5
    $textBox.Margin = New-Object System.Windows.Forms.Padding(0)
    $textBox.WordWrap = $false
    [void](Add-InputChrome -Control $textBox -X $X -Y $Y -Width $Width -Height 34)
    return $textBox
}

function New-NumericInput {
    param(
        [int]$X,
        [int]$Y,
        [int]$Value,
        [int]$Min,
        [int]$Max,
        [int]$Width = 70
    )

    $num = New-Object System.Windows.Forms.NumericUpDown
    $num.Minimum = $Min
    $num.Maximum = $Max
    $num.Value = $Value
    $num.Font = New-UiFont -Size 9.5
    $num.TextAlign = [System.Windows.Forms.HorizontalAlignment]::Center
    $num.Margin = New-Object System.Windows.Forms.Padding(0)
    foreach ($child in $num.Controls) {
        $child.BackColor = $script:UiColors.Field
        $child.ForeColor = if ($child.GetType().Name -like "*UpDownEdit*") { $script:UiColors.TextPrimary } else { $script:UiColors.TextMuted }
    }
    [void](Add-InputChrome -Control $num -X $X -Y $Y -Width $Width -Height 34)
    return $num
}

function Set-ModernButtonStyle {
    param(
        [System.Windows.Forms.Button]$Button,
        [ValidateSet("Primary", "Secondary", "Tertiary", "Danger")]
        [string]$Variant = "Secondary"
    )

    $Button.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $Button.UseVisualStyleBackColor = $false
    $Button.Font = New-UiFont -Size 9.25 -Style ([System.Drawing.FontStyle]::Bold)
    $Button.Cursor = [System.Windows.Forms.Cursors]::Hand
    $Button.FlatAppearance.BorderSize = 0
    $Button.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $Button.TabStop = $true
    $Button.Tag = [pscustomobject]@{
        Hover   = $false
        Pressed = $false
        Variant = $Variant
    }

    switch ($Variant) {
        "Primary" {
            $normalBack = $script:UiColors.Gold
            $hoverBack = $script:UiColors.GoldHighlight
            $pressedBack = $script:UiColors.GoldDeep
            $normalFore = $script:UiColors.Background
            $border = [System.Drawing.Color]::FromArgb(140, 255, 225, 145)
        }
        "Danger" {
            $normalBack = $script:UiColors.SurfaceStrip
            $hoverBack = $script:UiColors.DangerMuted
            $pressedBack = [System.Drawing.ColorTranslator]::FromHtml("#4A1D21")
            $normalFore = $script:UiColors.DangerText
            $border = [System.Drawing.Color]::FromArgb(135, 239, 92, 92)
        }
        "Tertiary" {
            $normalBack = $script:UiColors.SurfaceStrip
            $hoverBack = $script:UiColors.SurfaceCardHover
            $pressedBack = $script:UiColors.Field
            $normalFore = $script:UiColors.TextSecondary
            $border = $script:UiColors.Border
        }
        default {
            $normalBack = $script:UiColors.SurfaceStrip
            $hoverBack = $script:UiColors.SurfaceCardHover
            $pressedBack = $script:UiColors.Field
            $normalFore = [System.Drawing.ColorTranslator]::FromHtml("#D9DEE8")
            $border = $script:UiColors.BorderStrong
        }
    }

    if ($Variant -eq "Primary") {
        $Button.Font = New-UiFont -Size 9.5 -Style ([System.Drawing.FontStyle]::Bold)
    }

    $Button.Tag = [pscustomobject]@{
        Hover           = $false
        Pressed         = $false
        Variant         = $Variant
        NormalBack      = $normalBack
        HoverBack       = $hoverBack
        PressedBack     = $pressedBack
        NormalFore      = $normalFore
        Border          = $border
        Radius          = $script:UiRadius.Button
        Surface         = $script:UiColors.Surface
        TextMuted       = $script:UiColors.TextMuted
        BorderDefault   = $script:UiColors.Border
        BorderGoldHover = $script:UiColors.BorderGoldHover
        GoldTop         = $script:UiColors.GoldTop
        Gold            = $script:UiColors.Gold
        GoldHighlight   = $script:UiColors.GoldHighlight
        GoldDeep        = $script:UiColors.GoldDeep
        Background      = $script:UiColors.Background
        Focus           = $script:UiColors.Focus
    }

    $Button.BackColor = $normalBack
    $Button.ForeColor = $normalFore
    $Button.FlatAppearance.BorderColor = $border
    $Button.FlatAppearance.MouseOverBackColor = $hoverBack
    $Button.FlatAppearance.MouseDownBackColor = $pressedBack

    $Button.Add_MouseEnter({
        param($sender, $eventArgs)
        $sender.Tag.Hover = $true
        $sender.BackColor = $sender.Tag.HoverBack
        $sender.Invalidate()
    })
    $Button.Add_MouseLeave({
        param($sender, $eventArgs)
        $sender.Tag.Hover = $false
        $sender.Tag.Pressed = $false
        $sender.BackColor = $sender.Tag.NormalBack
        $sender.Invalidate()
    })
    $Button.Add_MouseDown({
        param($sender, $eventArgs)
        $sender.Tag.Pressed = $true
        $sender.Invalidate()
    })
    $Button.Add_MouseUp({
        param($sender, $eventArgs)
        $sender.Tag.Pressed = $false
        $sender.Invalidate()
    })
    $Button.Add_SizeChanged({
        param($sender, $eventArgs)
        Set-RoundedControlRegion -Control $sender -Radius $sender.Tag.Radius
        $sender.Invalidate()
    })
    $Button.Add_GotFocus({ param($sender, $eventArgs) $sender.Invalidate() })
    $Button.Add_LostFocus({ param($sender, $eventArgs) $sender.Invalidate() })
    $Button.Add_EnabledChanged({ param($sender, $eventArgs) $sender.Invalidate() })
    $Button.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $bounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width - 1)), ([Math]::Max(1, $sender.Height - 1)))
        $style = $sender.Tag
        $path = New-RoundedRectPath -Bounds $bounds -Radius $style.Radius
        $isPrimary = ($style.Variant -eq "Primary")
        $isDanger = ($style.Variant -eq "Danger")
        if (-not $sender.Enabled) {
            $fill = $style.Surface
            $fill2 = [System.Drawing.Color]::Empty
            $fore = $style.TextMuted
            $drawBorder = $style.BorderDefault
        }
        elseif ($isPrimary) {
            if ($style.Pressed) {
                $fill = $style.GoldDeep
                $fill2 = $style.Gold
            }
            elseif ($style.Hover) {
                $fill = $style.GoldHighlight
                $fill2 = $style.Gold
            }
            else {
                $fill = $style.GoldTop
                $fill2 = $style.GoldDeep
            }
            $fore = $style.Background
            $drawBorder = [System.Drawing.Color]::FromArgb(140, 255, 225, 145)
        }
        else {
            if ($style.Pressed) {
                $fill = $style.PressedBack
            }
            elseif ($style.Hover) {
                $fill = $style.HoverBack
            }
            else {
                $fill = $style.NormalBack
            }
            $fill2 = [System.Drawing.Color]::Empty
            $fore = $style.NormalFore
            $drawBorder = if ($style.Hover -and -not $isDanger) { $style.BorderGoldHover } else { $style.Border }
        }

        if ($isPrimary -and $sender.Enabled) {
            $shadowBounds = New-Object System.Drawing.Rectangle(1, 4, ([Math]::Max(1, $sender.Width - 3)), ([Math]::Max(1, $sender.Height - 5)))
            $shadowPath = New-RoundedRectPath -Bounds $shadowBounds -Radius $style.Radius
            $shadowAlpha = if ($style.Pressed) { 28 } elseif ($style.Hover) { 62 } else { 56 }
            $shadowBrush = New-Object System.Drawing.SolidBrush(([System.Drawing.Color]::FromArgb($shadowAlpha, 216, 170, 79)))
            $eventArgs.Graphics.FillPath($shadowBrush, $shadowPath)
            $shadowBrush.Dispose()
            $shadowPath.Dispose()
        }

        if ($fill2.IsEmpty) {
            $brush = New-Object System.Drawing.SolidBrush($fill)
        }
        else {
            $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($bounds, $fill, $fill2, [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
            if ($isPrimary -and $sender.Enabled) {
                $blend = New-Object System.Drawing.Drawing2D.ColorBlend
                if ($style.Pressed) {
                    $blend.Colors = [System.Drawing.Color[]]@($style.Gold, $style.GoldDeep, ([System.Drawing.ColorTranslator]::FromHtml("#7D5519")))
                }
                elseif ($style.Hover) {
                    $blend.Colors = [System.Drawing.Color[]]@(([System.Drawing.ColorTranslator]::FromHtml("#FAE6A6")), $style.GoldTop, $style.GoldDeep)
                }
                else {
                    $blend.Colors = [System.Drawing.Color[]]@($style.GoldTop, $style.Gold, $style.GoldDeep)
                }
                $blend.Positions = [single[]]@(0.0, 0.52, 1.0)
                $brush.InterpolationColors = $blend
            }
        }
        $pen = New-Object System.Drawing.Pen($drawBorder, 1)
        $eventArgs.Graphics.FillPath($brush, $path)
        $eventArgs.Graphics.DrawPath($pen, $path)
        if ($isPrimary -and $sender.Enabled) {
            $topPen = New-Object System.Drawing.Pen(([System.Drawing.Color]::FromArgb(71, 255, 255, 255)), 1)
            $eventArgs.Graphics.DrawLine($topPen, 10, 1, ($sender.Width - 11), 1)
            $innerPen = New-Object System.Drawing.Pen(([System.Drawing.Color]::FromArgb(56, 0, 0, 0)), 1)
            $eventArgs.Graphics.DrawLine($innerPen, 11, ($sender.Height - 2), ($sender.Width - 12), ($sender.Height - 2))
            $innerPen.Dispose()
            $topPen.Dispose()
        }
        if ($sender.Focused -and $sender.Enabled) {
            $focusBounds = New-Object System.Drawing.Rectangle(2, 2, ([Math]::Max(1, $sender.Width - 5)), ([Math]::Max(1, $sender.Height - 5)))
            $focusPath = New-RoundedRectPath -Bounds $focusBounds -Radius ([Math]::Max(1, $style.Radius - 2))
            $focusPen = New-Object System.Drawing.Pen($style.Focus, 1)
            $eventArgs.Graphics.DrawPath($focusPen, $focusPath)
            $focusPen.Dispose()
            $focusPath.Dispose()
        }
        $textBounds = New-Object System.Drawing.Rectangle(8, 0, ([Math]::Max(1, $sender.Width - 16)), $sender.Height)
        $flags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, $sender.Text, $sender.Font, $textBounds, $fore, $flags)
        $pen.Dispose()
        $brush.Dispose()
        $path.Dispose()
    })
    Set-RoundedControlRegion -Control $Button -Radius $Button.Tag.Radius
}

function Set-ModernCheckBoxStyle {
    param([System.Windows.Forms.CheckBox]$CheckBox)

    $labelText = $CheckBox.Text
    $CheckBox.AccessibleName = $labelText
    $CheckBox.Text = ""
    $CheckBox.ForeColor = $script:UiColors.TextBody
    $CheckBox.BackColor = [System.Drawing.Color]::Transparent
    $CheckBox.Font = New-UiFont -Size 9
    $CheckBox.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $CheckBox.FlatAppearance.BorderColor = $script:UiColors.BorderStrong
    $CheckBox.FlatAppearance.CheckedBackColor = $script:UiColors.Gold
    $CheckBox.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::Transparent
    $CheckBox.Cursor = [System.Windows.Forms.Cursors]::Hand
    $CheckBox.Tag = [pscustomobject]@{
        Hover = $false
        Text  = $labelText
    }
    $CheckBox.Add_MouseEnter({
        param($sender, $eventArgs)
        $sender.Tag.Hover = $true
        $sender.Invalidate()
    })
    $CheckBox.Add_MouseLeave({
        param($sender, $eventArgs)
        $sender.Tag.Hover = $false
        $sender.Invalidate()
    })
    $CheckBox.Add_CheckedChanged({
        param($sender, $eventArgs)
        $sender.Invalidate()
    })
    $CheckBox.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $eventArgs.Graphics.Clear($script:UiColors.SurfaceCardBottom)
        $boxY = [Math]::Max(3, [int](($sender.Height - 15) / 2))
        $boxRect = New-Object System.Drawing.Rectangle(1, $boxY, 15, 15)
        $boxPath = New-RoundedRectPath -Bounds $boxRect -Radius 3
        $fill = if ($sender.Checked) { $script:UiColors.Gold } else { $script:UiColors.Field }
        $border = if ($sender.Focused -or $sender.Tag.Hover) { $script:UiColors.BorderGoldHover } else { $script:UiColors.BorderStrong }
        $brush = New-Object System.Drawing.SolidBrush($fill)
        $pen = New-Object System.Drawing.Pen($border, 1)
        $eventArgs.Graphics.FillPath($brush, $boxPath)
        $eventArgs.Graphics.DrawPath($pen, $boxPath)
        if ($sender.Checked) {
            $checkPen = New-Object System.Drawing.Pen($script:UiColors.Background, 2)
            $checkPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
            $checkPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
            $eventArgs.Graphics.DrawLine($checkPen, 5, ($boxY + 8), 8, ($boxY + 11))
            $eventArgs.Graphics.DrawLine($checkPen, 8, ($boxY + 11), 13, ($boxY + 5))
            $checkPen.Dispose()
        }
        $textColor = if ($sender.Enabled) { $script:UiColors.TextBody } else { $script:UiColors.TextMuted }
        $textBounds = New-Object System.Drawing.Rectangle(24, 0, ([Math]::Max(1, $sender.Width - 24)), $sender.Height)
        $flags = [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::Left -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, $sender.Tag.Text, $sender.Font, $textBounds, $textColor, $flags)
        $pen.Dispose()
        $brush.Dispose()
        $boxPath.Dispose()
    })
}

function Set-AppStatus {
    param(
        [string]$Text,
        [ValidateSet("Ready", "Running", "Warning", "Error")]
        [string]$Tone = "Ready"
    )

    if (-not $script:StatusChipLabel -or $script:StatusChipLabel.IsDisposed) {
        return
    }

    $script:StatusChipLabel.Text = $Text
    switch ($Tone) {
        "Running" {
            $script:StatusChipLabel.BackColor = $script:UiColors.StatusRunningBack
            $script:StatusChipLabel.ForeColor = $script:UiColors.TextBody
        }
        "Warning" {
            $script:StatusChipLabel.BackColor = $script:UiColors.StatusWarningBack
            $script:StatusChipLabel.ForeColor = $script:UiColors.Warning
        }
        "Error" {
            $script:StatusChipLabel.BackColor = $script:UiColors.StatusErrorBack
            $script:StatusChipLabel.ForeColor = $script:UiColors.Error
        }
        default {
            $script:StatusChipLabel.BackColor = $script:UiColors.StatusReadyBack
            $script:StatusChipLabel.ForeColor = $script:UiColors.StatusReadyText
        }
    }
    $script:StatusChipLabel.Tag = [pscustomobject]@{
        Text = $Text
        Tone = $Tone
    }
    $script:StatusChipLabel.Invalidate()
}

function Set-AppStatusFromMessage {
    param([string]$Message)

    if ([string]::IsNullOrWhiteSpace($Message)) {
        return
    }

    if ($Message -match "^(WARN|FOCUS_FAIL)|failed|Failed|timeout") {
        Set-AppStatus -Text "Needs attention" -Tone "Warning"
    }
    elseif ($Message -match "Scanning|Arrange started|Sending|Focusing|IMPORT_WAIT begin") {
        Set-AppStatus -Text "Running" -Tone "Running"
    }
    elseif ($Message -match "Ready|done|Copied log|Log view cleared|Found ") {
        Set-AppStatus -Text "Ready" -Tone "Ready"
    }
}

function Enable-ModernListViewTheme {
    param([System.Windows.Forms.ListView]$ListView)

    $ListView.OwnerDraw = $true
    $ListView.GridLines = $false
    $ListView.ShowItemToolTips = $true
    $ListView.HeaderStyle = [System.Windows.Forms.ColumnHeaderStyle]::Nonclickable
    $ListView.BorderStyle = [System.Windows.Forms.BorderStyle]::None
    $ListView.BackColor = $script:UiColors.TableBackground
    $ListView.ForeColor = $script:UiColors.TextBody
    $ListView.Tag = [pscustomobject]@{
        HoverIndex = -1
    }
    $rowHeightImageList = New-Object System.Windows.Forms.ImageList
    $rowHeightImageList.ImageSize = New-Object System.Drawing.Size(1, 27)
    $ListView.SmallImageList = $rowHeightImageList
    $ListView.Add_MouseMove({
        param($sender, $eventArgs)
        $hit = $sender.HitTest($eventArgs.Location)
        $hoverIndex = if ($hit -and $hit.Item) { $hit.Item.Index } else { -1 }
        if ($sender.Tag.HoverIndex -ne $hoverIndex) {
            $sender.Tag.HoverIndex = $hoverIndex
            $sender.Invalidate()
        }
    })
    $ListView.Add_MouseLeave({
        param($sender, $eventArgs)
        if ($sender.Tag.HoverIndex -ne -1) {
            $sender.Tag.HoverIndex = -1
            $sender.Invalidate()
        }
    })

    $ListView.Add_DrawColumnHeader({
        param($sender, $eventArgs)

        $eventArgs.DrawDefault = $false
        $brush = New-Object System.Drawing.SolidBrush($script:UiColors.TableHeader)
        $pen = New-Object System.Drawing.Pen($script:UiColors.BorderSoft, 1)
        $eventArgs.Graphics.FillRectangle($brush, $eventArgs.Bounds)
        $eventArgs.Graphics.DrawLine($pen, $eventArgs.Bounds.Left, ($eventArgs.Bounds.Bottom - 1), $eventArgs.Bounds.Right, ($eventArgs.Bounds.Bottom - 1))
        if ($eventArgs.Bounds.Right -lt $sender.Width) {
            $eventArgs.Graphics.DrawLine($pen, ($eventArgs.Bounds.Right - 1), $eventArgs.Bounds.Top, ($eventArgs.Bounds.Right - 1), $eventArgs.Bounds.Bottom)
        }

        $textBounds = New-Object System.Drawing.Rectangle(($eventArgs.Bounds.X + 10), $eventArgs.Bounds.Y, ($eventArgs.Bounds.Width - 14), $eventArgs.Bounds.Height)
        $flags = [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::Left -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, $eventArgs.Header.Text, $sender.Font, $textBounds, $script:UiColors.TextBody, $flags)
        $pen.Dispose()
        $brush.Dispose()
    })

    $ListView.Add_DrawItem({
        param($sender, $eventArgs)
        if ($sender.View -ne [System.Windows.Forms.View]::Details) {
            $eventArgs.DrawDefault = $true
        }
    })

    $ListView.Add_DrawSubItem({
        param($sender, $eventArgs)

        $selected = $eventArgs.Item.Selected
        $rowBack = if ($selected) {
            $script:UiColors.SelectedRow
        }
        elseif ($eventArgs.Item.Index -eq $sender.Tag.HoverIndex) {
            $script:UiColors.RowHover
        }
        elseif (($eventArgs.Item.Index % 2) -eq 0) {
            $script:UiColors.TableBackground
        }
        else {
            [System.Drawing.ColorTranslator]::FromHtml("#080A0D")
        }

        $brush = New-Object System.Drawing.SolidBrush($rowBack)
        $linePen = New-Object System.Drawing.Pen($script:UiColors.BorderSoft, 1)
        $eventArgs.Graphics.FillRectangle($brush, $eventArgs.Bounds)
        $eventArgs.Graphics.DrawLine($linePen, $eventArgs.Bounds.Left, ($eventArgs.Bounds.Bottom - 1), $eventArgs.Bounds.Right, ($eventArgs.Bounds.Bottom - 1))
        if ($eventArgs.ColumnIndex -lt ($sender.Columns.Count - 1)) {
            $eventArgs.Graphics.DrawLine($linePen, ($eventArgs.Bounds.Right - 1), $eventArgs.Bounds.Top, ($eventArgs.Bounds.Right - 1), $eventArgs.Bounds.Bottom)
        }

        $textColor = if ($eventArgs.ColumnIndex -eq 0) {
            $script:UiColors.GoldHighlight
        }
        elseif ($eventArgs.ColumnIndex -ge 4) {
            $script:UiColors.TextSecondary
        }
        else {
            $script:UiColors.TextBody
        }
        $textBounds = New-Object System.Drawing.Rectangle(($eventArgs.Bounds.X + 10), $eventArgs.Bounds.Y, ($eventArgs.Bounds.Width - 12), $eventArgs.Bounds.Height)
        $flags = [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::Left -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, $eventArgs.SubItem.Text, $sender.Font, $textBounds, $textColor, $flags)
        $linePen.Dispose()
        $brush.Dispose()
    })
}

function Initialize-Gui {
    Add-Win32Types
    [System.Windows.Forms.Application]::EnableVisualStyles()

    $bg = $script:UiColors.Background
    $surface = $script:UiColors.SurfaceCard
    $surfaceElevated = $script:UiColors.SurfaceElevated
    $accent = $script:UiColors.GoldHighlight
    $text = $script:UiColors.TextPrimary
    $muted = $script:UiColors.TextSecondary
    $border = $script:UiColors.Border

    $form = New-Object System.Windows.Forms.Form
    $form.Text = "Stripe Window Arranger"
    $form.StartPosition = "CenterScreen"
    $form.Size = New-Object System.Drawing.Size(1200, 860)
    $form.MinimumSize = New-Object System.Drawing.Size(1100, 800)
    $form.Font = New-UiFont -Size 9.25
    $form.BackColor = $bg
    $form.Add_HandleCreated({
        param($sender, $eventArgs)
        Enable-DarkWindowChrome -Form $sender
    })
    $form.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $bgBounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.ClientSize.Width)), ([Math]::Max(1, $sender.ClientSize.Height)))
        $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($bgBounds, $script:UiColors.BackgroundTop, $script:UiColors.Background, [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
        $eventArgs.Graphics.FillRectangle($bgBrush, $bgBounds)
        $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
        $glowPath.AddEllipse(-210, -190, 620, 360)
        $glowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush -ArgumentList $glowPath
        $glowBrush.CenterColor = $script:UiColors.BackgroundGlow
        $glowBrush.SurroundColors = [System.Drawing.Color[]]@([System.Drawing.Color]::Transparent)
        $eventArgs.Graphics.FillPath($glowBrush, $glowPath)
        $glowBrush.Dispose()
        $glowPath.Dispose()
        $bgBrush.Dispose()
    })

    $headerPanel = New-Object System.Windows.Forms.Panel
    $headerPanel.Location = New-Object System.Drawing.Point(0, 0)
    $headerPanel.Size = New-Object System.Drawing.Size(1184, 92)
    $headerPanel.Anchor = "Top,Left,Right"
    $headerPanel.BackColor = $bg
    $headerPanel.Add_Paint({
        param($sender, $eventArgs)
        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $headerBounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width)), ([Math]::Max(1, $sender.Height)))
        $headerBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($headerBounds, $script:UiColors.HeaderTop, $script:UiColors.HeaderBottom, [System.Drawing.Drawing2D.LinearGradientMode]::Vertical)
        $eventArgs.Graphics.FillRectangle($headerBrush, $headerBounds)
        $headerGlowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
        $headerGlowPath.AddEllipse(-55, -82, 360, 180)
        $headerGlowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush -ArgumentList $headerGlowPath
        $headerGlowBrush.CenterColor = $script:UiColors.BackgroundGlow
        $headerGlowBrush.SurroundColors = [System.Drawing.Color[]]@([System.Drawing.Color]::Transparent)
        $eventArgs.Graphics.FillPath($headerGlowBrush, $headerGlowPath)
        $pen = New-Object System.Drawing.Pen($script:UiColors.BorderSoft, 1)
        $eventArgs.Graphics.DrawLine($pen, 0, ($sender.Height - 1), $sender.Width, ($sender.Height - 1))
        $goldPen = New-Object System.Drawing.Pen($script:UiColors.BorderGoldSubtle, 1)
        $eventArgs.Graphics.DrawLine($goldPen, 24, ($sender.Height - 2), 210, ($sender.Height - 2))
        $goldPen.Dispose()
        $pen.Dispose()
        $headerGlowBrush.Dispose()
        $headerGlowPath.Dispose()
        $headerBrush.Dispose()
    })

    $logoMark = New-Object System.Windows.Forms.Panel
    $logoMark.Location = New-Object System.Drawing.Point(24, 20)
    $logoMark.Size = New-Object System.Drawing.Size(46, 46)
    $logoMark.BackColor = [System.Drawing.Color]::Transparent
    $logoMark.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $outer = New-Object System.Drawing.Rectangle(9, 9, 28, 28)
        $orbit = New-Object System.Drawing.Rectangle(2, 13, 42, 20)
        $orbitMatrix = New-Object System.Drawing.Drawing2D.Matrix
        $orbitMatrix.RotateAt(-18, (New-Object System.Drawing.PointF -ArgumentList 23.0, 23.0))
        $eventArgs.Graphics.Transform = $orbitMatrix
        $orbitPen = New-Object System.Drawing.Pen($script:UiColors.BorderGoldHover, 1)
        $eventArgs.Graphics.DrawEllipse($orbitPen, $orbit)
        $eventArgs.Graphics.ResetTransform()
        $ringPen = New-Object System.Drawing.Pen($script:UiColors.Gold, 2)
        $dimPen = New-Object System.Drawing.Pen($script:UiColors.BorderStrong, 1)
        $dotBrush = New-Object System.Drawing.SolidBrush($script:UiColors.GoldHighlight)
        $eventArgs.Graphics.DrawEllipse($dimPen, $outer)
        $eventArgs.Graphics.DrawArc($ringPen, $outer, 210, 245)
        $eventArgs.Graphics.FillEllipse($dotBrush, 33, 11, 6, 6)
        $dotBrush.Dispose()
        $dimPen.Dispose()
        $ringPen.Dispose()
        $orbitPen.Dispose()
        $orbitMatrix.Dispose()
    })

    $titleLabel = New-Object System.Windows.Forms.Label
    $titleLabel.Text = "Stripe Window Arranger"
    $titleLabel.Location = New-Object System.Drawing.Point(82, 16)
    $titleLabel.Size = New-Object System.Drawing.Size(470, 36)
    $titleLabel.ForeColor = $accent
    $titleLabel.Font = New-UiFont -Size 20.5 -Style ([System.Drawing.FontStyle]::Bold) -Role "Display"
    $titleLabel.BackColor = [System.Drawing.Color]::Transparent

    $titleShadowLabel = New-Object System.Windows.Forms.Label
    $titleShadowLabel.Text = $titleLabel.Text
    $titleShadowLabel.Location = New-Object System.Drawing.Point(83, 17)
    $titleShadowLabel.Size = $titleLabel.Size
    $titleShadowLabel.ForeColor = [System.Drawing.Color]::FromArgb(26, 216, 170, 79)
    $titleShadowLabel.Font = $titleLabel.Font
    $titleShadowLabel.BackColor = [System.Drawing.Color]::Transparent

    $subTitleLabel = New-Object System.Windows.Forms.Label
    $subTitleLabel.Text = "Stripe auto-fill console for GoLogin / Orbita profiles."
    $subTitleLabel.Location = New-Object System.Drawing.Point(84, 55)
    $subTitleLabel.Size = New-Object System.Drawing.Size(620, 22)
    $subTitleLabel.ForeColor = $script:UiColors.TextSubtle
    $subTitleLabel.Font = New-UiFont -Size 9
    $subTitleLabel.BackColor = [System.Drawing.Color]::Transparent

    $script:StatusChipLabel = New-Object System.Windows.Forms.Label
    $script:StatusChipLabel.Location = New-Object System.Drawing.Point(1022, 20)
    $script:StatusChipLabel.Size = New-Object System.Drawing.Size(126, 29)
    $script:StatusChipLabel.Anchor = "Top,Right"
    $script:StatusChipLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $script:StatusChipLabel.Font = New-UiFont -Size 8.75 -Style ([System.Drawing.FontStyle]::Bold)
    $script:StatusChipLabel.Add_SizeChanged({
        param($sender, $eventArgs)
        Set-RoundedControlRegion -Control $sender -Radius $script:UiRadius.Pill
    })
    $script:StatusChipLabel.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $bounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width - 1)), ([Math]::Max(1, $sender.Height - 1)))
        $path = New-RoundedRectPath -Bounds $bounds -Radius $script:UiRadius.Pill
        $brush = New-Object System.Drawing.SolidBrush($sender.BackColor)
        $statusTone = if ($sender.Tag -and ($sender.Tag.PSObject.Properties.Name -contains "Tone")) { $sender.Tag.Tone } else { "Ready" }
        $statusText = if ($sender.Tag -and ($sender.Tag.PSObject.Properties.Name -contains "Text")) { $sender.Tag.Text } else { $sender.Text }
        $borderColor = switch ($statusTone) {
            "Warning" { [System.Drawing.Color]::FromArgb(95, 229, 184, 92) }
            "Error" { [System.Drawing.Color]::FromArgb(95, 239, 92, 92) }
            default { [System.Drawing.Color]::FromArgb(90, 72, 213, 151) }
        }
        $pen = New-Object System.Drawing.Pen($borderColor, 1)
        $eventArgs.Graphics.FillPath($brush, $path)
        $eventArgs.Graphics.DrawPath($pen, $path)
        $dotBrush = New-Object System.Drawing.SolidBrush($sender.ForeColor)
        $eventArgs.Graphics.FillEllipse($dotBrush, 15, 11, 7, 7)
        $textBounds = New-Object System.Drawing.Rectangle(30, 0, ([Math]::Max(1, $sender.Width - 42)), $sender.Height)
        $flags = [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::Left -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, $statusText, $sender.Font, $textBounds, $sender.ForeColor, $flags)
        $dotBrush.Dispose()
        $pen.Dispose()
        $brush.Dispose()
        $path.Dispose()
    })
    Set-AppStatus -Text "Ready" -Tone "Ready"
    Set-RoundedControlRegion -Control $script:StatusChipLabel -Radius $script:UiRadius.Pill

    $script:MonitorMetaLabel = New-Object System.Windows.Forms.Label
    $script:MonitorMetaLabel.Location = New-Object System.Drawing.Point(758, 56)
    $script:MonitorMetaLabel.Size = New-Object System.Drawing.Size(390, 22)
    $script:MonitorMetaLabel.Anchor = "Top,Right"
    $script:MonitorMetaLabel.Text = "Monitors loading"
    $script:MonitorMetaLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleRight
    $script:MonitorMetaLabel.ForeColor = $script:UiColors.TextMuted
    $script:MonitorMetaLabel.Font = New-UiFont -Size 9
    $script:MonitorMetaLabel.BackColor = [System.Drawing.Color]::Transparent

    $headerPanel.Controls.Add($logoMark)
    $headerPanel.Controls.Add($titleShadowLabel)
    $headerPanel.Controls.Add($titleLabel)
    $headerPanel.Controls.Add($subTitleLabel)
    $headerPanel.Controls.Add($script:StatusChipLabel)
    $headerPanel.Controls.Add($script:MonitorMetaLabel)

    $profileCard = New-CardPanel -X 18 -Y 108 -Width 398 -Height 166
    $arrangementCard = New-CardPanel -X 430 -Y 108 -Width 294 -Height 166
    $timingCard = New-CardPanel -X 738 -Y 108 -Width 428 -Height 166

    $profileCard.Controls.Add((New-SectionIcon -Kind "Profile" -X 18 -Y 17))
    $profileCard.Controls.Add((New-Label -Text "Profile Detection" -X 42 -Y 16 -Width 220 -Height 22 -ForeColor $script:UiColors.GoldHighlight -Size 10 -Bold $true))
    $profileCard.Controls.Add((New-Label -Text "Profile keyword" -X 18 -Y 50 -Width 140 -Height 20 -ForeColor $muted -Size 8.5 -Bold $true))
    $script:KeywordTextBox = New-TextInput -X 18 -Y 76 -Width 362 -Text "profile"
    $profileCard.Controls.Add($script:KeywordTextBox.HostPanel)

    $script:SortCheckBox = New-Object System.Windows.Forms.CheckBox
    $script:SortCheckBox.Text = "Natural sort"
    $script:SortCheckBox.Location = New-Object System.Drawing.Point(18, 120)
    $script:SortCheckBox.Size = New-Object System.Drawing.Size(94, 24)
    $script:SortCheckBox.Checked = $true
    Set-ModernCheckBoxStyle -CheckBox $script:SortCheckBox

    $script:RestoreCheckBox = New-Object System.Windows.Forms.CheckBox
    $script:RestoreCheckBox.Text = "Restore windows"
    $script:RestoreCheckBox.Location = New-Object System.Drawing.Point(124, 120)
    $script:RestoreCheckBox.Size = New-Object System.Drawing.Size(126, 24)
    $script:RestoreCheckBox.Checked = $true
    Set-ModernCheckBoxStyle -CheckBox $script:RestoreCheckBox

    $script:VerifyForegroundCheckBox = New-Object System.Windows.Forms.CheckBox
    $script:VerifyForegroundCheckBox.Text = "Verify focus"
    $script:VerifyForegroundCheckBox.Location = New-Object System.Drawing.Point(258, 120)
    $script:VerifyForegroundCheckBox.Size = New-Object System.Drawing.Size(112, 24)
    $script:VerifyForegroundCheckBox.Checked = $true
    Set-ModernCheckBoxStyle -CheckBox $script:VerifyForegroundCheckBox

    $profileCard.Controls.Add($script:SortCheckBox)
    $profileCard.Controls.Add($script:RestoreCheckBox)
    $profileCard.Controls.Add($script:VerifyForegroundCheckBox)

    $arrangementCard.Controls.Add((New-SectionIcon -Kind "Arrangement" -X 18 -Y 17))
    $arrangementCard.Controls.Add((New-Label -Text "Arrangement" -X 42 -Y 16 -Width 180 -Height 22 -ForeColor $script:UiColors.GoldHighlight -Size 10 -Bold $true))
    $arrangementCard.Controls.Add((New-Label -Text "Columns" -X 18 -Y 52 -Width 92 -Height 20 -ForeColor $muted -Size 8.5 -Bold $true))
    $script:ColumnsNumber = New-NumericInput -X 18 -Y 76 -Value 3 -Min 1 -Max 10 -Width 96
    $arrangementCard.Controls.Add($script:ColumnsNumber.HostPanel)
    $arrangementCard.Controls.Add((New-Label -Text "Max primary" -X 154 -Y 52 -Width 102 -Height 20 -ForeColor $muted -Size 8.5 -Bold $true))
    $script:MaxPrimaryNumber = New-NumericInput -X 154 -Y 76 -Value 6 -Min 1 -Max 100 -Width 104
    $arrangementCard.Controls.Add($script:MaxPrimaryNumber.HostPanel)

    $script:GapNumber = New-NumericInput -X 0 -Y 0 -Value 0 -Min 0 -Max 200 -Width 60
    $script:MarginLeftNumber = New-NumericInput -X 0 -Y 0 -Value 0 -Min 0 -Max 500 -Width 60
    $script:MarginTopNumber = New-NumericInput -X 0 -Y 0 -Value 0 -Min 0 -Max 500 -Width 60
    $script:MarginRightNumber = New-NumericInput -X 0 -Y 0 -Value 0 -Min 0 -Max 500 -Width 60
    $script:MarginBottomNumber = New-NumericInput -X 0 -Y 0 -Value 0 -Min 0 -Max 500 -Width 60

    $timingCard.Controls.Add((New-SectionIcon -Kind "Timing" -X 18 -Y 17))
    $timingCard.Controls.Add((New-Label -Text "Timing" -X 42 -Y 16 -Width 180 -Height 22 -ForeColor $script:UiColors.GoldHighlight -Size 10 -Bold $true))
    $timingCard.Controls.Add((New-Label -Text "Focus delay" -X 18 -Y 52 -Width 110 -Height 20 -ForeColor $muted -Size 8.5 -Bold $true))
    $script:FocusDelayNumber = New-NumericInput -X 18 -Y 76 -Value 500 -Min 0 -Max 10000 -Width 88
    $timingCard.Controls.Add($script:FocusDelayNumber.HostPanel)
    $timingCard.Controls.Add((New-Label -Text "ms" -X 112 -Y 82 -Width 28 -Height 20 -ForeColor $script:UiColors.TextMuted -Size 8.5))

    $timingCard.Controls.Add((New-Label -Text "Hotkey delay" -X 151 -Y 52 -Width 110 -Height 20 -ForeColor $muted -Size 8.5 -Bold $true))
    $script:HotkeyDelayNumber = New-NumericInput -X 151 -Y 76 -Value 1500 -Min 0 -Max 10000 -Width 94
    $timingCard.Controls.Add($script:HotkeyDelayNumber.HostPanel)
    $timingCard.Controls.Add((New-Label -Text "ms" -X 251 -Y 82 -Width 28 -Height 20 -ForeColor $script:UiColors.TextMuted -Size 8.5))

    $timingCard.Controls.Add((New-Label -Text "Import wait" -X 290 -Y 52 -Width 110 -Height 20 -ForeColor $muted -Size 8.5 -Bold $true))
    $script:ImportWaitNumber = New-NumericInput -X 290 -Y 76 -Value 8000 -Min 1000 -Max 30000 -Width 96
    $timingCard.Controls.Add($script:ImportWaitNumber.HostPanel)
    $timingCard.Controls.Add((New-Label -Text "ms" -X 392 -Y 82 -Width 28 -Height 20 -ForeColor $script:UiColors.TextMuted -Size 8.5))

    $actionsPanel = New-Object System.Windows.Forms.Panel
    $actionsPanel.Location = New-Object System.Drawing.Point(18, 288)
    $actionsPanel.Size = New-Object System.Drawing.Size(1148, 66)
    $actionsPanel.Anchor = "Top,Left,Right"
    Set-RoundedPanelStyle -Panel $actionsPanel -BackColor $script:UiColors.SurfaceStrip -BackColor2 $script:UiColors.SurfaceCard -BorderColor $border -HoverBorderColor $script:UiColors.BorderGoldSubtle -Radius $script:UiRadius.Card -InsetHighlight $true

    $btnScan = New-Object System.Windows.Forms.Button
    $btnScan.Text = "Scan Profiles"
    $btnScan.Location = New-Object System.Drawing.Point(16, 15)
    $btnScan.Size = New-Object System.Drawing.Size(132, 36)
    Set-ModernButtonStyle -Button $btnScan -Variant "Secondary"

    $btnArrange = New-Object System.Windows.Forms.Button
    $btnArrange.Text = "Arrange Windows"
    $btnArrange.Location = New-Object System.Drawing.Point(158, 15)
    $btnArrange.Size = New-Object System.Drawing.Size(152, 36)
    Set-ModernButtonStyle -Button $btnArrange -Variant "Secondary"

    $btnImportProfiles = New-Object System.Windows.Forms.Button
    $btnImportProfiles.Text = "Import Data"
    $btnImportProfiles.Location = New-Object System.Drawing.Point(320, 15)
    $btnImportProfiles.Size = New-Object System.Drawing.Size(132, 36)
    Set-ModernButtonStyle -Button $btnImportProfiles -Variant "Secondary"

    $btnStartProfiles = New-Object System.Windows.Forms.Button
    $btnStartProfiles.Text = "Start Stripe Hotkeys"
    $btnStartProfiles.Location = New-Object System.Drawing.Point(930, 15)
    $btnStartProfiles.Size = New-Object System.Drawing.Size(202, 36)
    $btnStartProfiles.Anchor = "Top,Right"
    Set-ModernButtonStyle -Button $btnStartProfiles -Variant "Primary"

    $hintLabel = New-Object System.Windows.Forms.Label
    $hintLabel.Text = "Import on any http/https page. Start sends Ctrl+Shift+8 to every arranged window."
    $hintLabel.Location = New-Object System.Drawing.Point(472, 22)
    $hintLabel.Size = New-Object System.Drawing.Size(434, 22)
    $hintLabel.Anchor = "Top,Left,Right"
    $hintLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleRight
    $hintLabel.ForeColor = $script:UiColors.TextMuted
    $hintLabel.Font = New-UiFont -Size 8.75
    $hintLabel.BackColor = [System.Drawing.Color]::Transparent

    $tablePanel = New-CardPanel -X 18 -Y 370 -Width 1148 -Height 230 -Anchor "Top,Left,Right"
    $tablePanel.Controls.Add((New-SectionIcon -Kind "WindowList" -X 16 -Y 15))
    $tablePanel.Controls.Add((New-Label -Text "Window List" -X 40 -Y 14 -Width 220 -Height 22 -ForeColor $script:UiColors.GoldHighlight -Size 10 -Bold $true))
    $tablePanel.Controls.Add((New-Label -Text "Detected GoLogin / Orbita windows ready for arrangement" -X 16 -Y 34 -Width 420 -Height 18 -ForeColor $script:UiColors.TextMuted -Size 8.5))

    $script:WindowCountLabel = New-Object System.Windows.Forms.Label
    $script:WindowCountLabel.Text = "0 profiles"
    $script:WindowCountLabel.Location = New-Object System.Drawing.Point(988, 16)
    $script:WindowCountLabel.Size = New-Object System.Drawing.Size(138, 26)
    $script:WindowCountLabel.Anchor = "Top,Right"
    $script:WindowCountLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $script:WindowCountLabel.ForeColor = $script:UiColors.GoldHighlight
    $script:WindowCountLabel.Font = New-UiFont -Size 8.75 -Style ([System.Drawing.FontStyle]::Bold)
    $script:WindowCountLabel.BackColor = $script:UiColors.Field
    $script:WindowCountLabel.Add_SizeChanged({
        param($sender, $eventArgs)
        Set-RoundedControlRegion -Control $sender -Radius 13
    })
    $script:WindowCountLabel.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $bounds = New-Object System.Drawing.Rectangle(0, 0, ([Math]::Max(1, $sender.Width - 1)), ([Math]::Max(1, $sender.Height - 1)))
        $path = New-RoundedRectPath -Bounds $bounds -Radius 13
        $brush = New-Object System.Drawing.SolidBrush($script:UiColors.Field)
        $pen = New-Object System.Drawing.Pen($script:UiColors.Border, 1)
        $eventArgs.Graphics.FillPath($brush, $path)
        $eventArgs.Graphics.DrawPath($pen, $path)
        $flags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, $sender.Text, $sender.Font, $bounds, $script:UiColors.GoldHighlight, $flags)
        $pen.Dispose()
        $brush.Dispose()
        $path.Dispose()
    })
    Set-RoundedControlRegion -Control $script:WindowCountLabel -Radius 13
    $tablePanel.Controls.Add($script:WindowCountLabel)

    $listHostPanel = New-Object System.Windows.Forms.Panel
    $listHostPanel.Location = New-Object System.Drawing.Point(16, 62)
    $listHostPanel.Size = New-Object System.Drawing.Size(1116, 150)
    $listHostPanel.Anchor = "Top,Left,Right,Bottom"
    Set-RoundedPanelStyle -Panel $listHostPanel -BackColor $script:UiColors.TableBackground -BorderColor $script:UiColors.Border -Radius 10 -InsetHighlight $false -Shadow $false

    $script:WindowListView = New-Object System.Windows.Forms.ListView
    $script:WindowListView.Location = New-Object System.Drawing.Point(1, 1)
    $script:WindowListView.Size = New-Object System.Drawing.Size(1114, 148)
    $script:WindowListView.Anchor = "Top,Left,Right,Bottom"
    $script:WindowListView.View = [System.Windows.Forms.View]::Details
    $script:WindowListView.FullRowSelect = $true
    $script:WindowListView.MultiSelect = $false
    $script:WindowListView.BackColor = $script:UiColors.TableBackground
    $script:WindowListView.ForeColor = $script:UiColors.TextBody
    $script:WindowListView.BorderStyle = [System.Windows.Forms.BorderStyle]::None
    $script:WindowListView.Font = New-UiFont -Size 8.75
    $script:WindowListView.HideSelection = $false
    $script:WindowListView.Scrollable = $false
    $script:WindowListView.Add_HandleCreated({
        param($sender, $eventArgs)
        Enable-DarkControlTheme -Control $sender
    })
    [void]$script:WindowListView.Columns.Add("Index", 55)
    [void]$script:WindowListView.Columns.Add("Target monitor", 130)
    [void]$script:WindowListView.Columns.Add("Window title", 590)
    [void]$script:WindowListView.Columns.Add("Process name", 120)
    [void]$script:WindowListView.Columns.Add("PID", 70)
    [void]$script:WindowListView.Columns.Add("HWND", 140)
    Enable-ModernListViewTheme -ListView $script:WindowListView
    $listHostPanel.Controls.Add($script:WindowListView)

    $script:EmptyStateLabel = New-Object System.Windows.Forms.Panel
    $script:EmptyStateLabel.Location = New-Object System.Drawing.Point(1, 28)
    $script:EmptyStateLabel.Size = New-Object System.Drawing.Size(1114, 120)
    $script:EmptyStateLabel.Anchor = "Top,Left,Right,Bottom"
    $script:EmptyStateLabel.BackColor = $script:UiColors.TableBackground
    $script:EmptyStateLabel.Visible = $true
    $script:EmptyStateLabel.Add_Paint({
        param($sender, $eventArgs)

        $eventArgs.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $centerX = [int]($sender.Width / 2)
        $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
        $glowPath.AddEllipse(($centerX - 66), 6, 132, 78)
        $glowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush -ArgumentList $glowPath
        $glowBrush.CenterColor = $script:UiColors.BackgroundGlow
        $glowBrush.SurroundColors = [System.Drawing.Color[]]@([System.Drawing.Color]::Transparent)
        $eventArgs.Graphics.FillPath($glowBrush, $glowPath)
        $iconRect = New-Object System.Drawing.Rectangle(($centerX - 24), 12, 48, 48)
        $orbitRect = New-Object System.Drawing.Rectangle(($centerX - 37), 27, 74, 23)
        $orbitPen = New-Object System.Drawing.Pen($script:UiColors.BorderGoldSubtle, 1)
        $ringPen = New-Object System.Drawing.Pen($script:UiColors.Gold, 2)
        $eventArgs.Graphics.DrawEllipse($orbitPen, $orbitRect)
        $eventArgs.Graphics.DrawArc($ringPen, $iconRect, 205, 235)
        $titleFont = New-UiFont -Size 11 -Style ([System.Drawing.FontStyle]::Bold)
        $helperFont = New-UiFont -Size 8.75
        $titleBounds = New-Object System.Drawing.Rectangle(24, 66, ([Math]::Max(1, $sender.Width - 48)), 24)
        $helperBounds = New-Object System.Drawing.Rectangle(24, 92, ([Math]::Max(1, $sender.Width - 48)), 22)
        $flags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, "No profiles scanned yet", $titleFont, $titleBounds, $script:UiColors.TextBody, $flags)
        [System.Windows.Forms.TextRenderer]::DrawText($eventArgs.Graphics, "Open GoLogin / Orbita profiles, then click Scan Profiles.", $helperFont, $helperBounds, [System.Drawing.ColorTranslator]::FromHtml("#8C95A3"), $flags)
        $glowBrush.Dispose()
        $glowPath.Dispose()
        $helperFont.Dispose()
        $titleFont.Dispose()
        $ringPen.Dispose()
        $orbitPen.Dispose()
    })
    $listHostPanel.Controls.Add($script:EmptyStateLabel)
    $script:EmptyStateLabel.BringToFront()
    $script:EmptyScrollCover = New-Object System.Windows.Forms.Panel
    $script:EmptyScrollCover.Location = New-Object System.Drawing.Point(1105, 1)
    $script:EmptyScrollCover.Size = New-Object System.Drawing.Size(10, 148)
    $script:EmptyScrollCover.Anchor = "Top,Right,Bottom"
    $script:EmptyScrollCover.BackColor = $script:UiColors.TableBackground
    $script:EmptyScrollCover.Visible = $true
    $listHostPanel.Controls.Add($script:EmptyScrollCover)
    $script:EmptyScrollCover.BringToFront()
    $tablePanel.Controls.Add($listHostPanel)

    $logPanel = New-CardPanel -X 18 -Y 616 -Width 1148 -Height 187 -Anchor "Top,Left,Right,Bottom"
    $logPanel.Controls.Add((New-SectionIcon -Kind "Log" -X 16 -Y 16))
    $logPanel.Controls.Add((New-Label -Text "Activity Log" -X 40 -Y 14 -Width 220 -Height 24 -ForeColor $script:UiColors.GoldHighlight -Size 10 -Bold $true))

    $btnCopyLog = New-Object System.Windows.Forms.Button
    $btnCopyLog.Text = "Copy Log"
    $btnCopyLog.Location = New-Object System.Drawing.Point(896, 12)
    $btnCopyLog.Size = New-Object System.Drawing.Size(108, 31)
    $btnCopyLog.Anchor = "Top,Right"
    Set-ModernButtonStyle -Button $btnCopyLog -Variant "Tertiary"

    $btnClearLog = New-Object System.Windows.Forms.Button
    $btnClearLog.Text = "Clear Log"
    $btnClearLog.Location = New-Object System.Drawing.Point(1014, 12)
    $btnClearLog.Size = New-Object System.Drawing.Size(118, 31)
    $btnClearLog.Anchor = "Top,Right"
    Set-ModernButtonStyle -Button $btnClearLog -Variant "Danger"
    $logPanel.Controls.Add($btnCopyLog)
    $logPanel.Controls.Add($btnClearLog)

    $logHostPanel = New-Object System.Windows.Forms.Panel
    $logHostPanel.Location = New-Object System.Drawing.Point(16, 54)
    $logHostPanel.Size = New-Object System.Drawing.Size(1116, 115)
    $logHostPanel.Anchor = "Top,Left,Right,Bottom"
    Set-RoundedPanelStyle -Panel $logHostPanel -BackColor $script:UiColors.LogBackground -BorderColor $script:UiColors.BorderSoft -Radius 10 -InsetHighlight $false -Shadow $false

    $script:LogTextBox = New-Object System.Windows.Forms.RichTextBox
    $script:LogTextBox.Location = New-Object System.Drawing.Point(14, 12)
    $script:LogTextBox.Size = New-Object System.Drawing.Size(1088, 91)
    $script:LogTextBox.Anchor = "Top,Left,Right,Bottom"
    $script:LogTextBox.ScrollBars = [System.Windows.Forms.RichTextBoxScrollBars]::None
    $script:LogTextBox.ReadOnly = $true
    $script:LogTextBox.Font = New-UiFont -Size 8.75 -Role "Mono"
    $script:LogTextBox.BackColor = $script:UiColors.LogBackground
    $script:LogTextBox.ForeColor = $script:UiColors.TextBody
    $script:LogTextBox.BorderStyle = [System.Windows.Forms.BorderStyle]::None
    $script:LogTextBox.DetectUrls = $false
    $script:LogTextBox.Add_HandleCreated({
        param($sender, $eventArgs)
        Enable-DarkControlTheme -Control $sender
    })
    $logHostPanel.Controls.Add($script:LogTextBox)
    $logPanel.Controls.Add($logHostPanel)

    $actionsPanel.Controls.Add($btnScan)
    $actionsPanel.Controls.Add($btnArrange)
    $actionsPanel.Controls.Add($btnImportProfiles)
    $actionsPanel.Controls.Add($btnStartProfiles)
    $actionsPanel.Controls.Add($hintLabel)

    $form.Controls.Add($headerPanel)
    $form.Controls.Add($profileCard)
    $form.Controls.Add($arrangementCard)
    $form.Controls.Add($timingCard)
    $form.Controls.Add($actionsPanel)
    $form.Controls.Add($tablePanel)
    $form.Controls.Add($logPanel)

    $btnScan.Add_Click({ [void](Refresh-WindowList) })
    $btnArrange.Add_Click({ Invoke-Arrange })
    $btnImportProfiles.Add_Click({ Invoke-ArrangeAndSendHotkey -Number 7 })
    $btnStartProfiles.Add_Click({ Invoke-ArrangeAndSendHotkey -Number 8 })
    $btnCopyLog.Add_Click({
        $logText = ""
        if ($script:LogTextBox -and -not $script:LogTextBox.IsDisposed -and -not [string]::IsNullOrWhiteSpace($script:LogTextBox.Text)) {
            $logText = $script:LogTextBox.Text
        }
        elseif (Test-Path -LiteralPath $script:DebugLogPath) {
            $logText = Get-Content -LiteralPath $script:DebugLogPath -Raw
        }

        if ([string]::IsNullOrWhiteSpace($logText)) {
            Write-Status "WARN: No log content available to copy."
            return
        }

        [System.Windows.Forms.Clipboard]::SetText($logText)
        Write-Status ("Copied log to clipboard. Characters={0}" -f $logText.Length)
    })
    $btnClearLog.Add_Click({
        if ($script:LogTextBox -and -not $script:LogTextBox.IsDisposed) {
            $script:LogTextBox.Clear()
        }
        Write-Status ("Log view cleared. File log remains at {0}" -f $script:DebugLogPath)
    })

    $form.Add_Shown({
        Enable-DarkWindowChrome -Form $form
        Enable-DarkControlTheme -Control $script:WindowListView
        Enable-DarkControlTheme -Control $script:LogTextBox
        Refresh-ScreenList
        Write-Status ("Debug log file: {0}" -f $script:DebugLogPath)
        Write-Status "Ready. Open GoLogin/Orbita profiles, then click Scan Profiles."
    })

    [void][System.Windows.Forms.Application]::Run($form)
}

if ($Mode -eq "Gui") {
    Initialize-Gui
}
else {
    Invoke-HeadlessMode
    exit $script:HeadlessModeExitCode
}
