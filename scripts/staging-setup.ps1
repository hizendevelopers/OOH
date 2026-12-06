<#
.SYNOPSIS
  One guided, re-runnable run that provisions the IBVS staging schema and configures Vercel Preview.

.DESCRIPTION
  Collects the administrative Postgres connection string and the Vercel token with Read-Host -AsSecureString,
  then runs scripts/staging-run.ts, which performs, in order and stopping at the first failure:
    a preflight (including a full Vercel plan, before any database change) and a confirmation gate,
    b provision, c migrate, d privilege inspection, e Vercel Preview configuration, f bounded synthetic seed,
    g summary.
  Nothing needs installing beyond `npm ci` in this repository (no psql, no Supabase CLI).
  Production schema "ibvs" is never changed. Entries with Production scope in Vercel are never modified unless
  you pass -AllowEditProductionScopedEntries (target-only change; the value is untouched).
  Re-running is safe: the Preview BETTER_AUTH_SECRET and the staging role password live in
  .local\staging\secret-state (git-ignored, current user only) and are reused, never regenerated.

  Limitation: while the script runs, the secrets are plaintext in this PowerShell process and in the environment
  of the child Node process (that is how the child receives them). They are removed in `finally`, never written
  to disk, never put on a command line. A user-level VERCEL_TOKEN that existed before is restored, not deleted.
  NODE_EXTRA_CA_CERTS is set to db\certs\supabase-ca.crt (when not already set) so TLS verification keeps working;
  certificate verification is never disabled.

.PARAMETER WhatIf
  Show the plan only. No prompts for secrets, no connection, no hosted call.
.PARAMETER SkipVercel
  Do the database steps only (the existing Preview DATABASE_URL stays valid: the role password is not rotated).
.PARAMETER VercelProjectId
  Vercel project id (or name). Asked for when not supplied.
.PARAMETER VercelTeamId
  Vercel team id (team_...). Asked for when not supplied.
.PARAMETER PreviewOrigin
  Stable https origin of the Preview site, for example https://ibvs-staging.example.com (no path, no trailing slash).
.PARAMETER AppPort
  Port for the staging role's DATABASE_URL (default: 5432, the Supabase SESSION pooler).
.PARAMETER PreviewSettingKeys
  String array of GPS/sign-in setting names Preview must use when they are not inherited from Production.
  Allowed: NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M, NEXT_PUBLIC_IBVS_LOCATION_MAX_ACCURACY_M,
  NEXT_PUBLIC_IBVS_LOCATION_MAX_SOURCE_UNCERTAINTY_M, NEXT_PUBLIC_IBVS_LOCATION_MAX_AGE_MS,
  IBVS_GPS_PROMOTION_MAX_ACCURACY_M, IBVS_REQUIRE_SIGN_IN. Unknown names fail loudly.
.PARAMETER PreviewSettingValues
  String array of the values, same order and count as -PreviewSettingKeys.
  Example: -PreviewSettingKeys NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M -PreviewSettingValues 100
.PARAMETER PreviewSettings
  Alternative single string: 'KEY=VALUE;KEY=VALUE'.
.PARAMETER AllowDifferentGpsSettings
  Permit Preview GPS values that differ from Production's readable values (loud warning). Default OFF.
.PARAMETER AllowEditProductionScopedEntries
  Narrow overlapping entries scoped Production+Preview to Production only (target-only edit). Default OFF.
.PARAMETER RotateRolePassword
  Rotate the staging role password now (the Preview DATABASE_URL is updated in the same run unless -SkipVercel).
.PARAMETER AcceptSecretRotation
  Needed only when .local\staging\secret-state is missing while a Preview BETTER_AUTH_SECRET, a seeded staging schema or
  enrolled administrator TOTP already exists: a new secret is created and enrolled TOTP stops working. Default OFF.
.PARAMETER AllowReadableRelations
  Entries reviewed by you so the whole-database sweep does not fail on them: schema.name for a table/view (name based), or
  schema.fn(argtypes) for a SECURITY DEFINER function (full identity, e.g. 'public.fn(integer,text)'; quote it because of
  the comma; a bare name never allow-lists a function and fails when the function has overloads). Entries are reported
  verbatim. PostGIS / pg_stat_statements default entries are trusted only after the catalogs confirm they belong to the
  extension and are read-only for the staging role.
