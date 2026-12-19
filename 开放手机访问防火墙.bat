@echo off
chcp 65001 >nul
echo 正在为「蚁巢工坊记账」放行局域网入站端口 8765 (仅限专用/局域网)...
netsh advfirewall firewall delete rule name="AntLedger 8765" >nul 2>&1
netsh advfirewall firewall add rule name="AntLedger 8765" dir=in action=allow protocol=TCP localport=8765 profile=private,domain
if %errorlevel% equ 0 (
    echo.
    echo [成功] 已放行 8765 端口！现在同一 Wi-Fi 下的手机即可扫码访问。
) else (
    echo.
    echo [提示] 权限不足：请右键点击本文件，选择「以管理员身份运行」。
)
echo.
pause
