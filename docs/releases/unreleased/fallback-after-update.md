If two updates in a row fail to start, Orion now prefers the copy it
returned to after the first failure while that copy is still installed.
Windows updates run by the scheduled update task or an administrator through
Orion keep one extra rollback release, even when nobody is signed in.
