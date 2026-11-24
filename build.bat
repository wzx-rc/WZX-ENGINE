@echo off
rem Builds the vp3d module (static lib), its shaders and the Viewport3D demo app.
rem The C++ runtime is linked statically (/MT): an exported game needs no Visual C++ redistributable.
rem Usage: build.bat [debug]
setlocal
cd /d "%~dp0"

if defined VCToolsInstallDir goto :havevc
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath > "%TEMP%\vp3d_vsdir.txt"
set /p VSDIR=<"%TEMP%\vp3d_vsdir.txt"
if not exist "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" (
    echo Visual Studio C++ build tools not found.
    exit /b 1
)
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul
:havevc

set "CFG=/O2 /DNDEBUG /MT"
if /i "%1"=="debug" set "CFG=/Od /Zi /MTd /D_DEBUG"

set "OUT=build\bin"
if defined VP3D_OUT set "OUT=%VP3D_OUT%"
if not exist "%OUT%\shaders" mkdir "%OUT%\shaders"
if not exist build\obj\vp3d mkdir build\obj\vp3d
if not exist build\obj\app mkdir build\obj\app
if not exist build\lib mkdir build\lib

echo [1/5] Shaders
set "DXC=%WindowsSdkVerBinPath%x64\dxc.exe"
for %%S in (PathTrace Denoise Tonemap DDGIUpdate DDGIRaster DDGIBlend GIShade GIFade PostFX RCVisibility RCTrace RCGather RCSProbes RCSTrace RCSProbeSH RCSGather SunShadowTrace SunShadowFilter ReflectTrace ReflectFilter SRCClear SRCInsert SRCAlloc SRCCount SRCTrace SRCMerge SRCIrradiance SRCFilter SRCGather ResolveTM OidnPack DlssPack) do (
    "%DXC%" -nologo -T cs_6_5 -E main -HV 2021 -O3 -I src\vp3d\shaders src\vp3d\shaders\%%S.hlsl -Fo "%OUT%\shaders\%%S.cso" || exit /b 1
)
rem screen-space ambient occlusion of the raster viewport (depth multisampled or not) and its blur
"%DXC%" -nologo -T cs_6_5 -E main -HV 2021 -O3 -I src\vp3d\shaders src\vp3d\shaders\SSAO.hlsl -Fo "%OUT%\shaders\SSAO.cso" || exit /b 1
"%DXC%" -nologo -T cs_6_5 -E main -HV 2021 -O3 -DSSAO_MS -I src\vp3d\shaders src\vp3d\shaders\SSAO.hlsl -Fo "%OUT%\shaders\SSAO_MS.cso" || exit /b 1
"%DXC%" -nologo -T cs_6_5 -E main -HV 2021 -O3 -DSSAO_BLUR -I src\vp3d\shaders src\vp3d\shaders\SSAO.hlsl -Fo "%OUT%\shaders\SSAOBlur.cso" || exit /b 1
for %%E in (VSMain VSWire VSShadow VSBackground VSProbe) do (
    "%DXC%" -nologo -T vs_6_0 -E %%E -HV 2021 -O3 -DVP3D_DDGI_PROBES -I src\vp3d\shaders src\vp3d\shaders\Raster.hlsl -Fo "%OUT%\shaders\Raster_%%E.cso" || exit /b 1
)
for %%E in (PSMain PSGhost PSId PSSelect PSWire PSBackground PSProbe PSProbeBackground) do (
    "%DXC%" -nologo -T ps_6_5 -E %%E -HV 2021 -O3 -DVP3D_DDGI_PROBES -DVP3D_RT_SHADOWS -I src\vp3d\shaders src\vp3d\shaders\Raster.hlsl -Fo "%OUT%\shaders\Raster_%%E.cso" || exit /b 1
)
rem editor ground grid of the raster viewport
"%DXC%" -nologo -T vs_6_0 -E VSGrid -HV 2021 -O3 src\vp3d\shaders\EditorGrid.hlsl -Fo "%OUT%\shaders\EditorGrid_VSGrid.cso" || exit /b 1
"%DXC%" -nologo -T ps_6_0 -E PSGrid -HV 2021 -O3 src\vp3d\shaders\EditorGrid.hlsl -Fo "%OUT%\shaders\EditorGrid_PSGrid.cso" || exit /b 1
if exist assets xcopy /E /I /Y /Q assets "%OUT%\assets" >nul
rem Intel Open Image Denoise (Apache 2.0): prebuilt DLLs fetched once into third_party\oidn (git-ignored), copied next to
rem the editor, which loads them at run time (src\vp3d\Oidn.cpp). Without them (no network) the build goes on and the
rem OIDN denoiser is greyed out in the Render tab.
if not exist third_party\oidn\bin\OpenImageDenoise.dll powershell -NoProfile -ExecutionPolicy Bypass -File tools\fetch_oidn.ps1
if exist third_party\oidn\bin\OpenImageDenoise.dll xcopy /Y /Q /D third_party\oidn\bin\*.dll "%OUT%\" >nul
rem NVIDIA DLSS Ray Reconstruction (NGX, DLSS SDK, NVIDIA RTX SDKs license): headers, static library and
rem nvngx_dlssd.dll fetched once into third_party\dlss (git-ignored). Found: the editor is built with DLSS (WZX_DLSS)
rem and the DLL copied next to it; not found (no network) or debug build: built without, the option greyed out.
set "DLSSDEF="
set "DLSSLIB="
if not exist third_party\dlss\lib\nvsdk_ngx_s.lib powershell -NoProfile -ExecutionPolicy Bypass -File tools\fetch_dlss.ps1
if /i not "%1"=="debug" if exist third_party\dlss\lib\nvsdk_ngx_s.lib set "DLSSDEF=/DWZX_DLSS /Ithird_party\dlss\include"
if defined DLSSDEF set "DLSSLIB=third_party\dlss\lib\nvsdk_ngx_s.lib advapi32.lib"
if defined DLSSDEF xcopy /Y /Q /D third_party\dlss\bin\nvngx_dlssd.dll "%OUT%\" >nul

