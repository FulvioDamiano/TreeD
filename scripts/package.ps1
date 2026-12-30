# Prepara la cartella "condividi" con l'APK Android e la web app (iPhone) da dare agli amici.
# Uso:  powershell -ExecutionPolicy Bypass -File scripts\package.ps1 [-Install]
#   -Install  installa anche l'APK sul telefono collegato (senza aprire l'app)
param([switch]$Install)
$ErrorActionPreference = 'Stop'
$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
$jdk = Get-ChildItem 'C:\Program Files\Eclipse Adoptium' -Directory | Where-Object Name -like 'jdk-21*' | Select-Object -First 1
$env:JAVA_HOME = $jdk.FullName
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version

npx vite build
if ($LASTEXITCODE) { exit 1 }
npx cap sync android
Push-Location android
.\gradlew.bat assembleDebug --console=plain -q
$code = $LASTEXITCODE
Pop-Location
if ($code) { exit 1 }

$out = Join-Path $root 'condividi'
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory $out | Out-Null
Copy-Item "$root\android\app\build\outputs\apk\debug\app-debug.apk" "$out\TreeD-$version.apk"
Copy-Item "$root\dist" "$out\webapp" -Recurse
Copy-Item "$root\scripts\share\*.txt" $out
Compress-Archive -Path "$out\webapp\*" -DestinationPath "$out\TreeD-webapp-$version.zip"
Write-Host "Pronto: $out"
Get-ChildItem $out | Format-Table Name, Length

if ($Install) {
  $adb = "$env:ANDROID_HOME\platform-tools\adb.exe"
  if ((& $adb devices) -match "`tdevice") { & $adb install -r "$out\TreeD-$version.apk" }
}
