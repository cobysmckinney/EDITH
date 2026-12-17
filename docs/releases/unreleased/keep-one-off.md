Using Run now on a task or bot scheduled for a single future time keeps
that scheduled run in place. Editing an overdue schedule now replaces
the missed run, and editing a paused reminder after running it early
keeps it paused. Wingman flags malformed cron schedules and one-off times
skipped by a clock change. If you quit while Wingman checks the
network, it leaves the waiting task for the next start. Bots keep new
chat messages for their next run even when two messages arrive together.
Resume explains when a time has passed and leaves queued runs in place.