set "CFLAGS=/nologo /std:c++17 /EHsc /W3 /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN /DIMGUI_DEFINE_MATH_OPERATORS %CFG% /Isrc /Ithird_party\imgui"

rem stale objects of deleted sources would be linked by the wildcards below
del /q build\obj\vp3d\*.obj build\obj\app\*.obj 2>nul

echo [2/5] vp3d module
cl %CFLAGS% %DLSSDEF% /c src\vp3d\*.cpp /Fo:build\obj\vp3d\ || exit /b 1
lib /nologo /OUT:build\lib\vp3d.lib build\obj\vp3d\*.obj || exit /b 1

echo [3/5] Dear ImGui (third_party\imgui, built once)
rem IMGUI_ENABLE_TEST_ENGINE: the item hooks the editor self-test uses to find and click the widgets (SelfTest.cpp);
rem they cost nothing until the self-test turns them on
if not exist build\obj\imgui mkdir build\obj\imgui
if not exist build\lib\imgui_te_mt.lib (
    del /q build\obj\imgui\*.obj 2>nul
    cl %CFLAGS% /DIMGUI_ENABLE_TEST_ENGINE /c third_party\imgui\imgui*.cpp third_party\imgui\backends\imgui_impl_win32.cpp third_party\imgui\backends\imgui_impl_dx12.cpp /Fo:build\obj\imgui\ || exit /b 1
    lib /nologo /OUT:build\lib\imgui_te_mt.lib build\obj\imgui\*.obj || exit /b 1
)

echo [4/5] Game layer (node graph, Play, builds)
if not exist build\obj\game mkdir build\obj\game
del /q build\obj\game\*.obj 2>nul
cl %CFLAGS% /c src\game\*.cpp /Fo:build\obj\game\ || exit /b 1

