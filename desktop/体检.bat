@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
for /f "delims=" %%i in ('where node 2^>nul') do (
    set "NODE=%%i"
    goto :found
)
if exist "D:\node.exe" (
    set "NODE=D:\node.exe"
    goto :found
)
echo 没找到 node.exe，先装 Node.js 再来。
pause
exit /b 1
:found
echo 正在体检……
"%NODE%" "%~dp0doctor.mjs" --log
echo.
echo 报告：%~dp0自愈报告.html
echo.
pause
