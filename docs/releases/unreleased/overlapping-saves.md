When two parts of Wingman save the same file at once, each now keeps
the file locked throughout its change. This prevents one save from
silently replacing another. After a crash, a save can immediately
reclaim a lock left by the previous process.
