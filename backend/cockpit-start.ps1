$ErrorActionPreference='Stop'
$inputData=[Console]::In.ReadToEnd() | ConvertFrom-Json
$running=@(Get-CimInstance Win32_Process | Where-Object {$_.Name -eq 'cockpit-tools.exe'})
if($running.Count -gt 1){throw '多个 Cockpit 进程，无法确定目标'}
$executable=$inputData.executable
if(!$executable -and $running.Count){$executable=$running[0].ExecutablePath}
if(!$executable){
  $uninstallRoots=@('HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/*','HKLM:/Software/Microsoft/Windows/CurrentVersion/Uninstall/*','HKLM:/Software/WOW6432Node/Microsoft/Windows/CurrentVersion/Uninstall/*')
  $registered=@(Get-ItemProperty -Path $uninstallRoots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'Cockpit Tools' -and $_.InstallLocation } | ForEach-Object { Join-Path $_.InstallLocation 'cockpit-tools.exe' })
  $candidates=$registered+@((Join-Path $env:LOCALAPPDATA 'Programs/Cockpit Tools/cockpit-tools.exe'),(Join-Path $env:ProgramFiles 'Cockpit Tools/cockpit-tools.exe'))
  $executable=$candidates | Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1
}
if(!$executable -or !(Test-Path -LiteralPath $executable) -or [IO.Path]::GetFileName($executable) -ne 'cockpit-tools.exe'){throw '请选择 cockpit-tools.exe 路径'}
if($running.Count -and [IO.Path]::GetFullPath($running[0].ExecutablePath) -ne [IO.Path]::GetFullPath($executable)){throw '所选程序与运行的 Cockpit 不一致'}
$port=[int]$inputData.debugPort
if($port -lt 1024 -or $port -gt 65535){throw '调试端口无效'}
if(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue){throw '调试端口被占用，请换一个端口'}
if($running.Count){
 $all=Get-CimInstance Win32_Process
 $descendants=@();$parents=@($running[0].ProcessId)
 for($depth=0;$depth -lt 5;$depth++){$children=@($all | Where-Object {$_.ParentProcessId -in $parents -and $_.Name -in @('msedgewebview2.exe','cockpit-cliproxy.exe')});$descendants+=$children;$parents=@($children.ProcessId);if(!$parents.Count){break}}
 $oldProcess=Get-Process -Id $running[0].ProcessId -ErrorAction SilentlyContinue
 if($oldProcess){
   Stop-Process -InputObject $oldProcess
   if(!$oldProcess.WaitForExit(5000)){throw '旧 Cockpit 进程尚未退出'}
 }
 foreach($child in $descendants){Stop-Process -Id $child.ProcessId -ErrorAction SilentlyContinue}
}
$startInfo=[Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName=$executable
$startInfo.WorkingDirectory=[IO.Path]::GetDirectoryName($executable)
$startInfo.UseShellExecute=$false
$startInfo.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
$startInfo.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']="--remote-debugging-port=$port --remote-debugging-address=127.0.0.1"
$started=[Diagnostics.Process]::Start($startInfo)
@{pid=$started.Id} | ConvertTo-Json -Compress
