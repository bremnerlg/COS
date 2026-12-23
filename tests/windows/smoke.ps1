<#
.SYNOPSIS
    After install.ps1: the installed commands run as .exe programs, Node starts them by their extensionless paths the
    way COS's Pi extensions do, qwen-server starts the model, cos gets an answer from it, the voice (when installed)
    is understood, and Pi has a bash.
    Run by the windows job of .github/workflows/ci.yml (through tests/ci_report.py, which reports a failure).
#>
$ErrorActionPreference = "Stop"
$bin = Join-Path $HOME ".local\bin"

function Invoke-Checked([string]$Name, [string[]]$Arguments) {
    <# Run one installed command (NAME.exe); stop the test when it fails. Returns its output. Its input is empty and
       closed: cos -p reads piped input to its end, and would wait forever on this script's own when that stays open. #>
    $out = $null | & (Join-Path $bin "$Name.exe") @Arguments 2>&1 | Out-String
    Write-Host "> $Name $($Arguments -join ' ')`n$out"        # shown, not returned: the arguments are no answer
    if ($LASTEXITCODE -ne 0) { throw "$Name $($Arguments -join ' ') failed (exit $LASTEXITCODE)" }
    return $out
}

foreach ($name in @("cos", "qwen-server", "cos-job", "cos-train")) {
    if (-not (Test-Path (Join-Path $bin "$name.exe"))) { throw "not installed: $name.exe" }
}
Invoke-Checked "cos" @("--version") | Out-Null
Invoke-Checked "cos-train" @("status") | Out-Null

# the extensions run e.g. join(homedir(), ".local/bin/qwen-server"): Windows must find qwen-server.exe for it
$node = Get-ChildItem (Join-Path $HOME ".local\opt\node-v*\node.exe") | Select-Object -First 1
$spawn = "const r = require('child_process').spawnSync(require('path').join(require('os').homedir(), '.local/bin/qwen-server'), ['profiles'], {encoding: 'utf8'}); console.log(r.error ? String(r.error) : r.stdout); process.exit(r.status === 0 ? 0 : 1)"
& $node.FullName -e $spawn
if ($LASTEXITCODE -ne 0) { throw "Node could not start ~/.local/bin/qwen-server by its extensionless path" }

# Pi's bash tool: Git Bash where Pi looks for it, or shellPath in COS's Pi settings
$settings = Get-Content (Join-Path $HOME ".local\share\cos\agent\settings.json") -Raw | ConvertFrom-Json
$gitBash = Join-Path $env:ProgramFiles "Git\bin\bash.exe"
if (-not ((Test-Path $gitBash) -or ($settings.PSObject.Properties.Name -contains "shellPath"))) { throw "Pi has no bash" }

# speech made by espeak-ng is recognized by whisper.cpp, and every voice renders (no microphone or speakers needed)
if (Test-Path (Join-Path $bin "cos-voice.exe")) { Invoke-Checked "cos-voice" @("selftest") | Out-Null }

Invoke-Checked "qwen-server" @("start") | Out-Null
try {
    Invoke-Checked "qwen-server" @("status") | Out-Null
    $reply = Invoke-Checked "cos" @("--thinking", "off", "--no-tools", "-p", "Reply with the single word OK and nothing else.")
    if ($reply.Trim() -notmatch '^OK\W*$') { throw "cos did not answer OK: $reply" }
    Write-Output "cos answered: $($reply.Trim())"
} finally {
    & (Join-Path $bin "qwen-server.exe") stop
}
