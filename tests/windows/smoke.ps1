<#
.SYNOPSIS
    After install.ps1: the installed commands run, qwen-server starts the model, and cos gets an answer from it.
    Run by the windows job of .github/workflows/ci.yml (through tests/ci_report.py, which reports a failure).
#>
$ErrorActionPreference = "Stop"
$bin = Join-Path $HOME ".local\bin"

function Invoke-Checked([string]$Name, [string[]]$Arguments) {
    <# Run one installed command's .cmd launcher; stop the test when it fails. Returns its output. #>
    $out = & (Join-Path $bin "$Name.cmd") @Arguments 2>&1 | Out-String
    Write-Output "> $Name $($Arguments -join ' ')`n$out"
    if ($LASTEXITCODE -ne 0) { throw "$Name $($Arguments -join ' ') failed (exit $LASTEXITCODE)" }
    return $out
}

Invoke-Checked "cos" @("--version") | Out-Null
Invoke-Checked "qwen-server" @("start") | Out-Null
try {
    Invoke-Checked "qwen-server" @("status") | Out-Null
    $reply = Invoke-Checked "cos" @("--thinking", "off", "--no-tools", "-p", "Reply with the single word OK and nothing else.")
    if ($reply -notmatch "OK") { throw "cos did not answer OK: $reply" }
    Write-Output "cos answered: $($reply.Trim())"
} finally {
    & (Join-Path $bin "qwen-server.cmd") stop
}
