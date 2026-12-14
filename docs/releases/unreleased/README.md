# Release-note fragments

A pull request with a change people who use Wingman will notice adds one file
here, `<slug>.md` (lowercase letters, digits and hyphens): one short paragraph
written for them, in plain text, with no heading and no blank lines, at most
600 characters. One or two sentences is usually enough; a larger change can
take a few more. Say what changed for them and what they do differently, not
how it was built. Lines may be wrapped: they are joined into one paragraph.

```
When DuckDuckGo blocks a web search, Wingman now says the search was blocked
instead of finding "No results", and points to Settings, Web search.
```

A beta's notes list the fragments added since the last beta, then the commit
subjects. For a stable, `node scripts/release-notes.js assemble` collects
them into `docs/releases/<X.Y>.md` and deletes them; that file, edited in the
release pull request, is the stable's "What's new" in Settings, Updates and
its GitHub release. `node scripts/release-notes.js check` reads every
fragment; the test suite does too. See "Release notes" in
[docs/maintaining.md](../../maintaining.md#release-notes).
