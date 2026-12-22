<#
.SYNOPSIS
    COS's Pi extension tests (tests/*.test.ts) under the Node that install.ps1 installed, each file with node --test.
    Run by the windows job of .github/workflows/ci.yml (through tests/ci_report.py, which reports a failure).
#>
$ErrorActionPreference = "Stop"
$node = Get-ChildItem (Join-Path $HOME ".local\opt\node-v*\node.exe") -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw "no Node in $(Join-Path $HOME '.local\opt')" }
$env:Path = "$($node.DirectoryName);$env:Path"
Write-Output "node $(& $node.FullName --version)"
$failed = @()
foreach ($test in Get-ChildItem (Join-Path $PSScriptRoot "..\*.test.ts")) {
    $out = & $node.FullName --test $test.FullName 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) {
        $failed += $test.Name
        Write-Output "FAIL $($test.Name)"
        ($out -split "`n" | Where-Object { $_ -match '^\s*not ok|Error|expected|actual' } | Select-Object -First 40) -join "`n" | Write-Output
    } else {
        Write-Output "ok $($test.Name)"
    }
}
if ($failed) { throw "extension test files failed: $($failed -join ', ')" }
