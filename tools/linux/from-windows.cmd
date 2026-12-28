@echo off
rem Copies the setup file next to this one to your server and starts it there. Windows brings ssh and scp along.
rem To restore a backup, drag it onto this file.
setlocal
title CaelisLux server
set "BACKUP=%~1"
set "NAME=%~nx1"
cd /d "%~dp0"
set "FILE=CaelisLux-@VERSION@-Server-Setup.sh"
if not exist "%FILE%" echo Put this file into the same folder as %FILE% first.& goto end
if not defined BACKUP echo This sets up a CaelisLux server on your Proxmox, Debian or Ubuntu machine.& goto ask
if /i not "%~x1"==".caelisbackup" echo Only a backup can be dragged onto this. Its name ends with .caelisbackup& goto end
if not "%NAME%"=="%NAME:'=%" echo There is a ' in the name of your backup. Rename it first.& goto end
echo This restores your CaelisLux server from that backup, on your Proxmox, Debian or Ubuntu machine.
:ask
echo.
set "HOST="
set /p "HOST=Its address in your home network, such as 192.168.1.50: "
if defined HOST set "HOST=%HOST: =%"
if not defined HOST goto end
set "WHO=root"
set /p "WHO=Your user name there (just Enter for root): "
set "RUN=bash"
if /i not "%WHO%"=="root" set "RUN=sudo bash"
echo.
echo You are asked for the password of %WHO% twice. You don't see it while you type.
echo.
if defined BACKUP goto restore
scp "%FILE%" "%WHO%@%HOST%:%FILE%"
if errorlevel 1 goto failed
ssh -t "%WHO%@%HOST%" "%RUN% ./%FILE% --from-windows"
rem With 10, the setup says that it has made a backup.
if not "%errorlevel%"=="10" goto end
set "PLACE=%USERPROFILE%\Downloads"
if not exist "%PLACE%\*" set "PLACE=%~dp0."
echo.
echo The backup comes to this PC now. You are asked for the password of %WHO% once more.
echo.
scp "%WHO%@%HOST%:caelislux-backup/*.caelisbackup" "%PLACE%"
if errorlevel 1 echo.& echo That didn't work. The backup is still on your server, in the folder caelislux-backup.& goto end
echo.
echo Your backup is in %PLACE%
echo Keep a copy in another place too, such as a USB stick.
goto end
:restore
scp "%FILE%" "%BACKUP%" "%WHO%@%HOST%:"
if errorlevel 1 goto failed
ssh -t "%WHO%@%HOST%" "%RUN% ./%FILE% --from-windows --restore './%NAME%'"
goto end
:failed
echo.
echo That didn't work. Check the address, the user name and the password.
:end
echo.
pause
