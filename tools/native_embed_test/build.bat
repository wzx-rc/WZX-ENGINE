@echo off
rem Compile EmbedTest.exe (test d'incrustation du rendu natif dans l'app Electron).
setlocal
cd /d "%~dp0"
if defined VCToolsInstallDir goto :havevc
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul
:havevc
cl /nologo /std:c++17 /EHsc /O2 /MT /DUNICODE /D_UNICODE /DNOMINMAX EmbedTest.cpp /Fe:EmbedTest.exe /link d3d11.lib dxgi.lib user32.lib shell32.lib /SUBSYSTEM:WINDOWS || exit /b 1
echo Build OK: EmbedTest.exe
