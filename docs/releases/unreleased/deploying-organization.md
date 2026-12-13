The installer now chooses where Wingman goes. An account that can be an
administrator installs for every user under Program Files; any other account
installs for itself alone. Where a policy only allows programs from Program
Files, the installer stops and gives the command to ask IT for. A new page,
Deploying in an organization, covers silent installs from Intune or
Configuration Manager, the hosts to allow, and the registry value
HKLM\SOFTWARE\Wingman, Version, that tells those tools which version is
installed.
