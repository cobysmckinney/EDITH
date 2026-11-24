const { version } = require('./vendor/electron/win32-x64/manifest.json');
const { copyFile, chmod } = require('node:fs/promises');
const { join } = require('node:path');

// The source channel never downloads Electron. Only this application build
// fetches a runtime, pinned to the same tested version as the vendored channel.
module.exports = {
  appId: 'com.edith.desktop',
  productName: 'EDITH',
  electronVersion: version,
  directories: { output: 'release/application' },
  artifactName: 'EDITH-${version}-application-${os}-${arch}.${ext}',
  async afterAllArtifactBuild({ artifactPaths, outDir }) {
    if (!artifactPaths.some(path => path.endsWith('.AppImage'))) return [];
    const installer = join(outDir, 'install-edith.sh');
    await copyFile(join(__dirname, 'scripts/install-edith.sh'), installer);
    await chmod(installer, 0o755);
    return [installer];
  },
  extraMetadata: { main: 'src/desktop/application.js', releaseChannel: 'application' },
  // Scheduled jobs, native Cua libraries and vendor CLI subprocesses need real
  // filesystem paths. Keep the whole runtime tree outside an ASAR archive.
  asar: false,
  files: [
    'package.json',
    'README',
    'src/**/*',
    '!src/desktop/renderer/**/*',
    '!src/desktop/index.html',
    '!src/desktop/launch.js',
  ],
  win: { target: [{ target: 'nsis', arch: ['x64'] }] },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    artifactName: 'EDITH-${version}-application-win-${arch}-setup.${ext}',
  },
  linux: { target: ['AppImage'], category: 'Utility', executableName: 'edith',
    maintainer: 'EDITH contributors' },
  mac: { target: ['dmg'], category: 'public.app-category.productivity' },
};
