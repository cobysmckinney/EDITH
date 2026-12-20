Orion now finishes short disk writes when saving command output and cleans
up partial files if saving fails. Cancelling a command also frees its
output streams when a child process keeps them open.
