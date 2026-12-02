@echo off
setlocal EnableExtensions

for %%I in ("%~dp0..") do set "REPO_DIR=%%~fI"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"
set "REPORTS_DIR=%REPO_DIR%\data\raw_file"

if not exist "%REPORTS_DIR%" (
    mkdir "%REPORTS_DIR%"
)
if not exist "%REPORTS_DIR%\Daily" (
    mkdir "%REPORTS_DIR%\Daily"
)
if not exist "%REPORTS_DIR%\Monthly" (
    mkdir "%REPORTS_DIR%\Monthly"
)

for /f "usebackq delims=" %%D in (`powershell -NoProfile -Command "(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path" 2^>nul`) do (
    set "DOWNLOADS_DIR=%%D"
)

if not defined DOWNLOADS_DIR (
    set "DOWNLOADS_DIR=%USERPROFILE%\Downloads"
)

if not exist "%DOWNLOADS_DIR%" (
    echo [ERROR] Downloads directory not found: "%DOWNLOADS_DIR%"
    exit /b 1
)

set "JUNCTION_PATH=%DOWNLOADS_DIR%\CE-Reports"

if exist "%JUNCTION_PATH%" (
    rem Handle existing junction/reparse point or auto-created regular Downloads\CE-Reports directory
    powershell -NoProfile -Command "$src = $env:JUNCTION_PATH; $dst = $env:REPORTS_DIR; $item = Get-Item -LiteralPath $src -Force; if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { [IO.Directory]::Delete($item.FullName); exit 0 }; if (-not $item.PSIsContainer) { Write-Error 'Existing path is a file, not a directory.'; exit 2 }; $children = Get-ChildItem -LiteralPath $src -Force; if ($children) { Write-Host ('[INFO] Migrating existing files from ' + $src + ' to ' + $dst + '...'); foreach ($c in $children) { Copy-Item -LiteralPath $c.FullName -Destination $dst -Recurse -Force } }; Remove-Item -LiteralPath $src -Recurse -Force; exit 0"
    if errorlevel 1 (
        echo [ERROR] Failed to prepare "%JUNCTION_PATH%" for junction creation.
        exit /b 1
    )
)

mklink /J "%JUNCTION_PATH%" "%REPORTS_DIR%"
if errorlevel 1 (
    echo [ERROR] Failed to create directory junction.
    exit /b 1
)

echo [OK] Junction created: "%JUNCTION_PATH%" -^> "%REPORTS_DIR%"

set "CONFIG_DIR=%REPO_DIR%\config"
set "EXT_CONFIG_JUNCTION=%REPO_DIR%\extension\config"

if exist "%EXT_CONFIG_JUNCTION%" (
    powershell -NoProfile -Command "$p = $env:EXT_CONFIG_JUNCTION; $item = Get-Item -LiteralPath $p -Force; if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { [IO.Directory]::Delete($item.FullName); exit 0 }; Remove-Item -LiteralPath $p -Recurse -Force; exit 0"
)

mklink /J "%EXT_CONFIG_JUNCTION%" "%CONFIG_DIR%"
if errorlevel 1 (
    echo [ERROR] Failed to create extension config junction.
    exit /b 1
)

echo [OK] Junction created: "%EXT_CONFIG_JUNCTION%" -^> "%CONFIG_DIR%"

rem --- Register Chrome/Edge Native Messaging Host for auto-calculation & raw cleanup ---
set "EXT_ID_ARG=%~1"
set "NATIVE_MANIFEST=%CONFIG_DIR%\native_host_manifest.json"
set "NATIVE_BAT=%REPO_DIR%\scripts\native_host.bat"
set "EXT_DIR=%REPO_DIR%\extension"

powershell -NoProfile -Command ^
  "$extDir = [IO.Path]::GetFullPath($env:EXT_DIR).TrimEnd('\').ToLowerInvariant();" ^
  "$ids = New-Object System.Collections.Generic.HashSet[string];" ^
  "if ($env:EXT_ID_ARG -and $env:EXT_ID_ARG.Trim().Length -eq 32) { [void]$ids.Add($env:EXT_ID_ARG.Trim().ToLowerInvariant()) };" ^
  "$roots = @((Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'), (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data'));" ^
  "foreach ($root in $roots) {" ^
  "  if (-not (Test-Path $root)) { continue };" ^
  "  Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue | ForEach-Object {" ^
  "    foreach ($pf in @('Secure Preferences', 'Preferences')) {" ^
  "      $p = Join-Path $_.FullName $pf;" ^
  "      if (-not (Test-Path $p)) { continue };" ^
  "      try {" ^
  "        $json = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json;" ^
  "        $settings = $json.extensions.settings;" ^
  "        if ($null -eq $settings) { continue };" ^
  "        foreach ($prop in $settings.PSObject.Properties) {" ^
  "          $ep = $prop.Value.path;" ^
  "          if ($ep) {" ^
  "            $norm = [IO.Path]::GetFullPath($ep).TrimEnd('\').ToLowerInvariant();" ^
  "            if ($norm -eq $extDir) { [void]$ids.Add($prop.Name.ToLowerInvariant()) }" ^
  "          }" ^
  "        }" ^
  "      } catch {}" ^
  "    }" ^
  "  }" ^
  "};" ^
  "if ($ids.Count -eq 0) {" ^
  "  Write-Host '[INFO] Could not auto-detect Chrome Extension ID.';" ^
  "  $manual = Read-Host 'Paste your Extension ID from chrome://extensions (32 chars, or press Enter to skip)';" ^
  "  if ($manual -and $manual.Trim().Length -eq 32) { [void]$ids.Add($manual.Trim().ToLowerInvariant()) }" ^
  "};" ^
  "if ($ids.Count -eq 0) { Write-Host '[WARN] Skipped Native Messaging registration. Load the extension in Chrome first, then re-run this script.'; exit 0 };" ^
  "$origins = @($ids | ForEach-Object { 'chrome-extension://' + $_ + '/' });" ^
  "$manifest = [ordered]@{ name = 'com.ce_content_calc.host'; description = 'CE Content Calc Auto-Calculator & Raw Cleanup Host'; path = $env:NATIVE_BAT; type = 'stdio'; allowed_origins = $origins };" ^
  "$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $env:NATIVE_MANIFEST -Encoding UTF8;" ^
  "Write-Host ('[OK] Native host manifest written: ' + $env:NATIVE_MANIFEST + ' (IDs: ' + ($ids -join ', ') + ')')"

if exist "%NATIVE_MANIFEST%" (
    reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ce_content_calc.host" /ve /t REG_SZ /d "%NATIVE_MANIFEST%" /f >nul
    reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.ce_content_calc.host" /ve /t REG_SZ /d "%NATIVE_MANIFEST%" /f >nul
    echo [OK] Native Messaging host registered in HKCU for Chrome ^& Edge.
)

endlocal
