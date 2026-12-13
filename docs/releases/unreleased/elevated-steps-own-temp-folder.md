Updates and removals that run as an administrator (the elevated update, the
Wingman Update task and an uninstall's administrator step) now keep their
temporary files in a folder only administrators can use, and never follow a
link when they delete. An uninstall run as an administrator keeps your own
data folder and desktop runtime, even with --data: delete them from a window
that is not an administrator's.
