$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "===============================================" -ForegroundColor Cyan
Write-Host "  Paseo Desktop Dev - Source Mode" -ForegroundColor Cyan
Write-Host "===============================================" -ForegroundColor Cyan
Write-Host "  Home   : $env:USERPROFILE\.paseo" -ForegroundColor Gray
Write-Host "  Daemon : 127.0.0.1:6767" -ForegroundColor Gray
Write-Host "  Metro  : http://localhost:8081" -ForegroundColor Gray
Write-Host "===============================================" -ForegroundColor Cyan
Write-Host ""

# Locate the repo root robustly. Priority:
#   1. $env:PASEO_ROOT if set and points at the repo (explicit override).
#   2. Walk up from this script until a dir has both a root package.json and
#      packages/server/package.json (the Paseo monorepo signature) — this works
#      for the copy shipped inside scripts/.
#   3. Fallback for an outer copy (e.g. D:\UGit\start-*.ps1): check the common
#      sibling layout  <outer>\Paseo\paseo  (PaseoRoot\Paseo\paseo).
# Avoids the old trap of resolving to the drive root and running npm there.
$PaseoRoot = $null
# 1) explicit override
if ($env:PASEO_ROOT -and (Test-Path (Join-Path $env:PASEO_ROOT "packages\server\package.json"))) {
    $PaseoRoot = $env:PASEO_ROOT
}
# 2) walk up (works for the copy shipped inside scripts/)
if (-not $PaseoRoot) {
    $cursor = (Split-Path -Parent $MyInvocation.MyCommand.Path)
    while ($cursor) {
        $hasRootPkg = Test-Path (Join-Path $cursor "package.json")
        $hasServerPkg = Test-Path (Join-Path $cursor "packages\server\package.json")
        if ($hasRootPkg -and $hasServerPkg) {
            $PaseoRoot = $cursor
            break
        }
        $parent = Split-Path -Parent $cursor
        # On Windows, Split-Path -Parent of a drive root (D:\) returns '' rather
        # than itself, so guard against empty to avoid walking past the root.
        if (-not $parent) { break }
        $cursor = $parent
    }
}
# 3) outer-copy sibling layout: <outer>\Paseo\paseo
if (-not $PaseoRoot) {
    $candidate = Join-Path $PSScriptRoot "Paseo\paseo"
    if (Test-Path (Join-Path $candidate "packages\server\package.json")) {
        $PaseoRoot = $candidate
    }
}
if (-not $PaseoRoot) {
    Write-Host ""
    Write-Host "Could not locate the Paseo repo root." -ForegroundColor Red
    Write-Host "This copy is run outside the repo and no sibling Paseo\paseo exists here." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "Run the copy that ships inside the repo instead:" -ForegroundColor Yellow
    Write-Host "    powershell -NoProfile -ExecutionPolicy Bypass -File <Paseo repo root>\scripts\start-paseo-dev.bat" -ForegroundColor Cyan
    Write-Host "or set the PASEO_ROOT environment variable to the repo root and re-run this script." -ForegroundColor Yellow
    exit 1
}
$SupervisorEntry = Join-Path $PaseoRoot "packages\server\dist\scripts\supervisor-entrypoint.js"

function Get-CommandLine([int]$ProcessId) {
    try {
        return (Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop).CommandLine
    } catch {
        return $null
    }
}

