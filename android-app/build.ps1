# Builds a signed release APK with the Android SDK build tools only (no Gradle).
# Usage:  powershell -ExecutionPolicy Bypass -File build.ps1
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { "$env:LOCALAPPDATA\Android\Sdk" }
$bt = "$sdk\build-tools\36.0.0"
$jar = "$sdk\platforms\android-36\android.jar"
$versionCode = 1
$versionName = "1.0"

$out = "$root\build"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force "$out\gen", "$out\classes", "$out\dex" | Out-Null

function Invoke-Step($what, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

Invoke-Step "aapt2 compile" { & "$bt\aapt2.exe" compile --dir "$root\res" -o "$out\res.zip" }
Invoke-Step "aapt2 link" {
  & "$bt\aapt2.exe" link -I $jar --manifest "$root\AndroidManifest.xml" `
    --min-sdk-version 21 --target-sdk-version 35 `
    --version-code $versionCode --version-name $versionName `
    --java "$out\gen" -o "$out\unsigned.apk" "$out\res.zip"
}

$sources = @(Get-ChildItem -Recurse "$root\src", "$out\gen" -Filter *.java | ForEach-Object FullName)
Invoke-Step "javac" {
  & javac -nowarn -Xlint:-options --release 8 -encoding UTF-8 -classpath $jar `
    -d "$out\classes" @sources
}

$classes = @(Get-ChildItem -Recurse "$out\classes" -Filter *.class | ForEach-Object FullName)
Invoke-Step "d8" {
  & "$bt\d8.bat" --release --min-api 21 --lib $jar --output "$out\dex" @classes
}

Push-Location "$out\dex"
try { Invoke-Step "add dex" { & "$bt\aapt.exe" add "$out\unsigned.apk" classes.dex | Out-Null } }
finally { Pop-Location }

Invoke-Step "zipalign" { & "$bt\zipalign.exe" -p -f 4 "$out\unsigned.apk" "$out\aligned.apk" }

$ks = "$root\signing\earthpuls-release.jks"
$pw = (Get-Content "$root\signing\keystore-password.txt" -Raw).Trim()
$apk = "$root\Earthpuls-v$versionName.apk"
Invoke-Step "apksigner" {
  & "$bt\apksigner.bat" sign --ks $ks --ks-key-alias earthpuls --ks-pass "pass:$pw" --key-pass "pass:$pw" `
    --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true `
    --out $apk "$out\aligned.apk"
}
Invoke-Step "verify" { & "$bt\apksigner.bat" verify --min-sdk-version 21 $apk }
"Built: $apk  ($([math]::Round((Get-Item $apk).Length / 1KB)) KB)"
