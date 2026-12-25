param(
  [string]$Version = "latest",
  [string]$Prefix = "$env:USERPROFILE\.tycho\app",
  [string]$Tarball = "",
  [string]$Checksum = "",
  [string]$ChecksumFile = "",
  [string]$BaseUrl = "https://releases.tycho.local/tycho",
  [string]$DataDir = "",
  [switch]$SkipDoctor,
  [switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
  Write-Host "Usage: install.ps1 [-Version <ver>] [-Prefix <dir>] [-Tarball <path>] [-Checksum <sha256>] [-ChecksumFile <path>] [-BaseUrl <url>] [-DataDir <dir>] [-SkipDoctor]"
  exit 0
}
if ($Version -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') {
  throw "Invalid version: $Version"
}

function Get-Sha256Lower([string]$Path) {
  return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
}

function Set-Junction([string]$LinkPath, [string]$TargetPath) {
  if (Test-Path -LiteralPath $LinkPath) {
    $item = Get-Item -LiteralPath $LinkPath -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      [IO.Directory]::Delete($LinkPath, $false)
    } else {
      throw "Pointer path is not a junction: $LinkPath"
    }
  }
  New-Item -ItemType Junction -Path $LinkPath -Target $TargetPath | Out-Null
}

$VersionsDir = Join-Path $Prefix "versions"
New-Item -ItemType Directory -Path $VersionsDir -Force | Out-Null

$LockPath = Join-Path $Prefix "install.lock"
$TempDir = Join-Path ([IO.Path]::GetTempPath()) ("tycho-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

$lockAcquired = $false
try {
  $fs = [IO.File]::Open($LockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes("{`"pid`":$PID}`n")
    $fs.Write($bytes, 0, $bytes.Length)
  } finally {
    $fs.Dispose()
  }
  $lockAcquired = $true

  $Archive = $Tarball
  if ([string]::IsNullOrWhiteSpace($Archive)) {
    $Archive = Join-Path $TempDir "tycho-$Version.tar.gz"
    $Url = $BaseUrl.TrimEnd("/") + "/tycho-$Version.tar.gz"
    Invoke-WebRequest -Uri $Url -OutFile $Archive -UseBasicParsing
    if ([string]::IsNullOrWhiteSpace($Checksum) -and [string]::IsNullOrWhiteSpace($ChecksumFile)) {
      $ChecksumFile = "$Archive.sha256"
      Invoke-WebRequest -Uri "$Url.sha256" -OutFile $ChecksumFile -UseBasicParsing
    }
  } else {
    if (-not (Test-Path -LiteralPath $Archive -PathType Leaf)) {
      throw "Tarball not found: $Archive"
    }
    if ([string]::IsNullOrWhiteSpace($Checksum) -and [string]::IsNullOrWhiteSpace($ChecksumFile) -and (Test-Path -LiteralPath "$Archive.sha256")) {
      $ChecksumFile = "$Archive.sha256"
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($ChecksumFile)) {
    $firstLine = (Get-Content -LiteralPath $ChecksumFile -TotalCount 1).Trim()
    $Checksum = ($firstLine -split "\s+")[0]
  }
  if ([string]::IsNullOrWhiteSpace($Checksum)) {
    throw "SHA-256 checksum is required (-Checksum or .sha256 file)"
  }

  $Actual = Get-Sha256Lower $Archive
  $Expected = $Checksum.Trim().ToLowerInvariant()
  if ($Actual -ne $Expected) {
    throw "SHA-256 mismatch (expected $Expected, got $Actual)"
  }

  $StageDir = Join-Path $VersionsDir (".staging-$Version-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
  if ($Archive.EndsWith(".zip", [StringComparison]::OrdinalIgnoreCase)) {
    Expand-Archive -LiteralPath $Archive -DestinationPath $StageDir -Force
  } else {
    & tar -xzf $Archive -C $StageDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to extract tarball: $Archive" }
  }

  $SumsPath = Join-Path $StageDir "SHA256SUMS"
  if (Test-Path -LiteralPath $SumsPath -PathType Leaf) {
    foreach ($line in Get-Content -LiteralPath $SumsPath) {
      $t = $line.Trim()
      if ([string]::IsNullOrWhiteSpace($t) -or $t.StartsWith("#")) { continue }
      if ($t -match "^([a-fA-F0-9]{64})\s+\*?(.+)$") {
        $exp = $Matches[1].ToLowerInvariant()
        $rel = $Matches[2].Trim()
        if ($rel -match '^(?:[A-Za-z]:|[\\/])' -or ($rel -split '[\\/]' -contains '..')) { throw "Invalid path in SHA256SUMS: $rel" }
        $filePath = Join-Path $StageDir $rel
        if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) { throw "Missing release file: $rel" }
        $got = Get-Sha256Lower $filePath
        if ($got -ne $exp) { throw "File SHA-256 mismatch: $rel" }
      }
    }
  }

  $TargetDir = Join-Path $VersionsDir $Version
  if (Test-Path -LiteralPath $TargetDir) { Remove-Item -LiteralPath $TargetDir -Recurse -Force }
  Move-Item -LiteralPath $StageDir -Destination $TargetDir

  $StateFile = Join-Path $Prefix "release-state.json"
  $PrevVersion = $null
  if (Test-Path -LiteralPath $StateFile -PathType Leaf) {
    $prevObj = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
    if ($prevObj.current -and $prevObj.current -ne $Version) { $PrevVersion = [string]$prevObj.current }
  }
  if ($PrevVersion) {
    $PrevDir = Join-Path $VersionsDir $PrevVersion
    if (Test-Path -LiteralPath $PrevDir) { Set-Junction (Join-Path $Prefix "previous") $PrevDir }
  }
  Set-Junction (Join-Path $Prefix "current") $TargetDir

  $stateJson = @{ current = $Version; previous = $PrevVersion; updatedAt = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json -Compress
  Set-Content -LiteralPath $StateFile -Value $stateJson -Encoding UTF8
  Write-Host "Installed Tycho $Version -> $(Join-Path $Prefix 'current')"

  if (-not $SkipDoctor -and -not [string]::IsNullOrWhiteSpace($DataDir)) {
    $entry = Join-Path (Join-Path $Prefix "current") "main.ts"
    if (Test-Path -LiteralPath $entry -PathType Leaf) {
      & node $entry doctor $DataDir
      if ($LASTEXITCODE -ne 0) { throw "tycho doctor failed" }
    }
  }
} finally {
  if ($lockAcquired) { Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
