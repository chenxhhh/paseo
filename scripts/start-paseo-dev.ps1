$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$env:PASEO_HOME = Join-Path $RepoRoot ".dev\paseo-home"
$env:PASEO_LISTEN = "127.0.0.1:6768"
$env:PASEO_DEV_DAEMON_PORT = "6768"
$env:EXPO_PUBLIC_LOCAL_DAEMON = "localhost:6768"

New-Item -ItemType Directory -Force -Path $env:PASEO_HOME | Out-Null
$ConfigPath = Join-Path $env:PASEO_HOME "config.json"
if (Test-Path -LiteralPath $ConfigPath) {
    $Config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    if ($Config.daemon.listen -ne $env:PASEO_LISTEN) {
        throw "Set daemon.listen to $env:PASEO_LISTEN in $ConfigPath before launching."
    }
} else {
    $Config = @{
        version = 1
        daemon = @{
            listen = $env:PASEO_LISTEN
            cors = @{ allowedOrigins = @("*") }
        }
    }
    [System.IO.File]::WriteAllText($ConfigPath, ($Config | ConvertTo-Json -Depth 4))
}

Push-Location $RepoRoot
try {
    npm run build:server
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Set-Location (Join-Path $RepoRoot "packages\desktop")
    & ".\scripts\dev.ps1"
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
