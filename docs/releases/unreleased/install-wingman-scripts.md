The setup scripts are now scripts\install-wingman.ps1, install-wingman.cmd
and install-wingman.sh. The install-edith names still work: they run the new
scripts with the same arguments, so existing commands and older offline
bundles need no change. New offline bundles are named
Wingman-<version>-vendored-<commit>.zip and unpack to a Wingman folder.
