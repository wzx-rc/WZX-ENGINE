# Test d'incrustation du rendu natif : compile EmbedTest.exe, prépare une copie du runtime Electron de l'app installée
# avec l'app de test, lance les deux modes (child, under) et écrit captures + rapports dans $Out.
param(
  [string]$AppDir = "C:\Users\wzx\Dropbox\WZX\WORKS\TOOLS RD\VIEWPORT3D\PlasmaOrksBuilder\app-v6",
  [string]$Out = "$env:TEMP\plasma_embed_test"
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
cmd /c "`"$here\build.bat`"" | Write-Host
if (-not (Test-Path "$here\EmbedTest.exe")) { throw "EmbedTest.exe non compilé" }
$rt = "$env:TEMP\plasma_embed_runtime"
if (-not (Test-Path $rt)) {
  robocopy $AppDir $rt /E /XD "$AppDir\resources\app" /NFL /NDL /NJH /NJS | Out-Null
}
Remove-Item -Recurse -Force "$rt\resources\app" -ErrorAction SilentlyContinue
Copy-Item -Recurse "$here\app" "$rt\resources\app"
$exe = Get-ChildItem $rt -Filter *.exe | Where-Object { $_.Name -notmatch 'crashpad|squirrel' } | Select-Object -First 1
New-Item -ItemType Directory -Force $Out | Out-Null
$env:EMBED_EXE = "$here\EmbedTest.exe"
$env:EMBED_OUT = $Out
foreach ($m in @('child', 'under')) {
  $env:EMBED_MODE = $m
  $p = Start-Process -FilePath $exe.FullName -PassThru
  if (-not $p.WaitForExit(40000)) { $p.Kill(); Write-Host "timeout $m" }
}
Get-ChildItem $Out | Format-Table Name, Length