.PARAMETER ResetStagingSchema
  Recovery from a partial seed: drops and rebuilds ONLY schema ibvs_staging after a typed confirmation.
.PARAMETER Yes
  Skips the typed confirmation. Accepted only together with -WhatIf (tests).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\staging-setup.ps1 -WhatIf
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\staging-setup.ps1 -PreviewOrigin https://ibvs-staging.example.com
#>
param(
  [switch]$WhatIf,
  [switch]$SkipVercel,
  [switch]$UseExistingVercelToken,
  [string]$VercelProjectId,
  [string]$VercelTeamId,
  [string]$PreviewOrigin,
  [string]$AppPort,
  [string[]]$PreviewSettingKeys = @(),
  [string[]]$PreviewSettingValues = @(),
  [string]$PreviewSettings = '',
  [switch]$AllowDifferentGpsSettings,
  [switch]$AllowEditProductionScopedEntries,
  [switch]$RotateRolePassword,
  [switch]$ResetStagingSchema,
  [switch]$AcceptSecretRotation,
  [string[]]$AllowReadableRelations = @(),
  [switch]$Yes
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$allowedSettings = @(
  'NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M', 'NEXT_PUBLIC_IBVS_LOCATION_MAX_ACCURACY_M',
  'NEXT_PUBLIC_IBVS_LOCATION_MAX_SOURCE_UNCERTAINTY_M', 'NEXT_PUBLIC_IBVS_LOCATION_MAX_AGE_MS',
  'IBVS_GPS_PROMOTION_MAX_ACCURACY_M', 'IBVS_REQUIRE_SIGN_IN'
)

function ConvertFrom-Secure([System.Security.SecureString]$secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

# Validate the preview settings first, so a typo fails before anything is asked or contacted.
$settingPairs = @()
# With -File, "a,b" arrives as one string: split it (the settings are names and numbers, never containing commas).
$PreviewSettingKeys = @($PreviewSettingKeys | ForEach-Object { $_ -split ',' } | Where-Object { $_.Trim() })
$PreviewSettingValues = @($PreviewSettingValues | ForEach-Object { $_ -split ',' } | Where-Object { $_ -ne '' })
if ($PreviewSettingKeys.Count -ne $PreviewSettingValues.Count) { throw '-PreviewSettingKeys and -PreviewSettingValues must have the same number of items.' }
for ($i = 0; $i -lt $PreviewSettingKeys.Count; $i++) { $settingPairs += ('{0}={1}' -f $PreviewSettingKeys[$i].Trim(), $PreviewSettingValues[$i]) }
if ($PreviewSettings) { $settingPairs += ($PreviewSettings -split ';' | Where-Object { $_.Trim() }) }
foreach ($pair in $settingPairs) {
  $name = ($pair -split '=', 2)[0].Trim()
  if ($allowedSettings -notcontains $name) { throw "Unknown preview setting '$name'. Allowed: $($allowedSettings -join ', ')" }
  if ($pair -notmatch '=') { throw "Preview setting '$pair' must be KEY=VALUE." }
}
if ($Yes -and -not $WhatIf) { throw '-Yes is only accepted together with -WhatIf; type the confirmation instead.' }

if (-not (Test-Path (Join-Path $repo 'node_modules'))) { throw 'Run "npm ci" in the repository first.' }
$caFile = Join-Path $repo 'db\certs\supabase-ca.crt'
if (-not (Test-Path $caFile)) { throw "Missing $caFile (needed to verify the Supabase TLS certificate)." }

$nodeArgs = @('--import', 'tsx', 'scripts/staging-run.ts')
if ($WhatIf) { $nodeArgs += '--whatif' }
if ($Yes) { $nodeArgs += '--yes' }
if ($SkipVercel) { $nodeArgs += '--skip-vercel' }
if ($AllowEditProductionScopedEntries) { $nodeArgs += '--allow-edit-production-scoped' }
if ($AllowDifferentGpsSettings) { $nodeArgs += '--allow-different-gps' }
if ($RotateRolePassword) { $nodeArgs += '--rotate-role-password' }
if ($ResetStagingSchema) { $nodeArgs += '--reset-staging-schema' }
if ($AcceptSecretRotation) { $nodeArgs += '--accept-secret-rotation' }
# Entries: schema.name (relation) or schema.fn(argtypes) (function, full identity; a bare name never allow-lists a function).
# Commas inside parentheses belong to the argument list, so quote such an entry: 'public.fn(integer,text)'.
$relations = @($AllowReadableRelations | ForEach-Object { $_ -split ',(?![^()]*\))' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($r in $relations) {
  $ident = '[A-Za-z_][A-Za-z0-9_$]*'
  if ($r -notmatch "^$ident\.$ident$" -and $r -notmatch "^$ident\.$ident\([A-Za-z0-9_ .,\[\]]*\)$") { throw "-AllowReadableRelations entries must look like schema.name (relation) or schema.fn(argtypes) (function, full identity such as public.fn(integer,text) or public.fn()); got '$r'." }
}
if ($relations.Count) { $nodeArgs += "--allow-relations=$($relations -join ',')" }
if ($PreviewOrigin) { $nodeArgs += "--preview-origin=$PreviewOrigin" }
if ($AppPort) { $nodeArgs += "--app-port=$AppPort" }
foreach ($pair in $settingPairs) { $nodeArgs += '--set'; $nodeArgs += $pair }

# Remember what was there, so the finally block restores it instead of deleting it.
$previous = @{}
foreach ($name in 'DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEMA', 'STAGING_ADMIN_DATABASE_URL', 'VERCEL_TOKEN', 'VERCEL_PROJECT_ID', 'VERCEL_TEAM_ID', 'STAGING_DATABASE_URL', 'STAGING_BETTER_AUTH_SECRET', 'NODE_EXTRA_CA_CERTS') {
  $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
# The ambient production settings must never leak into this run.
foreach ($name in 'DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEMA') { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
if (-not $env:NODE_EXTRA_CA_CERTS) { $env:NODE_EXTRA_CA_CERTS = $caFile }

try {
  if (-not $WhatIf) {
    $admin = Read-Host 'Administrative Postgres connection string (postgres role; input hidden)' -AsSecureString
    $env:STAGING_ADMIN_DATABASE_URL = ConvertFrom-Secure $admin
    if ($env:STAGING_ADMIN_DATABASE_URL -notmatch '^postgres(ql)?://') { throw 'That is not a postgresql:// connection string.' }
    if (-not $SkipVercel) {
      # An ambient VERCEL_TOKEN (often stale) is NEVER used silently: a fresh token is always asked for, unless -UseExistingVercelToken.
      if (-not ($UseExistingVercelToken -and $env:VERCEL_TOKEN)) {
        Remove-Item Env:VERCEL_TOKEN -ErrorAction SilentlyContinue
        $token = Read-Host 'Vercel API token (input hidden; a fresh one from Vercel > Account Settings > Tokens)' -AsSecureString
        $env:VERCEL_TOKEN = (ConvertFrom-Secure $token).Trim().Trim('"').Trim("'")
        if (-not $env:VERCEL_TOKEN) { throw 'No Vercel token was entered.' }
      } else {
        Write-Host 'Using the VERCEL_TOKEN already set in this session (-UseExistingVercelToken).'
      }
      if (-not $VercelProjectId) { $VercelProjectId = Read-Host 'Vercel project id or name' }
      if (-not $VercelTeamId) { $VercelTeamId = Read-Host 'Vercel team id (team_..., blank for a personal account)' }
      $VercelProjectId = "$VercelProjectId".Trim()
      $VercelTeamId = "$VercelTeamId".Trim()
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
  # Restore, do not delete: a VERCEL_TOKEN the user already had stays.
  foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
  Remove-Item Env:STAGING_DATABASE_URL, Env:STAGING_BETTER_AUTH_SECRET -ErrorAction SilentlyContinue
  $admin = $null; $token = $null
}
