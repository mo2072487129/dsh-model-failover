<#
.SYNOPSIS
  Point this checkout at your own GitHub repository and push the first commit.

.DESCRIPTION
  Rewrites the OWNER placeholder in package.json, makes sure this repository has a
  commit identity, creates or updates the remote, and pushes `main`.
  Run it from anywhere inside the checkout.

.PARAMETER Account
  GitHub account or organization that will own the repository.

.PARAMETER Repo
  Repository name. Defaults to dsh-model-failover.

.PARAMETER Author
  Optional commit author name. Written to this repository's local git config.

.PARAMETER Email
  Optional commit author email. Written to this repository's local git config.

.PARAMETER Remote
  Remote name. Defaults to origin.

.PARAMETER SkipPush
  Only rewrite the manifest, set identity and remote; do not push.

.EXAMPLE
  ./scripts/publish.ps1 -Account myname

.EXAMPLE
  ./scripts/publish.ps1 -Account myname -Author "My Name" -Email "me@example.com"
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Account,
  [string]$Repo = 'dsh-model-failover',
  [string]$Author,
  [string]$Email,
  [string]$Remote = 'origin',
  [switch]$SkipPush
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'git is not on PATH' }
  if (-not (Test-Path (Join-Path $root '.git'))) { throw "no git repository at $root" }

  $manifestPath = Join-Path $root 'package.json'
  $manifest = Get-Content $manifestPath -Raw
  if ($manifest -match 'github\.com/OWNER/') {
    $manifest = $manifest -replace 'github\.com/OWNER/', "github.com/$Account/"
    [System.IO.File]::WriteAllText($manifestPath, $manifest)
    Write-Host "package.json -> github.com/$Account/$Repo" -ForegroundColor Green
  } else {
    Write-Host 'package.json has no OWNER placeholder; leaving it as is.' -ForegroundColor Yellow
  }

  if ($Author) { & git config user.name $Author }
  if ($Email) { & git config user.email $Email }

  # A fresh machine often has no identity at all; amend would fail with
  # "Committer identity unknown". Fall back to the GitHub noreply address.
  $configuredName = (& git config user.name) 2>$null
  $configuredEmail = (& git config user.email) 2>$null
  if (-not $configuredName -or -not $configuredEmail) {
    $fallbackName = if ($Author) { $Author } else { $Account }
    $fallbackEmail = if ($Email) { $Email } else { "$Account@users.noreply.github.com" }
    & git config user.name $fallbackName
    & git config user.email $fallbackEmail
    Write-Host "no commit identity found; set this repository to $fallbackName <$fallbackEmail>" -ForegroundColor Yellow
  }

  & git add -A
  $hasHead = $true
  & git rev-parse --verify HEAD 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { $hasHead = $false }

  if ((& git status --porcelain)) {
    if ($hasHead) {
      & git commit --amend --no-edit | Out-Null
      Write-Host 'folded the manifest change into the first commit' -ForegroundColor Green
    } else {
      & git commit -m 'feat: model failover on exhausted quota' | Out-Null
      Write-Host 'created the first commit' -ForegroundColor Green
    }
  } elseif (-not $hasHead) {
    & git commit -m 'feat: model failover on exhausted quota' | Out-Null
  } else {
    Write-Host 'working tree clean; keeping the existing commit' -ForegroundColor Yellow
  }

  if ($Author -or $Email) { & git commit --amend --reset-author --no-edit | Out-Null }

  $url = "https://github.com/$Account/$Repo.git"
  $remotes = @(& git remote)
  if ($remotes -contains $Remote) { & git remote set-url $Remote $url } else { & git remote add $Remote $url }
  & git remote -v

  if ($SkipPush) {
    Write-Host "remote set to $url (push skipped)" -ForegroundColor Yellow
    return
  }
  & git push -u $Remote main
  Write-Host "pushed: https://github.com/$Account/$Repo" -ForegroundColor Green
} finally {
  Pop-Location
}
