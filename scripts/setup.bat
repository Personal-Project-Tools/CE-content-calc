@echo off
setlocal EnableExtensions

for %%I in ("%~dp0..") do set "REPO_DIR=%%~fI"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"
set "CONFIG_DIR=%REPO_DIR%\config"
set "EXT_DIR=%REPO_DIR%\extension"
set "EXT_CONFIG_JUNCTION=%EXT_DIR%\config"

rem 1) Remove legacy Downloads\CE-Reports junction if it still points to old data\raw_file
for /f "usebackq delims=" %%D in (`powershell -NoProfile -Command "(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path" 2^>nul`) do (
    set "DOWNLOADS_DIR=%%D"
)
if not defined DOWNLOADS_DIR set "DOWNLOADS_DIR=%USERPROFILE%\Downloads"
set "LEGACY_JUNCTION=%DOWNLOADS_DIR%\CE-Reports"

if exist "%LEGACY_JUNCTION%" (
    powershell -NoProfile -Command "$p = $env:LEGACY_JUNCTION; $item = Get-Item -LiteralPath $p -Force; if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { [IO.Directory]::Delete($item.FullName); Write-Host ('[OK] Removed legacy Downloads junction: ' + $p) }"
)

rem 2) Link extension\config -> config\ so the extension reads sheet.yaml & service account
if exist "%EXT_CONFIG_JUNCTION%" (
    powershell -NoProfile -Command "$p = $env:EXT_CONFIG_JUNCTION; $item = Get-Item -LiteralPath $p -Force; if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { [IO.Directory]::Delete($item.FullName); exit 0 }; Remove-Item -LiteralPath $p -Recurse -Force; exit 0"
)

mklink /J "%EXT_CONFIG_JUNCTION%" "%CONFIG_DIR%"
if errorlevel 1 (
    echo [ERROR] Failed to create extension config junction.
    exit /b 1
)
echo [OK] Config junction created: "%EXT_CONFIG_JUNCTION%" -^> "%CONFIG_DIR%"

rem 3) Register Chrome/Edge Native Messaging Host for auto-calculation & raw cleanup
set "EXT_ID_ARG=%~1"
set "NATIVE_MANIFEST=%CONFIG_DIR%\native_host_manifest.json"
set "NATIVE_BAT=%REPO_DIR%\scripts\native_host.bat"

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
  "if ($ids.Count -eq 0) { Write-Host '[WARN] Skipped Native Messaging registration. Load the extension in Chrome first, then re-run scripts\setup.bat.'; exit 0 };" ^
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