echo [5/5] WZX Engine editor
cl %CFLAGS% /Isrc\app\atelier /c src\app\*.cpp src\app\atelier\*.cpp /Fo:build\obj\app\ || exit /b 1
rc /nologo /fo build\obj\app\wzx.res src\app\res\wzx.rc || exit /b 1
link /nologo /OUT:%OUT%\Viewport3D.exe build\obj\app\*.obj build\obj\app\wzx.res build\obj\game\*.obj build\lib\vp3d.lib build\lib\imgui_te_mt.lib %DLSSLIB% ws2_32.lib d3d12.lib dxgi.lib d3dcompiler.lib windowscodecs.lib user32.lib gdi32.lib ole32.lib shell32.lib shcore.lib comdlg32.lib dwmapi.lib /SUBSYSTEM:WINDOWS || exit /b 1

echo [6/6] BrickIt (native brick builder, same renderer and theme)
if not exist build\obj\brickit mkdir build\obj\brickit
del /q build\obj\brickit\*.obj 2>nul
cl %CFLAGS% /c src\brickit\*.cpp src\app\ImGuiLayer.cpp src\app\Theme.cpp src\app\Content.cpp /Fo:build\obj\brickit\ || exit /b 1
link /nologo /OUT:%OUT%\BrickIt.exe build\obj\brickit\*.obj build\obj\app\wzx.res build\lib\vp3d.lib build\lib\imgui_te_mt.lib %DLSSLIB% d3d12.lib dxgi.lib d3dcompiler.lib windowscodecs.lib user32.lib gdi32.lib ole32.lib shell32.lib shcore.lib comdlg32.lib dwmapi.lib /SUBSYSTEM:WINDOWS || exit /b 1
rem Technic packs of the web builder (geometry, read as they are)
if not exist "%OUT%\assets\brickit\technic" mkdir "%OUT%\assets\brickit\technic"
xcopy /Y /Q /D docs\brickit\web\technic\g*.wasm "%OUT%\assets\brickit\technic\" >nul
xcopy /Y /Q /D docs\brickit\web\technic\index.json "%OUT%\assets\brickit\technic\" >nul
rem the whole LDraw library when it was built (tools/brickit/build_full.mjs into build\full, not in git)
if exist build\full\index.json (
    if not exist "%OUT%\assets\brickit\full" mkdir "%OUT%\assets\brickit\full"
    xcopy /Y /Q /D build\full\index.json "%OUT%\assets\brickit\full\" >nul
    xcopy /Y /Q /D build\full\f*.bin "%OUT%\assets\brickit\full\" >nul
    if exist build\full\thumbs.pack xcopy /Y /Q /D build\full\thumbs.pack "%OUT%\assets\brickit\full\" >nul
)

rem Radiance Cascades viewer (src\rcviewer, branch claude/project-thread-0x1y2n)
if not exist build\obj\rcviewer mkdir build\obj\rcviewer
del /q build\obj\rcviewer\*.obj 2>nul
cl %CFLAGS% /c src\rcviewer\*.cpp src\brickit\ImGuiHooks.cpp src\app\ImGuiLayer.cpp src\app\Theme.cpp src\app\Content.cpp /Fo:build\obj\rcviewer\ || exit /b 1
link /nologo /OUT:%OUT%\RCViewer.exe build\obj\rcviewer\*.obj build\obj\app\wzx.res build\lib\vp3d.lib build\lib\imgui_te_mt.lib %DLSSLIB% d3d12.lib dxgi.lib d3dcompiler.lib windowscodecs.lib user32.lib gdi32.lib ole32.lib shell32.lib shcore.lib comdlg32.lib dwmapi.lib /SUBSYSTEM:WINDOWS || exit /b 1

echo Build OK: %OUT%\Viewport3D.exe %OUT%\BrickIt.exe %OUT%\RCViewer.exe
