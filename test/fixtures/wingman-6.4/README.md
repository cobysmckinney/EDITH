Code from Wingman 6.4.0 (commit 0a05503), which installed copies keep
running until they update. test/version-scheme-6.4.test.js feeds it the
versions Wingman 27 stamps, so a change that 6.4 cannot read fails a test
(#731, #826).

- release.js, install.mjs, tour-steps.js: the files as they were at
  0a05503 (src/update/release.js, site/public/install.mjs,
  src/desktop/renderer/tour-steps.js), unchanged.
- choices.js: the functions 6.4 uses to choose a release and to read the
  tour's seen version, copied from src/update/updater.js and
  src/desktop/tour.js at 0a05503 (those files import half of Wingman).

Never edit these to make a test pass: they are what is installed.
