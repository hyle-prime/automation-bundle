function Get-BundleLayout {
    param([Parameter(Mandatory = $true)][string]$ScriptsDirectory)

    $scripts = [IO.Path]::GetFullPath($ScriptsDirectory).TrimEnd('\')
    $root = [IO.Path]::GetFullPath((Join-Path $scripts '..')).TrimEnd('\')
    [pscustomobject]@{
        Root = $root
        Scripts = $scripts
        Uzbekistan = Join-Path $root 'Uzebekistan'
        Chkrr = Join-Path $root 'chkrr\chrome-extension-project'
        GoLogin = Join-Path $root 'gologin-ui-automation'
    }
}

function Get-ExpectedExtensionIds {
    [pscustomobject]@{
        Uzbekistan = 'oeiofggfobphplhofdknonobekddbpgm'
        ChatGptHelper = 'mkgohmbhiedjbkcaakpmfkpoffonapeb'
    }
}

function Get-NativeMessagingRegistryRoots {
    @(
        'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
        'HKCU:\Software\Chromium\NativeMessagingHosts',
        'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
        'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
        'HKCU:\Software\Orbita-Browser\NativeMessagingHosts',
        'HKCU:\Software\Orbita\NativeMessagingHosts',
        'HKCU:\Software\GoLogin\Orbita-Browser\NativeMessagingHosts'
    )
}

function Get-NativeHostDefinitions {
    param([Parameter(Mandatory = $true)]$Layout)

    $ids = Get-ExpectedExtensionIds
    @(
        [pscustomobject]@{
            Name = 'com.stripe_autofill_new_site.data_import'
            Description = 'Stripe Auto-Fill data importer'
            Source = Join-Path $Layout.Uzbekistan 'stripe_autofill_native_host.cs'
            Executable = Join-Path $Layout.Uzbekistan 'stripe_autofill_native_host.exe'
            Manifest = Join-Path $Layout.Uzbekistan 'stripe_autofill_native_host.json'
            ExtensionId = $ids.Uzbekistan
            Platform = 'anycpu'
            References = @('System.Net.Http.dll', 'System.Web.Extensions.dll')
        },
        [pscustomobject]@{
            Name = 'com.gla_chatgpt_login_bridge'
            Description = 'Local ChatGPT Login Helper bridge relay'
            Source = Join-Path $Layout.GoLogin 'extensions\chatgpt-login-helper\native-host\GlaChatGptNativeRelay.cs'
            Executable = Join-Path $Layout.GoLogin 'extensions\chatgpt-login-helper\native-host\gla_chatgpt_native_relay.exe'
            Manifest = Join-Path $Layout.GoLogin 'extensions\chatgpt-login-helper\native-host\gla_chatgpt_native_relay.json'
            ExtensionId = $ids.ChatGptHelper
            Platform = 'x64'
            References = @('System.Web.Extensions.dll')
        }
    )
}

function Get-CSharpCompiler {
    $windowsRoot = if ($env:WINDIR) { $env:WINDIR } else { 'C:\Windows' }
    $candidates = @(
        (Join-Path $windowsRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
        (Join-Path $windowsRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    )
    $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

function Resolve-CommandPath {
    param([Parameter(Mandatory = $true)][string]$Name)

    $command = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$command) { return $null }
    if ($command.Path) { return $command.Path }
    if ($command.Source) { return $command.Source }
    return $command.Name
}

function Get-FileSha256Hex {
    param([Parameter(Mandatory = $true)][string]$Path)

    $resolved = [IO.Path]::GetFullPath($Path)
    if (!(Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "Cannot calculate SHA-256 because the file does not exist: $resolved"
    }

    $stream = [IO.File]::Open(
        $resolved,
        [IO.FileMode]::Open,
        [IO.FileAccess]::Read,
        [IO.FileShare]::Read
    )
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($stream)
        return ([BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
        $stream.Dispose()
    }
}

function Initialize-WindowsTrustVerifier {
    if ('AutomationBundle.WindowsTrustVerifier' -as [type]) { return }

    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace AutomationBundle
{
    public static class WindowsTrustVerifier
    {
        private static readonly Guid WinTrustActionGenericVerifyV2 =
            new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

        [StructLayout(LayoutKind.Sequential)]
        private struct WinTrustFileInfo
        {
            public UInt32 StructSize;
            public IntPtr FilePath;
            public IntPtr FileHandle;
            public IntPtr KnownSubject;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WinTrustData
        {
            public UInt32 StructSize;
            public IntPtr PolicyCallbackData;
            public IntPtr SipClientData;
            public UInt32 UiChoice;
            public UInt32 RevocationChecks;
            public UInt32 UnionChoice;
            public IntPtr FileInfo;
            public UInt32 StateAction;
            public IntPtr StateData;
            public IntPtr UrlReference;
            public UInt32 ProviderFlags;
            public UInt32 UiContext;
        }

        [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern Int32 WinVerifyTrust(
            IntPtr windowHandle,
            [MarshalAs(UnmanagedType.LPStruct)] Guid actionId,
            ref WinTrustData trustData);

        public static Int32 VerifyEmbeddedSignature(string filePath)
        {
            IntPtr pathPointer = IntPtr.Zero;
            IntPtr fileInfoPointer = IntPtr.Zero;
            try
            {
                pathPointer = Marshal.StringToCoTaskMemUni(filePath);
                var fileInfo = new WinTrustFileInfo
                {
                    StructSize = (UInt32)Marshal.SizeOf(typeof(WinTrustFileInfo)),
                    FilePath = pathPointer,
                    FileHandle = IntPtr.Zero,
                    KnownSubject = IntPtr.Zero
                };
                fileInfoPointer = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WinTrustFileInfo)));
                Marshal.StructureToPtr(fileInfo, fileInfoPointer, false);

                var trustData = new WinTrustData
                {
                    StructSize = (UInt32)Marshal.SizeOf(typeof(WinTrustData)),
                    PolicyCallbackData = IntPtr.Zero,
                    SipClientData = IntPtr.Zero,
                    UiChoice = 2,
                    RevocationChecks = 0,
                    UnionChoice = 1,
                    FileInfo = fileInfoPointer,
                    StateAction = 0,
                    StateData = IntPtr.Zero,
                    UrlReference = IntPtr.Zero,
                    ProviderFlags = 0,
                    UiContext = 0
                };

                return WinVerifyTrust(IntPtr.Zero, WinTrustActionGenericVerifyV2, ref trustData);
            }
            finally
            {
                if (fileInfoPointer != IntPtr.Zero) { Marshal.FreeCoTaskMem(fileInfoPointer); }
                if (pathPointer != IntPtr.Zero) { Marshal.FreeCoTaskMem(pathPointer); }
            }
        }
    }
}
'@
}

function Get-WindowsAuthenticodeInfo {
    param([Parameter(Mandatory = $true)][string]$Path)

    $resolved = [IO.Path]::GetFullPath($Path)
    if (!(Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "Cannot verify Authenticode because the file does not exist: $resolved"
    }

    Initialize-WindowsTrustVerifier
    $statusCode = [AutomationBundle.WindowsTrustVerifier]::VerifyEmbeddedSignature($resolved)
    $subject = ''
    if ($statusCode -eq 0) {
        $certificate = $null
        $certificate2 = $null
        try {
            $certificate = [Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile($resolved)
            $certificate2 = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList $certificate
            $subject = [string]$certificate2.Subject
        } catch {
            $statusCode = -1
        } finally {
            if ($certificate2) { $certificate2.Dispose() }
            if ($certificate) { $certificate.Dispose() }
        }
    }

    [pscustomobject]@{
        IsValid = $statusCode -eq 0
        StatusCode = $statusCode
        StatusHex = ('0x{0:X8}' -f ($statusCode -band 0xffffffffL))
        Subject = $subject
    }
}

function Select-NodeLtsWindowsX64Release {
    param([Parameter(Mandatory = $true)]$ReleaseIndex)

    $releases = @($ReleaseIndex)
    while ($releases.Count -eq 1 -and $releases[0] -is [Array]) {
        $releases = @($releases[0])
    }
    $candidates = @($releases | Where-Object {
        $version = [string]$_.version
        $version -match '^v(?<major>\d+)\.' -and
            [int]$Matches.major -ge 20 -and
            [bool]$_.lts -and
            @($_.files) -contains 'win-x64-msi'
    })
    if ($candidates.Count -eq 0) { return $null }
    $candidates |
        Sort-Object -Property @{ Expression = { [version](([string]$_.version).TrimStart('v')) }; Descending = $true } |
        Select-Object -First 1
}

function Get-PythonCommand {
    param([Parameter(Mandatory = $true)][string]$BundleRoot)

    $configured = [Environment]::GetEnvironmentVariable('SAF_PYTHON_EXE')
    if (![string]::IsNullOrWhiteSpace($configured)) {
        $value = $configured.Trim()
        $hasSeparator = $value.Contains('\') -or $value.Contains('/')
        if ($hasSeparator -and ![IO.Path]::IsPathRooted($value)) {
            $value = [IO.Path]::GetFullPath((Join-Path $BundleRoot $value))
        }
        if ([IO.Path]::IsPathRooted($value)) {
            if (!(Test-Path -LiteralPath $value -PathType Leaf)) {
                throw "SAF_PYTHON_EXE does not exist: $value"
            }
            $executable = $value
        } else {
            $executable = Resolve-CommandPath $value
            if (!$executable) { throw "SAF_PYTHON_EXE was not found on PATH: $value" }
        }
        $isLauncher = [IO.Path]::GetFileNameWithoutExtension($executable) -ieq 'py'
        return [pscustomobject]@{
            Executable = $executable
            Arguments = if ($isLauncher) { @('-3') } else { @() }
            Source = 'SAF_PYTHON_EXE'
        }
    }

    $py = Resolve-CommandPath 'py.exe'
    if ($py) {
        return [pscustomobject]@{ Executable = $py; Arguments = @('-3'); Source = 'py -3' }
    }
    $python = Resolve-CommandPath 'python.exe'
    if ($python) {
        return [pscustomobject]@{ Executable = $python; Arguments = @(); Source = 'python' }
    }
    $python3 = Resolve-CommandPath 'python3.exe'
    if ($python3) {
        return [pscustomobject]@{ Executable = $python3; Arguments = @(); Source = 'python3' }
    }
    throw 'Python was not found. Install Python 3.10+ or set SAF_PYTHON_EXE.'
}

function Get-GoLoginExecutable {
    $candidates = @(
        $env:GOLOGIN_APP_PATH,
        $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\GoLogin\GoLogin.exe' }),
        $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\GoLogin\Gologin.exe' }),
        $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'GoLogin\GoLogin.exe' }),
        $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'GoLogin\GoLogin.exe' })
    ) | Where-Object { ![string]::IsNullOrWhiteSpace($_) }
    $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

function Get-ChromiumExtensionId {
    param([Parameter(Mandatory = $true)][string]$ManifestPath)

    $manifest = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
    if ([string]::IsNullOrWhiteSpace([string]$manifest.key)) {
        throw "Extension manifest has no public key: $ManifestPath"
    }
    $keyBytes = [Convert]::FromBase64String([string]$manifest.key)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($keyBytes) } finally { $sha.Dispose() }
    $builder = New-Object Text.StringBuilder
    for ($index = 0; $index -lt 16; $index++) {
        $value = [int]$hash[$index]
        [void]$builder.Append([char]([int][char]'a' + (($value -shr 4) -band 15)))
        [void]$builder.Append([char]([int][char]'a' + ($value -band 15)))
    }
    $builder.ToString()
}

function Write-NativeHostManifest {
    param(
        [Parameter(Mandatory = $true)]$Definition
    )

    $manifest = [ordered]@{
        name = $Definition.Name
        description = $Definition.Description
        path = [IO.Path]::GetFullPath($Definition.Executable)
        type = 'stdio'
        allowed_origins = @("chrome-extension://$($Definition.ExtensionId)/")
    }
    $json = $manifest | ConvertTo-Json -Depth 4
    $encoding = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($Definition.Manifest, $json, $encoding)
}

function Test-LocalTcpPort {
    param([Parameter(Mandatory = $true)][int]$Port, [int]$TimeoutMs = 750)

    $client = New-Object Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (!$async.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}
