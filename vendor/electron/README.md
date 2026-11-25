# Desktop runtime (Electron)

EDITH's desktop app runs on the official Electron 44.4.5 Windows x64 release
archive, `electron-v44.4.5-win32-x64.zip` (158,184,819 bytes). It is not kept
in git. Its version, download address, size and SHA-256 are committed in
`src/desktop/electron-runtime.json`; the SHA-256 matches Electron's official
`SHASUMS256.txt`.

Source: https://github.com/electron/electron/releases/tag/v44.4.5
Mirror used by EDITH: https://agent.ascii.computer/content/electron/

On the first `npm start desktop` (or `scripts/install-edith.ps1`), EDITH:

1. uses `vendor/electron/electron-v44.4.5-win32-x64.zip` if it is here (the
   vendored bundle from `npm run release:vendored` puts it here), otherwise
   downloads it from the address in the manifest with the updater's transport
   (curl.exe from System32 on Windows, so the Windows certificate store and
   HTTPS-inspecting networks work), showing progress in the terminal;
2. checks its exact size and SHA-256 against the manifest. A mismatch stops
   the launch; a bad download is deleted;
3. unpacks it with Windows' `tar.exe` (Expand-Archive if tar is unavailable or
   fails) into `%LOCALAPPDATA%\edith-electron` (or `Program Files\EDITH\electron`
   with `install-edith.ps1 -AllUsers`), and records the SHA-256 of
   `electron.exe` there.

Every later launch checks `electron.exe` against that recorded SHA-256 and
unpacks the runtime again if it no longer matches. `npm install` does not
fetch Electron.

Other platforms can use a separately approved executable through
`EDITH_ELECTRON_PATH`, which also overrides the runtime on Windows. Replacing
the archive requires uploading it to the mirror and updating the version,
url, size and SHA-256 in `src/desktop/electron-runtime.json` and the
tested-version check in `src/desktop/launch.js` together.
