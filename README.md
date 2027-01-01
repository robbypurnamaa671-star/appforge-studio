# AppForge Studio

Turns GitHub repositories with ready-made mobile apps into customized, signed APK and AAB files with real screenshots, from one local dashboard. Runs on Windows 10 and 11. Android Studio is not needed.

## Start

1. Install Node.js 22.13 or newer: `winget install OpenJS.NodeJS.LTS`
2. Extract this folder somewhere permanent and double-click `start.bat`. Nothing has to be compiled or installed first.
3. The dashboard opens at http://localhost:3000. Open **System Check** and install what is missing.

To use another port: `set PORT=3100` and then `start.bat`.

## Android tools (once per computer)

```bat
winget install Git.Git
winget install EclipseAdoptium.Temurin.21.JDK
```

Older projects may also need `EclipseAdoptium.Temurin.17.JDK`. Install both; AppForge picks the right one per project.

Download **Command line tools only** from https://developer.android.com/studio#command-line-tools-only and extract it so that `C:\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat` exists. Then:

```bat
cd /d C:\Android\Sdk\cmdline-tools\latest\bin
sdkmanager --licenses
sdkmanager "platform-tools" "build-tools;35.0.0" "platforms;android-35" "emulator" "system-images;android-35;google_apis;x86_64"
```

For the emulator, turn on **Windows Hypervisor Platform** in Windows Features and virtualization in the BIOS. Then press **Create emulator device** on the System Check page.

Turning on Windows long paths avoids most path-length errors (administrator PowerShell):

```powershell
Set-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem LongPathsEnabled 1
```

## First build

Try **one** app first, then batch the rest.

1. **Import Repository**: paste the URL. Private repositories need a GitHub token (Settings).
2. Open the app and set its name, package, version, icon and splash.
3. **Signing**: pick a keystore, or let the first build create one. For an app that is already published, tick "already published" and import its original key.
4. **Repository**: allow its build code to run.
5. **Build application**.

Files land in `%USERPROFILE%\AppForge-Output\<package name>\`. Earlier builds move to `_history` inside that folder.

To get a key file: **Download JKS**, or **Save JKS and passwords to folder**, which also writes `keystore-info.txt` with the alias and passwords (Keystore Manager and each build page). To get that file with every build, turn on **Also write alias and passwords there** in Settings. It is readable text: never share or commit it.

**Back up every keystore** (Keystore Manager → Encrypted backup). Without its key, a published app can't be updated.

## Supported projects

| Project | Needs in the repository |
| --- | --- |
| Capacitor (Ionic, React, Vite, Next.js static export) | `capacitor.config.*`; `android/` or `@capacitor/android` |
| Native Android, Kotlin or Java | Gradle wrapper, including `gradle-wrapper.jar` |
| React Native, prebuilt Expo | `android/` |
| Flutter | `android/`; Flutter SDK on this computer |

Anything else is imported and shown with the reason it can't be built.

## How it works

- The imported repository is never edited. Each build gets a fresh local clone in the workspace, removed afterwards.
- Package name and version are set on the Android plugin's own model just before it creates its variants, so Groovy, Kotlin DSL, version catalogs, flavors and suffixes all work. Manifest authorities, custom permissions, URL schemes and Capacitor config follow. Source packages stay unless you turn on "Rename source package".
- Gradle signs with a throwaway debug key. AppForge re-signs both files with your key afterwards, so project code never receives a keystore password.
- A build counts as successful only after package, version, structure, signature and certificate were read back from the finished APK and AAB.
- Screenshots are framebuffer captures of the running app. Blank and duplicate screens are rejected. If fewer than four are found, the build is marked "screenshots missing" and you can add them by hand in Screenshot Gallery.

## Security

- The server listens on 127.0.0.1 only and checks host, origin and a per-run session cookie.
- Passwords and the GitHub token are AES-256-GCM encrypted. On Windows the key is protected by your Windows account (DPAPI).
- **It is not a sandbox.** Gradle and npm run the repository's code as your Windows user, so malicious code could read your files. Each repository needs your permission first, and package install scripts are off by default.
- `app-release.jks` is copied into each output folder. Turn that off in Settings if you share those folders. ZIP exports never include it.

## Limits

- Apps behind a login, or drawn on one canvas (many Flutter games), usually need scenario steps or manual capture.
- Apps with ARM-only native libraries can't run on an x86 emulator.
- Firebase apps need a `google-services.json` that lists the new package name (Advanced tab).
- Passing every check doesn't mean Google Play will accept the app. Its policies include rules against repetitive content, and you need the right to republish each repository's code.

## Development

```
npm install
npm run typecheck
npm test            unit tests (Linux or macOS; two of them use sh)
npm run test:e2e    full pipeline (Linux: aapt, apksigner, dalvik-exchange, libandroid-23-java, gradle, zip)
npm run build       rebuilds dist/
```

The end-to-end test uses real Git, npm, Vite, Capacitor CLI, Gradle wrapper, aapt2, keytool, apksigner and jarsigner. The Android Gradle Plugin and the emulator are replaced by the test doubles in `tests/fixtures`.

Data lives in `%LOCALAPPDATA%\AppForge`. Set `APPFORGE_DATA` to move it.
