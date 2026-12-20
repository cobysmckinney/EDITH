# Ask for research

Orion can search the web, read the pages and documents it finds, compare them and tell you where each fact came from.

## Ask

Say what you want to know, and what you want back:

```
Compare the three most popular open-source password managers: price, platforms and
how they store the vault. Give me a table and a link to each source.
```

It helps to say:

- how far to look ("only sources from this year", "official documentation only");
- what form the answer should take (a short summary, a table, a one-page PDF);
- what you will use it for, so Orion knows what matters.

## While it works

Each search and page Orion reads shows as a step in the reply. During long research it keeps notes of what it found and where, so the findings stay with your work. PDF, Word, Excel and PowerPoint files it finds online are saved and read too.

Pages that need a sign-in go to Orion's own browser. See [Have Orion use a website](use-a-website.md).

## If searches are blocked

Some networks limit the default search service. When that happens Orion says the search was blocked, not that nothing was found. Choose another search service in Settings, Web search.

## A report you can check and refresh

For research you will rely on or repeat, ask for a structured report. Orion then keeps a list of claims, each with a number, its status, a link, the date the source was published or updated, and the date Orion read it. It marks claims as current, aging or stale, shows where sources disagree, and lists what it could not confirm. A claim with no source it read is marked unavailable, and a page with no date is marked undated.

```
Research the current plans and prices of our three project-tracking tools. Make it a
structured report with a claim list, source dates, conflicts and open questions. Save it
as an HTML page at C:\Users\me\Documents\research\trackers.html.
```

To bring it up to date, ask Orion to refresh it. It opens the earlier report, reads every source again (the saved copy is not treated as evidence) and writes the same file with a section **Changes since last verified run**: what is unchanged, changed, newly stale, new or dropped. If the earlier report is missing, Orion says there is nothing to compare with. If it cannot reach the sources, the report keeps the old verified date and says this run did not verify.

```
Refresh C:\Users\me\Documents\research\trackers.html and tell me what changed.
```

## Repeat it on a schedule

Ask the bot you want to do it, with a fixed file so each run updates the same report.

```
Every Monday at 8:00, refresh C:\Users\me\Documents\research\trackers.html as a
structured report and tell me only what changed since the last verified run.
```

A scheduled run skips any step that needs your approval. If saving the file is one of them, the run puts the report in its own report and says it was not saved. See [Do a task regularly](do-a-task-regularly.md).

The same works for a mailbox. Ask the bot to keep its inbox report in a fixed file and list what is new, changed or resolved since the last one, citing each thread by sender, subject and date. Tell it what to leave out of the file, since it is saved on this computer. The bot reads and summarizes; replies still need your approval. See [Check my inbox every morning](inbox-every-morning.md).

## Keep the result

Ask for the result as a document ("make that a one-page PDF") and it opens in the Files panel beside the messages. See [Make documents and files](documents-and-files.md). The reference is in [Web, memory and plans](../web-and-memory.md).
