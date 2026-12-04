param([int]$ApiPort=8000)
$ErrorActionPreference='Stop'
$env:API_PROXY_TARGET="http://127.0.0.1:$ApiPort"
Set-Location -LiteralPath (Split-Path $PSScriptRoot -Parent)
npm run dev