function Test-PaseoRepoProcess([int]$ProcessId) {
    $commandLine = Get-CommandLine $ProcessId
    if (-not $commandLine) {
        return $false
    }
    return $commandLine.IndexOf($PaseoRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Stop-PaseoRepoDevProcesses {
    $targets = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and
        $_.CommandLine.IndexOf($PaseoRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and (
            $_.CommandLine.IndexOf("supervisor-entrypoint.js", [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $_.CommandLine.IndexOf("\packages\desktop", [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $_.CommandLine.IndexOf("expo start", [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $_.Name -eq "electron.exe"
        )
    }
    foreach ($target in $targets) {
        Write-Host "Stopping stale Paseo process $($target.ProcessId) ($($target.Name))..." -ForegroundColor Yellow
        Stop-Process -Id $target.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

function Get-NewestSourceWriteTime([string]$Root) {
    $newest = $null
    Get-ChildItem -Path $Root -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch '\.(?:test|spec)\.(?:[cm]?[jt]sx?)$' } |
        ForEach-Object {
            if (-not $newest -or $_.LastWriteTime -gt $newest) {
                $newest = $_.LastWriteTime
            }
        }
    return $newest
}

function Test-ServerDistStale {
    $serverRoot = Join-Path $PaseoRoot "packages\server"
    $stamps = @(
        (Join-Path $serverRoot "dist\scripts\supervisor-entrypoint.js"),
        (Join-Path $serverRoot "dist\server\server\exports.js")
    )
    foreach ($stamp in $stamps) {
        if (-not (Test-Path $stamp)) {
            return "missing $stamp"
        }
    }

    $oldestStamp = $stamps |
        ForEach-Object { Get-Item $_ } |
        Sort-Object LastWriteTime |
        Select-Object -First 1

    $sourceRoots = @(
        (Join-Path $serverRoot "src"),
        (Join-Path $serverRoot "scripts"),
        (Join-Path $serverRoot "package.json"),
        (Join-Path $serverRoot "tsconfig.server.json")
    )
    $newestSource = $null
    foreach ($sourceRoot in $sourceRoots) {
        if (-not (Test-Path $sourceRoot)) {
            continue
        }
        $item = Get-Item $sourceRoot
        if ($item.PSIsContainer) {
            $candidate = Get-NewestSourceWriteTime $sourceRoot
        } else {
            $candidate = $item.LastWriteTime
        }
        if ($candidate -and (-not $newestSource -or $candidate -gt $newestSource)) {
            $newestSource = $candidate
        }
    }

    if ($newestSource -and $newestSource -gt $oldestStamp.LastWriteTime) {
        return "server source is newer than $($oldestStamp.Name)"
    }
    return $null
}

function Test-NodeModulesStale {
    $tscBin = Join-Path $PaseoRoot "node_modules\.bin\tsc"
    if (-not (Test-Path $tscBin)) {
        return "missing node_modules\.bin\tsc"
    }
    $rootLock = Join-Path $PaseoRoot "package-lock.json"
    $nmLock = Join-Path $PaseoRoot "node_modules\.package-lock.json"
    if (Test-Path $rootLock) {
        if (-not (Test-Path $nmLock)) {
            return "missing node_modules\.package-lock.json"
        }
        if ((Get-Item $rootLock).LastWriteTime -gt (Get-Item $nmLock).LastWriteTime) {
            return "package-lock.json is newer than node_modules\.package-lock.json"
        }
    }
    return $null
}

# --- Step 1: ensure deps + internal workspace dists are present ------------
# Fresh clones / rebuilt node_modules have two traps that break the server
# build with "tsc is not recognized" or hundreds of "Cannot find module
# '@getpaseo/<pkg>'":
#   (a) root node_modules missing  -> no .bin\tsc at all
#   (b) internal workspace packages (protocol/client/highlight/plugin/relay)
#       have no dist/ -> server tsc can't resolve their type declarations.
# Startup must not assume these were built before; verify and build if needed.
Write-Host "[1/4] Ensuring deps + internal packages are ready..." -ForegroundColor Yellow
Push-Location $PaseoRoot
try {
    $ProcExit = $null
    $depsReinstalled = $false
    # (a) missing or stale node_modules (e.g. package-lock.json updated after git pull/merge)
    $nodeModulesReason = Test-NodeModulesStale
    if ($nodeModulesReason) {
        Write-Host "  node_modules needs sync ($nodeModulesReason)" -ForegroundColor Yellow
        # Stop any running repo processes before touching node_modules to avoid Windows EPERM locks
        Stop-PaseoRepoDevProcesses
        Start-Sleep -Seconds 2
        if (Test-Path (Join-Path $PaseoRoot "package-lock.json")) {
            Write-Host "  running npm ci..." -ForegroundColor Yellow
            cmd /c "npm ci"
            $ProcExit = $LASTEXITCODE
        } else {
            Write-Host "  running npm install..." -ForegroundColor Yellow
            cmd /c "npm install --registry=https://mirrors.tencent.com/npm"
            $ProcExit = $LASTEXITCODE
        }
        if ($ProcExit -ne 0) {
            Write-Host "  dependency install failed (exit $ProcExit). Aborting." -ForegroundColor Red
            exit 1
        }
        $depsReinstalled = $true
    } else {
        Write-Host "  node_modules OK" -ForegroundColor Gray
    }

# (b) internal workspace dists
    # NOTE: protocol's dist is a flat set of submodules (messages, git-remote,
    # binary-frames/...), it has NO root index.d.ts. Use a stable real file as
    # the probe for each package to avoid false "missing" -> needless rebuild.
    $internalPackages = @(
        @{ pkg = "packages\protocol";  probe = "dist\messages.d.ts"; build = "build:protocol" },
        @{ pkg = "packages\client";    probe = "dist\index.d.ts";    build = "build:client" },
        @{ pkg = "packages\highlight"; probe = "dist\index.d.ts";    build = "build:highlight" },
        @{ pkg = "packages\plugin";    probe = "dist\index.d.ts";    build = "build:plugin" },
        @{ pkg = "packages\relay";     probe = "dist\index.d.ts";    build = "build:relay" }
    )
    $missingInternal = @()
    foreach ($item in $internalPackages) {
        $probe = Join-Path $PaseoRoot (Join-Path $item.pkg $item.probe)
        if (-not (Test-Path $probe)) {
            $missingInternal += $item.pkg
        }
    }
    if ($missingInternal.Count -gt 0) {
        Write-Host "  missing internal dist for: $($missingInternal -join ', ')" -ForegroundColor Yellow
        Write-Host "  rebuilding server deps (@getpaseo/protocol client highlight plugin relay)..." -ForegroundColor Yellow
        & npm run build:server-deps
        $ProcExit = $LASTEXITCODE
        if ($ProcExit -ne 0) {
            Write-Host "  build:server-deps failed (exit $ProcExit). Aborting." -ForegroundColor Red
            exit 1
        }
    } else {
        Write-Host "  internal dists OK" -ForegroundColor Gray
    }

    # (c) stale internal dists: a git pull that touches e.g. packages/protocol/src
    #     leaves dist/ behind (dist is not tracked by git). A stale protocol d.ts
    #     makes the server tsc step fail with TS2307/TS2339 against old
    #     declarations. Rebuild any internal package whose src is newer than its
    #     dist probe. Order matters: client depends on protocol, so protocol
    #     rebuilds first.
    foreach ($item in $internalPackages) {
        $probe = Join-Path $PaseoRoot (Join-Path $item.pkg $item.probe)
        $srcRoot = Join-Path $PaseoRoot (Join-Path $item.pkg "src")
        if (-not (Test-Path $probe) -or -not (Test-Path $srcRoot)) {
            continue
        }
        $probeTime = (Get-Item $probe).LastWriteTime
        $newestSrc = Get-NewestSourceWriteTime $srcRoot
        if ($newestSrc -and $newestSrc -gt $probeTime) {
            Write-Host "  $($item.pkg) src is newer than dist -> npm run $($item.build)" -ForegroundColor Yellow
            & npm run $item.build
            if ($LASTEXITCODE -ne 0) {
                Write-Host "  $($item.build) failed (exit $LASTEXITCODE). Aborting." -ForegroundColor Red
                exit 1
            }
        }
    }
} finally {
    Pop-Location
}

# --- Step 2: rebuild server & desktop main dist when source is newer --------
# Desktop daemon loads packages/server/dist and Electron loads packages/desktop/dist.
# Stop any running repo daemon BEFORE overwriting dist/ to prevent half-written loads.
Write-Host "[2/4] Checking @getpaseo/server & @getpaseo/desktop dist..." -ForegroundColor Yellow
$staleReason = if ($depsReinstalled) { "dependencies were reinstalled" } else { Test-ServerDistStale }
$desktopMainProbe = Join-Path $PaseoRoot "packages\desktop\dist\main.js"
$desktopSrcRoot = Join-Path $PaseoRoot "packages\desktop\src"
$desktopStaleReason = $null
if ($depsReinstalled -or -not (Test-Path $desktopMainProbe)) {
    $desktopStaleReason = if ($depsReinstalled) { "dependencies were reinstalled" } else { "missing $desktopMainProbe" }
} elseif (Test-Path $desktopSrcRoot) {
    $newestDesktopSrc = Get-NewestSourceWriteTime $desktopSrcRoot
    if ($newestDesktopSrc -and $newestDesktopSrc -gt (Get-Item $desktopMainProbe).LastWriteTime) {
        $desktopStaleReason = "desktop source is newer than main.js"
    }
}

if ($staleReason -or $desktopStaleReason) {
    Stop-PaseoRepoDevProcesses
    Start-Sleep -Seconds 1
}

if ($staleReason) {
    Write-Host "  server stale: $staleReason" -ForegroundColor Yellow
    $buildCmd = if ($depsReinstalled) { "npm run build:server:clean" } else { "npm run build --workspace=@getpaseo/server" }
    Write-Host "  rebuilding ($buildCmd)..." -ForegroundColor Yellow
    Push-Location $PaseoRoot
    try {
        cmd /c $buildCmd
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Server dist check/build failed. Aborting." -ForegroundColor Red
            exit 1
        }
    } finally {
        Pop-Location
    }
} else {
    Write-Host "  server dist up to date ($SupervisorEntry)" -ForegroundColor Gray
}

if ($desktopStaleReason) {
    Write-Host "  desktop stale: $desktopStaleReason" -ForegroundColor Yellow
    Write-Host "  rebuilding (npm run build:main --workspace=@getpaseo/desktop)..." -ForegroundColor Yellow
    Push-Location $PaseoRoot
    try {
        cmd /c "npm run build:main --workspace=@getpaseo/desktop"
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Desktop main dist build failed. Aborting." -ForegroundColor Red
            exit 1
        }
    } finally {
        Pop-Location
    }
} else {
    Write-Host "  desktop dist up to date ($desktopMainProbe)" -ForegroundColor Gray
}

# --- Step 3: free port 6767 if a packaged or stale source daemon owns it ----
# If the packaged (installed) Paseo grabbed 6767 first, the dev client would
# connect to ITS daemon. If a previous source daemon is still running, Electron
# reuses it and never loads the dist we just rebuilt.
Write-Host "[3/4] Checking port 6767..." -ForegroundColor Yellow
$portOwner = Get-NetTCPConnection -LocalPort 6767 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($portOwner) {
    $ownerPid = $portOwner.OwningProcess
    $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
    $isPackagedPaseo = $proc -and $proc.Path -like "*AppData\Local\Programs\Paseo*"
    $isSourceDaemon = Test-PaseoRepoProcess $ownerPid
    $dist = Get-Item $SupervisorEntry -ErrorAction SilentlyContinue
    $daemonOlderThanDist = $proc -and $dist -and ($proc.StartTime -lt $dist.LastWriteTime)

    if ($isPackagedPaseo) {
        Write-Host "Packaged Paseo owns port 6767 (PID $ownerPid). Stopping it so the dev daemon can take over..." -ForegroundColor Yellow
        Get-Process -Name "Paseo" -ErrorAction SilentlyContinue | Stop-Process -Force
    } elseif ($isSourceDaemon -and $daemonOlderThanDist) {
        Write-Host "Source daemon on 6767 (PID $ownerPid) started before the current dist. Restarting it..." -ForegroundColor Yellow
        Stop-PaseoRepoDevProcesses
    } elseif ($isSourceDaemon) {
        Write-Host "Source daemon on 6767 (PID $ownerPid) already matches current dist." -ForegroundColor Gray
    } else {
        Write-Host "WARNING: port 6767 is already in use by PID $ownerPid ($($proc.ProcessName))." -ForegroundColor Red
        Write-Host "If that is another daemon, close it first, then re-run." -ForegroundColor Yellow
        $answer = Read-Host "Continue anyway? (y/N)"
        if ($answer -notmatch '^[yY]') {
            Write-Host "Aborted." -ForegroundColor Yellow
            exit 1
        }
    }

    Start-Sleep -Seconds 2
    $still = Get-NetTCPConnection -LocalPort 6767 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($still -and ($isPackagedPaseo -or ($isSourceDaemon -and $daemonOlderThanDist))) {
        Write-Host "ERROR: port 6767 is still in use after stopping the previous daemon. Aborting." -ForegroundColor Red
        exit 1
    }
} else {
    Write-Host "  free" -ForegroundColor Gray
}

# --- Step 4: launch desktop dev (loads real user data) ----------------------
Write-Host "[4/4] Starting Paseo Desktop (Electron + Metro + daemon)..." -ForegroundColor Yellow
Write-Host ""

# Load existing agents / projects from the production home
$env:PASEO_HOME = Join-Path $env:USERPROFILE ".paseo"
# Align daemon port with ~/.paseo/config.json (daemon.listen = 127.0.0.1:6767)
$env:PASEO_DEV_DAEMON_PORT = "6767"

Set-Location (Join-Path $PaseoRoot "packages\desktop")
& ".\scripts\dev.ps1"
