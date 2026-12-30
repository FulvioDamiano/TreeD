# Compila l'APK di debug e (se c'è un telefono collegato) lo installa e avvia.
# Uso:  powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1
$ErrorActionPreference = 'Stop'
$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
$jdk = Get-ChildItem 'C:\Program Files\Eclipse Adoptium' -Directory | Where-Object Name -like 'jdk-21*' | Select-Object -First 1
$env:JAVA_HOME = $jdk.FullName
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$adb = "$env:ANDROID_HOME\platform-tools\adb.exe"
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
npx vite build
if ($LASTEXITCODE) { exit 1 }
npx cap sync android
Push-Location android
.\gradlew.bat assembleDebug --console=plain -q
$code = $LASTEXITCODE
Pop-Location
if ($code) { exit 1 }
$apk = "$root\android\app\build\outputs\apk\debug\app-debug.apk"
Write-Host "APK: $apk"
if ((& $adb devices) -match "`tdevice") {
  & $adb install -r $apk
  & $adb shell am force-stop com.treed.app
  & $adb shell am start -n com.treed.app/.MainActivity | Out-Null
}
