# A disposable runner profile keeps desktop consent fixtures separate from tool setup.
$work = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString('N'))
$env:USERPROFILE = $env:HOME = Join-Path $work 'home'
$env:APPDATA = Join-Path $env:HOME 'AppData\Roaming'
$env:LOCALAPPDATA = Join-Path $env:HOME 'AppData\Local'
$env:TYCHO_DATA = Join-Path $work 'data'
$env:TYCHO_PREFIX = Join-Path $work 'prefix'
New-Item -ItemType Directory -Path $env:LOCALAPPDATA,$env:APPDATA,$env:TYCHO_DATA,$env:TYCHO_PREFIX | Out-Null
$env:TYCHO_DISABLE_UPDATE_CHECK = '1'
$env:npm_config_offline = 'true'
$env:GIT_TERMINAL_PROMPT = '0'
$env:GIT_ALLOW_PROTOCOL = 'file'
