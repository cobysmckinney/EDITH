Updates and the Windows installer, which run as an administrator, now find
Windows' own programs (tar, curl, icacls) in the system folder Windows reports,
never through the SystemRoot or windir environment variables, so a changed
variable cannot make them run a program from another folder.
