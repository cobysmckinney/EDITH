A copy of Wingman installed for every user is now locked down for computers
that only run programs from Program Files. No user can add files anywhere in
Program Files\Wingman any more: the record of which release each Wingman runs,
which keeps an update from removing it, moved to ProgramData\Wingman\running.
The next update an administrator approves, the update task or the install
command makes the change. Where a copy cannot keep these records, updates
remove no earlier release. Elevated steps find Program Files and ProgramData
through Windows itself, never through environment variables.
