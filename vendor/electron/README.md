# Bundled Electron runtime

This archive belongs to the **vendored** release channel (`npm run
release:vendored`, also available as `npm run bundle`). The **application**
channel (`npm run release:app`) uses electron-builder to package an installed
desktop application with the same Electron version. Application packages do
not include these archive parts. See `README` for both distribution workflows.

EDITH ships the official Electron 44.4.5 Windows x64 release archive in five
parts so each Git object stays below common single-file upload limits. The
parts concatenate, in filename order, to the unmodified upstream
`electron-v44.4.5-win32-x64.zip` (158,184,819 bytes). Its SHA-256 is recorded
in `win32-x64/manifest.json` and matches Electron's official `SHASUMS256.txt`.

Source: https://github.com/electron/electron/releases/tag/v44.4.5

`npm install` installs EDITH's JavaScript dependencies; it does not fetch Electron.
`npm start desktop` verifies the assembled archive, then uses Windows
PowerShell's `Expand-Archive` to unpack it into an ignored cache under
`node_modules/.cache/edith-electron`. No network access or extra runtime is
required on the target system beyond Node.js and Windows PowerShell. The
upstream archive contains Electron's `LICENSE` and all runtime resources.

This bundle is for Windows x64. Other architectures can use a separately
approved executable through `EDITH_ELECTRON_PATH` until their artifacts are
bundled. Replacing the archive requires updating the version, checksum,
manifest, and the tested-version check in `src/desktop/launch.js` together.
