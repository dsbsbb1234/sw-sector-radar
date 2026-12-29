# 注册 Windows 计划任务：每个工作日 16:15 自动盘后更新申万行业技术分析看板
$TaskName = "SW_Sector_Radar_Daily_Update"
$WorkDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Py = "C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
if (-not (Test-Path $Py)) { $Py = "python" }
$Script = Join-Path $WorkDir "src\build_snapshot.py"

$Action = New-ScheduledTaskAction -Execute $Py -Argument "`"$Script`"" -WorkingDirectory $WorkDir
$Trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At 4:15PM
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Write-Host "已成功注册每日定时更新任务: $TaskName（工作日 16:15 自动执行）" -ForegroundColor Green
