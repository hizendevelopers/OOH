<#
.SYNOPSIS
  One guided, re-runnable run that provisions the IBVS staging schema and configures Vercel Preview.

.DESCRIPTION
  Collects the administrative Postgres connection string and the Vercel token with Read-Host -AsSecureString
  (held in process memory and in the environment of the child Node process only; never echoed, never written
  to disk), then runs scripts/staging-run.ts, which performs, in order and stopping at the first failure:
    a preflight, b provision, c migrate, d privilege inspection, e bounded synthetic seed, f Vercel Preview
    configuration, g summary.
  Nothing needs installing beyond `npm ci` in this repository (no psql, no Supabase CLI).
  Production schema "ibvs" is never changed. Entries with Production scope in Vercel are never modified unless
  you pass -AllowEditProductionScopedEntries (target-only change; the value is untouched).

.PARAMETER WhatIf
  Show the plan only. No prompts for secrets, no connection, no hosted call.
.PARAMETER SkipVercel
  Do the database steps only.
.PARAMETER VercelProjectId / VercelTeamId
  Vercel project id (or name) and team id (team_...). Asked for when not supplied.
.PARAMETER PreviewOrigin
  Stable https origin of the Preview site, for example https://ibvs-staging.example.com (no path, no trailing slash).
.PARAMETER AppPort
  Port for the staging role's DATABASE_URL (default: the admin connection's port). Supabase pooler transaction
  mode is 6543, session mode 5432.
.PARAMETER PreviewSetting
  Hashtable of GPS/sign-in settings Preview must use when they are not already inherited from Production, for
  example @{ NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M = '100' }. Use the SAME values as Production.
.PARAMETER AllowEditProductionScopedEntries
  Narrow overlapping entries scoped Production+Preview to Production only (target-only edit). Default OFF.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\staging-setup.ps1 -WhatIf
  powershell -ExecutionPolicy Bypass -File scripts\staging-setup.ps1 -PreviewOrigin https://ibvs-staging.example.com
#>
param(
  [switch]$WhatIf,
  [switch]$SkipVercel,
  [string]$VercelProjectId,
  [string]$VercelTeamId,
  [string]$PreviewOrigin,
  [string]$AppPort,
  [hashtable]$PreviewSetting = @{},
  [switch]$AllowEditProductionScopedEntries
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function ConvertFrom-Secure([System.Security.SecureString]$secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

if (-not (Test-Path (Join-Path $repo 'node_modules'))) { throw 'Run "npm ci" in the repository first.' }
$nodeArgs = @('--import', 'tsx', 'scripts/staging-run.ts')
if ($WhatIf) { $nodeArgs += '--whatif' }
if ($SkipVercel) { $nodeArgs += '--skip-vercel' }
if ($AllowEditProductionScopedEntries) { $nodeArgs += '--allow-edit-production-scoped' }
if ($PreviewOrigin) { $nodeArgs += "--preview-origin=$PreviewOrigin" }
if ($AppPort) { $nodeArgs += "--app-port=$AppPort" }
foreach ($key in $PreviewSetting.Keys) { $nodeArgs += '--set'; $nodeArgs += ("{0}={1}" -f $key, $PreviewSetting[$key]) }

# The ambient production settings must never leak into this run.
foreach ($name in 'DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEMA') { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }

try {
  if (-not $WhatIf) {
    $admin = Read-Host 'Administrative Postgres connection string (postgres role; input hidden)' -AsSecureString
    $env:STAGING_ADMIN_DATABASE_URL = ConvertFrom-Secure $admin
    if ($env:STAGING_ADMIN_DATABASE_URL -notmatch '^postgres(ql)?://') { throw 'That is not a postgresql:// connection string.' }
    if (-not $SkipVercel) {
      if (-not $env:VERCEL_TOKEN) {
        $token = Read-Host 'Vercel API token (input hidden)' -AsSecureString
        $env:VERCEL_TOKEN = ConvertFrom-Secure $token
      }
      if (-not $VercelProjectId) { $VercelProjectId = Read-Host 'Vercel project id or name' }
      if (-not $VercelTeamId) { $VercelTeamId = Read-Host 'Vercel team id (team_..., blank for a personal account)' }
      if (-not $PreviewOrigin) {
        $PreviewOrigin = Read-Host 'Stable Preview origin (https://..., no trailing slash)'
        $nodeArgs += "--preview-origin=$PreviewOrigin"
      }
      $env:VERCEL_PROJECT_ID = $VercelProjectId
      $env:VERCEL_TEAM_ID = $VercelTeamId
    }
  }
  & node @nodeArgs
  if ($LASTEXITCODE -ne 0) { throw "staging-run failed (exit $LASTEXITCODE)" }
}
finally {
  foreach ($name in 'STAGING_ADMIN_DATABASE_URL', 'VERCEL_TOKEN', 'VERCEL_PROJECT_ID', 'VERCEL_TEAM_ID', 'STAGING_DATABASE_URL', 'STAGING_BETTER_AUTH_SECRET') {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
  $admin = $null; $token = $null
}
