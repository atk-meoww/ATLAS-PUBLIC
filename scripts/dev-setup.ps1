# ATLAS Developer Bootstrap Check (Windows PowerShell)
# Strictly read-only: verifies prerequisites and prints next steps without installing software or modifying .env.

$ErrorActionPreference = 'Continue'

$allOk = $true

function Parse-SemVer {
    param([string]$RawOutput)
    if ([string]::IsNullOrWhiteSpace($RawOutput)) {
        return $null
    }
    if ($RawOutput -match 'v?(\d+)\.(\d+)(?:\.(\d+))?') {
        $major = [int]$Matches[1]
        $minor = [int]$Matches[2]
        $patch = if ($Matches[3]) { [int]$Matches[3] } else { 0 }
        return [version]::new($major, $minor, $patch)
    }
    return $null
}

function Invoke-VersionCheck {
    param(
        [string]$CommandName,
        [string[]]$Arguments
    )
    $cmd = Get-Command -Name $CommandName -ErrorAction SilentlyContinue
    if ($null -eq $cmd) {
        return @{ Found = $false; Path = ''; Raw = ''; Version = $null; ExitCode = 1 }
    }

    $output = ''
    $exitCode = 1
    try {
        $outputLines = & $cmd.Source @Arguments 2>&1
        $exitCode = $LASTEXITCODE
        $output = ($outputLines | ForEach-Object { $_.ToString() }) -join ' '
    } catch {
        $output = $_.Exception.Message
        $exitCode = 1
    }

    $parsed = if ($exitCode -eq 0) { Parse-SemVer -RawOutput $output } else { $null }
    return @{
        Found    = $true
        Path     = $cmd.Source
        Raw      = $output.Trim()
        Version  = $parsed
        ExitCode = $exitCode
    }
}

Write-Host '=== ATLAS Developer Prerequisite Check (read-only) ==='

# 1. Node.js (>= 22.0.0)
$nodeMin = [version]::new(22, 0, 0)
$nodeRes = Invoke-VersionCheck -CommandName 'node' -Arguments @('--version')
if (-not $nodeRes.Found -or $null -eq $nodeRes.Version) {
    Write-Host "[MISSING] node (>= $nodeMin): not found in PATH"
    $allOk = $false
} elseif ($nodeRes.Version -lt $nodeMin) {
    Write-Host "[VERSION] node ($($nodeRes.Version)) at $($nodeRes.Path) - requires >= $nodeMin"
    $allOk = $false
} else {
    Write-Host "[OK]      node ($($nodeRes.Version)) at $($nodeRes.Path)"
}

# 2. pnpm (>= 11.0.0 / 11.x)
$pnpmMin = [version]::new(11, 0, 0)
$pnpmRes = Invoke-VersionCheck -CommandName 'pnpm' -Arguments @('--version')
if (-not $pnpmRes.Found -or $null -eq $pnpmRes.Version) {
    Write-Host "[MISSING] pnpm (>= $pnpmMin / 11.x): not found in PATH"
    $allOk = $false
} elseif ($pnpmRes.Version -lt $pnpmMin) {
    Write-Host "[VERSION] pnpm ($($pnpmRes.Version)) at $($pnpmRes.Path) - requires >= $pnpmMin (11.x)"
    $allOk = $false
} else {
    Write-Host "[OK]      pnpm ($($pnpmRes.Version)) at $($pnpmRes.Path)"
}

