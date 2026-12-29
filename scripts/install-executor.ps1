[CmdletBinding()]
param([switch]$Remove)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$taskName='ProjectContext-Executor-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if($Remove){
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    return
}
if(!(Test-Path -LiteralPath (Join-Path $root '.local-runtime/current.json'))){throw 'Run npm run upgrade:local first.'}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$node=(Get-Command node.exe).Source
$script=Join-Path $root 'scripts/executor-guard.mjs'
$launcher=Join-Path $PSScriptRoot 'start-executor.js'
$hostPath=Join-Path $env:SystemRoot 'System32\wscript.exe'
$action=New-ScheduledTaskAction -Execute $hostPath -WorkingDirectory $root -Argument ('//B //NoLogo "{0}" "{1}" "{2}"' -f $launcher,$node,$script)
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $identity
$principal=New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName,State
