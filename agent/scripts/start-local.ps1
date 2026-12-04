param([int]$Port=8001, [int]$ApiPort=8000)
$ErrorActionPreference='Stop'
$taskRepo=Split-Path $PSScriptRoot -Parent
$env:APP_ENV='local'
$env:BUSINESS_API_URL="http://127.0.0.1:$ApiPort"
$env:PYTHONUTF8="1"
$env:AGENT_FONT_PATH="C:/Windows/Fonts/msyh.ttc"
Set-Location -LiteralPath $taskRepo
.\.venv\Scripts\python.exe -m uvicorn agent.main:app --host 127.0.0.1 --port $Port --workers 1
