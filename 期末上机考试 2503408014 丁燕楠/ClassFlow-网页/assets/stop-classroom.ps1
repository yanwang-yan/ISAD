# 仅结束本目录（lan-classroom）启动的旧 ClassFlow 服务进程，不影响其他 node 程序
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$target = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\server.js'))
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object {
  $cmd = [string]$_.CommandLine
  $exe = [string]$_.ExecutablePath
  $ours = ($cmd.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or
          ($exe.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or
          (($cmd -like '*server.js*') -and ($cmd -like '*lan-classroom*'))
  if ($ours) { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
