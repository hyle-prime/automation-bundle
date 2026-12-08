[CmdletBinding()]
param([switch]$Browser, [string]$PlaywrightModule, [string]$ChromiumPath)
$ErrorActionPreference = 'Stop'
$source = 'C:\New_folder\Code\python\Uzebekistan\Student_info.txt'
$before = if(Test-Path -LiteralPath $source){(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash}else{'MISSING'}
$failed = $false
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
  python -B -m unittest discover -s tests -p test_queue.py -v
  if($LASTEXITCODE -ne 0){$failed=$true}
  node --test tests/extension.test.mjs tests/pdf-pair.test.mjs
  if($LASTEXITCODE -ne 0){$failed=$true}
  if($Browser){
    if($PlaywrightModule){$env:PLAYWRIGHT_MODULE=$PlaywrightModule}
    if($ChromiumPath){$env:CHROMIUM_PATH=$ChromiumPath}
    node tests/browser.test.mjs
    if($LASTEXITCODE -ne 0){$failed=$true}
    node tests/browser-attachment.test.mjs
    if($LASTEXITCODE -ne 0){$failed=$true}
  }
} finally {
  Pop-Location
  $after = if(Test-Path -LiteralPath $source){(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash}else{'MISSING'}
  Write-Host "Source SHA256 before: $before"
  Write-Host "Source SHA256 after:  $after"
  if($before -ne $after){throw 'HASH CHANGED: file nguồn bị thay đổi trong khoảng kiểm thử.'}
}
if($failed){exit 1}
