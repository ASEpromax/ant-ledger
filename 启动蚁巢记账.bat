@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 蚁巢工坊记账 - 本地服务运行中

echo ========================================================
echo   蚁巢工坊记账 (电脑 + 手机局域网双端可用)
echo ========================================================
echo.
echo [1/2] 正在启动本地服务 (端口 8765)...
echo       电脑访问: http://127.0.0.1:8765
echo       手机访问: 打开网页后点击左侧「手机扫码访问」即可扫码直连
echo.
echo       提示: 保持此黑色窗口开启即可使用；关闭此窗口即停止服务。
echo ========================================================
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:8765"
if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" -m uvicorn app.main:app --host 0.0.0.0 --port 8765
) else (
    uv run uvicorn app.main:app --host 0.0.0.0 --port 8765
)
pause
