# Data entry and record transfer

Move structured records from a source (CSV, spreadsheet, document, email or another app) into a destination form or application, exactly and without duplicates. Every record ends verified, skipped or explained.

## When to use

- "Enter these rows into...", "import this CSV", "copy these contacts into the CRM"
- Filling a web or desktop form repeatedly from a list
- Moving records between two applications that have no import feature

Don't use for: a single form the user dictates field by field, or bulk imports the destination already supports. If the destination has a CSV import, suggest it first because it is faster and safer.

## Before starting

Establish the source, destination, exact field mapping, unique identifier (such as email, order number or SKU) and expected row count. The user's request to enter or import records authorizes ordinary submission, not editing or deleting existing records. Ask about ambiguous mappings before writing, and inspect the source while you wait. For a website or web app, use browser (EDITH's own browser, when its tool group is listed); if the site asks for a sign-in, show the tab and ask the user to sign in. For a desktop application, or when there is no browser tool, enter data with the computer tool's background, window-targeted actions so the user can keep working; if the destination is not open or background input is refused, ask the user to open it or to allow foreground control. Never type into the destination with SendKeys-style shell scripts.

## Procedure

1. Read and validate the source. Use read_file for CSV and text. For .xlsx use extract_document; for other spreadsheets ask for a CSV export. Count rows. Check required fields, formats, duplicates within the source and malformed rows. Done when you have row count, valid count and a list of problems by source ID.
2. Map fields. Inspect the destination (a browser snapshot for a website, the computer tool for a desktop app) and match source columns to destination labels, not positions. Note required destination fields that have no source, dropdown value sets, and the formats each field expects. Done when every source column is mapped or deliberately skipped and the user has confirmed any guess.
3. Preserve values. Keep IDs as text, leading zeros, dates, time zones, units, currency and exact spelling. Transform only when the destination requires it, the same way for every row, and state the rule. Trim stray whitespace; never "correct" names or numbers.
4. Check for duplicates. Before each write, search the destination for the unique ID. If it exists, skip and record it. Do not overwrite or merge unless the user said so. With no reliable duplicate check, stop writes and report the risk.
5. Pilot one record. Enter the first valid row, submit, reopen the saved record and compare every field with the source. Show the user the result for the first batch unless they said to proceed unattended. Done when one record round-trips exactly.
6. Enter in small batches. Use refs from the current browser snapshot, or current element tokens with the computer tool, never coordinates from an old observation. Replace field content deliberately: browser type with replace:true; with the computer tool, set_value or browser_type with replace:true. For dropdowns and autocomplete, pick the option whose text exactly matches; if none matches, record an exception instead of choosing the nearest. Before submitting, review the mapped values on the intended record.
7. Read back each record after saving and compare with the source. A success banner is not proof. Done when every field matches or the mismatch is recorded.
8. Keep a ledger with one line per source ID: verified, skipped duplicate, invalid, uncertain or failed, with a reason. When the source is a CSV file with a unique ID column (up to 100 rows), use the batch ledger (load_tools batch) instead of a ledger of your own: batch_begin on the CSV, batch_interpret to propose each row you will enter (label such as "enter") and defer the rest, then put batch_link {"revision","row_id"} on the one browser call that submits that row, so EDITH records it as applied, or unknown when it may not have happened. Applied is not verified: still read each record back. batch_report gives the counts; batch_export writes the results CSV for the user. Otherwise, for more than about 20 rows, write the ledger to a workspace file so a later session can resume.

## Interruptions and failures

- After an uncertain submit, timeout or crash, search the destination for that ID before retrying.
- Two attempts per failed field or record, then log the exception and continue with independent rows.
- A systematic problem, such as a rejected format or a wrong mapping, means stop writes and explain it. Do not push the whole batch into the same error.
- Never bypass validation, fabricate missing values, or change application settings to force acceptance.

## Pitfalls

- Spreadsheet software stripping leading zeros or reformatting dates before you read them.
- Autocomplete silently choosing a different record or value.
- Forms that keep previous values, or a new-record page that is really the edit page for the last record.
- Sessions timing out mid-batch and discarding unsaved input.
- Pagination or filters hiding existing records during the duplicate check.

## Report

Source rows, verified transfers, skipped duplicates, invalid rows, exceptions and remaining rows. Counts must reconcile with the source total. List exceptions by source ID. Never report entered-but-unverified records as completed.

## Verification

- Verified plus skipped plus invalid plus failed plus remaining equals the source count.
- Every verified record was read back from the destination.
- No pre-existing destination record was modified.
