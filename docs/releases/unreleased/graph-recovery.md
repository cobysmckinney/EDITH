Wingman now checks permissions for each Microsoft 365 request in a batch
before sending it and reports individual failures even when the batch
itself succeeds. After an uncertain write, a read of an unrelated file
or mailbox item no longer clears the retry warning.
