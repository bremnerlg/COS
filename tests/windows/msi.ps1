<#
.SYNOPSIS
    The MSI installs for the current user without administrator rights, puts the release tree and the Start-menu
    shortcuts in place, its install.ps1 runs (a dry run), and uninstalling removes them. Run by the msi job of
    .github/workflows/ci.yml (through tests/ci_report.py, which reports a failure).
#>
param([Parameter(Mandatory = $true)][string]$Msi)
$ErrorActionPreference = "Stop"
$Msi = (Resolve-Path $Msi).Path
$dir = Join-Path $env:LOCALAPPDATA "Programs\COS"
$menu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\COS"

function Invoke-Msiexec([string]$Action, [string]$Log) {
    <# msiexec ACTION on the package, silently, with a verbose log; the log's end is shown when it fails. #>
    $p = Start-Process msiexec.exe -ArgumentList "$Action `"$Msi`" /qn /l*v `"$Log`"" -Wait -PassThru
    if ($p.ExitCode -ne 0) {
        Get-Content $Log -Tail 60 | Write-Output
        throw "msiexec $Action failed (exit $($p.ExitCode))"
    }
}

Invoke-Msiexec "/i" "msi-install.log"
# where Windows Installer put the tree, and how many files the package holds (both from its log)
Select-String -Path "msi-install.log" -Pattern "Property\(S\): INSTALLFOLDER = |Product: COS" | Select-Object -First 3 |
    ForEach-Object { Write-Output $_.Line }
foreach ($f in @("$dir\install.ps1", "$dir\lib\cos_setup\windows.py", "$dir\bin\cos", "$menu\COS.lnk", "$menu\COS Setup.lnk")) {
    if (-not (Test-Path $f)) { throw "not installed: $f" }
}
Write-Output "installed in $dir, shortcuts in $menu"
& powershell -NoProfile -ExecutionPolicy Bypass -File "$dir\install.ps1" -Yes -DryRun
if ($LASTEXITCODE -ne 0) { throw "the installed install.ps1 -DryRun failed (exit $LASTEXITCODE)" }
Invoke-Msiexec "/x" "msi-uninstall.log"
foreach ($f in @("$dir\install.ps1", "$menu\COS.lnk")) {
    if (Test-Path $f) { throw "left behind after uninstalling: $f" }
}
Write-Output "uninstalled"
