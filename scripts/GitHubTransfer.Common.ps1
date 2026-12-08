function Initialize-GitHubTransferState {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$BundleRoot)

    $root = [IO.Path]::GetFullPath($BundleRoot)
    $directory = Join-Path $root 'migration'
    $destination = Join-Path $directory 'private-state.saf'
    # Existing transfer packages retain their own state and password validation.
    if (Test-Path -LiteralPath $destination -PathType Leaf) { return $destination }
    if (Test-Path -LiteralPath $destination) { throw 'The transfer-state destination is not a file.' }
    $descriptorPath = Join-Path $root 'github-transfer-state.json'
    if (!(Test-Path -LiteralPath $descriptorPath -PathType Leaf)) {
        throw 'The GitHub transfer-state descriptor is missing. Download the complete repository or a transfer package.'
    }
    $descriptor = Get-Content -LiteralPath $descriptorPath -Raw | ConvertFrom-Json
    $url = [string]$descriptor.downloadUrl
    if ($descriptor.schemaVersion -ne 1 -or [string]$descriptor.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or
        $url -cnotmatch '^https://github\.com/hyle-prime/automation-bundle/releases/download/[A-Za-z0-9][A-Za-z0-9._-]*/private-state\.saf$') {
        throw 'The GitHub transfer-state descriptor is invalid or does not pin an approved release asset.'
    }
    if (!(Test-Path -LiteralPath $directory -PathType Container)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $temporary = Join-Path $directory ('.download-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Write-Host 'Downloading the encrypted transfer state from the pinned GitHub release...'
        $previousProgress = $ProgressPreference
        $previousProtocol = [Net.ServicePointManager]::SecurityProtocol
        try {
            $ProgressPreference = 'SilentlyContinue'
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -Uri $url -OutFile $temporary -UseBasicParsing -TimeoutSec 600 -ErrorAction Stop | Out-Null
        } finally {
            $ProgressPreference = $previousProgress
            [Net.ServicePointManager]::SecurityProtocol = $previousProtocol
        }
        $stream = [IO.File]::OpenRead($temporary)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actualHash = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '') }
        finally { $stream.Dispose(); $sha.Dispose() }
        if ($actualHash -ine [string]$descriptor.sha256) { throw 'Encrypted transfer-state checksum mismatch. The downloaded file was not installed.' }
        # File.Move fails if another process created the destination meanwhile.
        [IO.File]::Move($temporary, $destination)
        Write-Host 'Encrypted transfer state downloaded and verified. Enter the transfer password when prompted.'
        return $destination
    } finally {
        if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary -Force }
    }
}