# 3. Python / Python 3 (>= 3.13.0)
$pythonMin = [version]::new(3, 13, 0)
$pythonRes = Invoke-VersionCheck -CommandName 'python' -Arguments @('--version')
$pythonCmdName = 'python'
if (-not $pythonRes.Found -or $null -eq $pythonRes.Version) {
    $python3Res = Invoke-VersionCheck -CommandName 'python3' -Arguments @('--version')
    if ($python3Res.Found -and $null -ne $python3Res.Version) {
        $pythonRes = $python3Res
        $pythonCmdName = 'python3'
    }
}
if (-not $pythonRes.Found -or $null -eq $pythonRes.Version) {
    Write-Host "[MISSING] python / python3 (>= $pythonMin): not found in PATH"
    $allOk = $false
} elseif ($pythonRes.Version -lt $pythonMin) {
    Write-Host "[VERSION] $pythonCmdName ($($pythonRes.Version)) at $($pythonRes.Path) - requires >= $pythonMin"
    $allOk = $false
} else {
    Write-Host "[OK]      $pythonCmdName ($($pythonRes.Version)) at $($pythonRes.Path)"
}

# 4. Docker & Docker Compose
$dockerRes = Invoke-VersionCheck -CommandName 'docker' -Arguments @('--version')
if (-not $dockerRes.Found -or $dockerRes.ExitCode -ne 0) {
    Write-Host '[MISSING] docker: not found in PATH'
    Write-Host '[MISSING] docker compose: docker CLI is unavailable'
    $allOk = $false
} else {
    $dockerVerText = if ($dockerRes.Version) { $dockerRes.Version.ToString() } else { $dockerRes.Raw }
    Write-Host "[OK]      docker ($dockerVerText) at $($dockerRes.Path)"

    $composeRes = Invoke-VersionCheck -CommandName 'docker' -Arguments @('compose', 'version')
    if ($composeRes.ExitCode -ne 0) {
        Write-Host "[MISSING] docker compose: 'docker compose version' failed"
        $allOk = $false
    } else {
        $composeVerText = if ($composeRes.Version) { $composeRes.Version.ToString() } else { $composeRes.Raw }
        Write-Host "[OK]      docker compose ($composeVerText)"
    }
}

Write-Host ''
Write-Host '=== Next Steps (manual, copy-pasteable) ==='
Write-Host '1. Install workspace dependencies:'
Write-Host '   pnpm install'
Write-Host '2. Create your local .env from template (never commit .env):'
Write-Host '   Copy-Item .env.example .env'
Write-Host '3. Create the Python 3.13 Local Agent virtualenv and install dev tools:'
Write-Host '   python -m venv agents/local-agent/.venv'
Write-Host '   agents/local-agent/.venv/Scripts/Activate.ps1'
Write-Host '   pip install -e "agents/local-agent[dev]"'
Write-Host '   # Or from inside agents/local-agent: pip install -e ".[dev]"'
Write-Host '4. Start Redis (SQLite uses a local file DB and needs no container; Redis is still required for queues & realtime):'
Write-Host '   docker compose --env-file .env -f infrastructure/docker/docker-compose.yml up -d'
Write-Host '   # Full stack (API/Worker/Web sharing atlas_sqlite_data volume + Redis):'
Write-Host '   docker compose --env-file .env -f infrastructure/docker/docker-compose.yml --profile full up -d --build'
Write-Host '5. Generate Prisma Client and apply database migrations:'
Write-Host '   pnpm db:generate'
Write-Host '   pnpm --filter @atlas/database exec prisma migrate deploy'
Write-Host '6. (Optional, dev-only; refuses NODE_ENV=production) Seed demo user/workspace/project:'
Write-Host '   pnpm db:seed'
Write-Host '7. Start local development servers:'
Write-Host '   pnpm dev'
Write-Host '8. Run integration tests:'
Write-Host '   # Offline real SQLite DB + HTTP tenancy integration tests (no Redis required):'
Write-Host '   pnpm test:integration:sqlite'
Write-Host '   # Full live integration tests (requires ATLAS_INTEGRATION=1 and REDIS_URL; auto-creates a temp SQLite DB if DATABASE_URL is omitted):'
Write-Host '   pnpm test:integration'
Write-Host ''

if ($allOk) {
    Write-Host 'All prerequisites met.'
    exit 0
} else {
    Write-Host 'One or more prerequisites are missing or below minimum version.'
    exit 1
}
