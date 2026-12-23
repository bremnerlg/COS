<#
.SYNOPSIS
    Install or update COS on Windows 10 or 11 (x64 or ARM64), for the current user only.

.DESCRIPTION
    Finds a Python of the version manifests/versions.env names (PYTHON_MIN) or newer, offering to install one with
    winget when there is none, reads the machine's cores and memory, and hands over to lib/cos_setup/windows.py,
    which installs llama.cpp, Node and Pi, Git Bash for Pi's bash tool, the chosen models, the cartridges' Python
    environment, COS's commands in ~/.local/bin (added to the user's PATH), and the library: the search tools, the
    Kiwix archives and the indexes. At a terminal it asks for each choice not given as a parameter; run it again to
    update, or to change the choices, which are kept. Nothing needs administrator rights.

.PARAMETER Yes
    Ask nothing: install what is missing (Python, and Git for Windows for Pi's bash tool, with winget), and use the
    parameters, then the choices of the last run, then the defaults.

.PARAMETER Backend
    The llama.cpp build: auto (the default: CUDA on an NVIDIA GPU, else Vulkan, else the CPU), cpu, vulkan, cuda12
    or cuda13.

.PARAMETER Model
    SLOT=ID pairs, ID from manifests/models.tsv, or SLOT=skip; SLOT is core, fast, abl or uabl. The default is the
    core slot's 4B model alone.

.PARAMETER Data
    The folder for the archives, the indexes and COS's notebook. The default is cos-data in the home folder.

.PARAMETER Books
    The folder with your books. They are read where they are and never changed. "" means no books.

.PARAMETER Archives
    The Kiwix archives to download, as KEYs of manifests/kiwix.tsv (wpn is Wikipedia without pictures, so Stack
    Overflow). A download that was interrupted continues.

.PARAMETER Index
    Build the archives' search indexes when the downloads are done (hours for Wikipedia and Stack Overflow). -Index:$false
    leaves that to cos-index.

.PARAMETER Voice
    Dictation and spoken replies (whisper.cpp, espeak-ng and sox, all on the CPU). While COS is open it listens for the
    assistant's name; /voice wake turns that off. -Voice:$false removes voice again.

.PARAMETER LookupTools
    A folder with search tools built from cartridges/lookup/src, used in place of the published ones.

.PARAMETER Skip
    Steps to leave out: files, python, llama, node_pi, git_bash, models, search_tools, sandbox, voice, env, launchers,
    path, archives, index.

.PARAMETER DryRun
    Say what would be done and change nothing.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install.ps1 -Yes -Backend cpu -Model core=skip,uabl=qwen35-2b-heretic-uabl
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install.ps1 -Yes -Archives wpn,ee -Books D:\Books -Index
#>
[CmdletBinding()]
param(
    [switch]$Yes,
    [ValidateSet("auto", "cpu", "vulkan", "cuda12", "cuda13")][string]$Backend = "auto",
    [string[]]$Model = @(),
    [string]$Data,
    [AllowEmptyString()][string]$Books,
    [string[]]$Archives,
    [switch]$Index,
    [switch]$Voice,
    [string]$LookupTools,
    [string[]]$Skip = @(),
    [switch]$DryRun
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version 3.0

$Repo = $PSScriptRoot
$Setup = Join-Path $Repo "lib\cos_setup\windows.py"

# PYTHON_MIN from manifests/versions.env: the oldest Python the pinned packages have wheels for
$MinLine = Get-Content (Join-Path $Repo "manifests\versions.env") | Where-Object { $_ -match '^PYTHON_MIN=' }
$PythonMin = ($MinLine -replace '^PYTHON_MIN=', '').Trim()
$WingetPython = "Python.Python.$PythonMin"       # the Python winget installs when there is none new enough

function Test-Python([string[]]$Command) {
    <# True when COMMAND (a program and its first arguments, e.g. py -3) runs a Python of PYTHON_MIN or newer. #>
    $check = "import sys; sys.exit(sys.version_info[:2] < tuple(int(n) for n in sys.argv[1].split('.')))"
    $rest = @($Command | Select-Object -Skip 1)
    try {
        & $Command[0] @rest -c $check $PythonMin 2>$null | Out-Null
        return $LASTEXITCODE -eq 0
    } catch {
        return $false
    }
}

function Find-Python {
    <# The first Python that is new enough: PYTHON_MIN itself through the py launcher (the version the pinned packages
       are tested with), else python on PATH, else the py launcher's newest 3.x. The Microsoft Store's python.exe alias
       only opens the Store, and fails the check. $null when there is none. #>
    foreach ($candidate in @(@("py", "-$PythonMin"), @("python"), @("py", "-3"))) {
        if ((Get-Command $candidate[0] -ErrorAction SilentlyContinue) -and (Test-Python $candidate)) { return , $candidate }
    }
    return $null
}

function Update-SessionPath {
    <# This session's PATH re-read from the registry, so a program winget just installed is found. #>
    $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $user = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ";"
}

$python = Find-Python
if (-not $python) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        throw "COS needs Python $PythonMin or newer: install it from python.org (with the py launcher) and run this again"
    }
    if (-not $Yes) {
        $answer = Read-Host "COS needs Python $PythonMin or newer. Install $WingetPython with winget, for you only? [Y/n]"
        if ($answer -and $answer -notmatch '^[Yy]') { throw "Python $PythonMin or newer is needed" }
    }
    winget install --id $WingetPython --exact --scope user --silent --accept-package-agreements --accept-source-agreements
    Update-SessionPath
    $python = Find-Python
    if (-not $python) { throw "Python was installed, but no Python $PythonMin or newer runs: open a new terminal and run this again" }
}

# the machine, for the model profiles: physical cores (llama.cpp's threads on a CPU) and memory
$cores = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum
$ramMib = [int64]((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1MB)

$arguments = @("-X", "utf8", $Setup, "install", "--repo", $Repo, "--cores", $cores, "--ram-mib", $ramMib, "--backend", $Backend)
foreach ($m in $Model) { $arguments += @("--model", $m) }
foreach ($s in ($Skip -split ",")) { if ($s.Trim()) { $arguments += @("--skip", $s.Trim()) } }   # "files, voice" as typed
# --name=value: Windows PowerShell drops an argument that is an empty string of its own
if ($PSBoundParameters.ContainsKey("Data")) { $arguments += "--data=$Data" }
if ($PSBoundParameters.ContainsKey("Books")) { $arguments += "--books=$Books" }
if ($PSBoundParameters.ContainsKey("Archives")) { $arguments += "--archives=$($Archives -join ',')" }
if ($PSBoundParameters.ContainsKey("Index")) { $arguments += $(if ($Index) { "--index" } else { "--no-index" }) }
if ($PSBoundParameters.ContainsKey("Voice")) { $arguments += $(if ($Voice) { "--voice" } else { "--no-voice" }) }
if ($LookupTools) { $arguments += "--lookup-tools=$LookupTools" }
if ($DryRun) { $arguments += "--dry-run" }
if ($Yes) { $arguments += "--yes" }
$pythonRest = @($python | Select-Object -Skip 1)
& $python[0] @pythonRest @arguments
exit $LASTEXITCODE
