# Desktop runtime (Electron)

Wingman's desktop app runs on the official Electron 44.4.5 Windows x64 release
archive, `electron-v44.4.5-win32-x64.zip`, with its unsigned programs and
libraries (electron.exe, dxcompiler.dll, ffmpeg.dll, vk_swiftshader.dll,
vulkan-1.dll) Authenticode-signed through Azure Artifact Signing by
`scripts/sign-electron.js`. Nothing else in the archive changes. It is not
kept in git. `src/desktop/electron-runtime.json` commits the signed archive's
download address, size and SHA-256, and in `source` the official archive it
was built from, whose SHA-256 matches Electron's official `SHASUMS256.txt`.

Source: https://github.com/electron/electron/releases/tag/v44.4.5
Signed archive: https://github.com/cobysmckinney/EDITH/releases/download/runtime-electron-v<version>-signed-<sha256, 12>/
(the runtime's GitHub Release; https://agent.ascii.computer/content/electron/signed-<sha256, 12>/
keeps the same file for copies up to 6.4)

On the first `npm start desktop` (or `scripts/install-wingman.ps1`), Wingman:

1. uses `vendor/electron/electron-v44.4.5-win32-x64.zip` if it is here (the
   vendored bundle from `npm run release:vendored` puts it here), otherwise
   downloads it from the address in the manifest with the updater's transport
   (curl.exe from System32 on Windows, so the Windows certificate store and
   HTTPS-inspecting networks work), showing progress in the terminal;
2. checks its exact size and SHA-256 against the manifest. A mismatch stops
   the launch; a bad download is deleted;
3. unpacks it with Windows' `tar.exe` (Expand-Archive if tar is unavailable or
   fails) into `Program Files\Wingman\electron` when `install-wingman.ps1` does it (the
   website's `install.ps1` unpacks it there itself), or into
   `%LOCALAPPDATA%\edith-electron` on a first launch without setup or with
   `install-wingman.ps1 -PerUser`, and records the SHA-256 of
   `electron.exe` there.

Every later launch checks `electron.exe` against that recorded SHA-256 and
unpacks the runtime again if it no longer matches. `npm install` does not
fetch Electron.

Other platforms can use a separately approved executable through
`EDITH_ELECTRON_PATH`, which also overrides the runtime on Windows. Moving to
another Electron version: put the official archive's version, size and
SHA-256 in the manifest (as `source`, or as the manifest itself), update the
tested-version check in `src/desktop/launch.js`, then run
`node scripts/sign-electron.js --new-approval` (only once the new runtime is
approved), which builds and checks the signed archive, rewrites the manifest
and prints the command that publishes the archive in its own GitHub release.
