# Earthpuls Android app

A small native Android app (no extra libraries, ~53 KB) that opens
https://earthpuls.simpexmedia.co in a hardened WebView. The app shows whatever
is live on the website, so website updates reach the app without a new APK.

What the app adds on top of the website:

- PDF picking for "PDF to MCQ" (phone file picker).
- DOCX export saved to the phone's Downloads folder, with an "Open" button.
- Copy button routed to the phone clipboard.
- Offline screen with "Try again", back button goes back a page.
- Login stays saved between launches.

Security: only earthpuls.simpexmedia.co opens inside the app (all other links
open in the phone's browser), HTTPS only, bad certificates are refused, no
access to files on the phone except the one the user picks, Safe Browsing on,
no app backup, the native copy/save functions only answer the Earthpuls site.

Runs on Android 5.0 (API 21) and newer, phones and tablets, every CPU type.

## Build

Needs a JDK (17+) and the Android SDK (build-tools 36.0.0, platform android-36).

1. Put the signing key in `android-app/signing/`:
   `earthpuls-release.jks` and `keystore-password.txt` (alias `earthpuls`).
   These are NOT in git. Use the same key for every update, otherwise phones
   refuse to install the update over the old app.
2. Run: `powershell -ExecutionPolicy Bypass -File android-app/build.ps1`
3. Output: `android-app/Earthpuls-v1.0.apk`

To release an update, raise `$versionCode` (and `$versionName`) in `build.ps1`.
