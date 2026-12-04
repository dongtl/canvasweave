$ErrorActionPreference='Stop'
$taskSource=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
# All three services run in visible terminals that the operator can close.
foreach ($service in @('api','agent','frontend')) {
    $taskScriptPath=Join-Path $taskSource "$service/scripts/start-local.ps1"
    if (-not (Test-Path -LiteralPath $taskScriptPath)) { throw "Missing service launcher: $service" }
    Start-Process powershell.exe -WindowStyle Normal -ArgumentList @('-NoExit','-File',('"'+$taskScriptPath+'"'))
}
