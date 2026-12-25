@echo off
setlocal
cd /d "%~dp0"
set "NODE_EXE=%~dp0server\node\node.exe"
if exist "%NODE_EXE%" goto run
where node >nul 2>nul
if not errorlevel 1 (
  set "NODE_EXE=node"
  goto run
)
echo [ClassFlow] 未找到 Node.js，请保留 server\node 目录，或安装 Node.js 18+
pause
exit /b 1
:run
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0assets\stop-classroom.ps1" >nul 2>nul
echo 正在启动 ClassFlow 局域网课堂服务...
echo 请保持本窗口开启；启动后浏览器会自动打开教师入口页（默认 http://127.0.0.1:8765/index.html）。
echo 学生连苏大独墅湖南区 VPN 后，打开窗口里打印的 VPN/内网地址即可参与，无需安装任何程序。
echo 下课后关闭本窗口或按 Ctrl+C 停止服务。
echo.
"%NODE_EXE%" "%~dp0server.js"
echo.
pause
