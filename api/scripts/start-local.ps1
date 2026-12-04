param([int]$Port=8000, [int]$AgentPort=8001)
$ErrorActionPreference='Stop'
$taskRepo=Split-Path $PSScriptRoot -Parent
$env:APP_ENV='local'
$env:API_PORT=[string]$Port
$env:AGENT_URL="http://127.0.0.1:$AgentPort"
Set-Location -LiteralPath $taskRepo
npm run dev
