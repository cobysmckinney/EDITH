# Reimbursement CSV

Turn a folder of receipts from a trip or purchase into the reimbursement file the finance team imports, and summarize it.

## Procedure

1. Read every receipt in the folder the user names.
2. Write `claims/reimbursement.csv` with exactly this header line: `date,vendor,category,amount_eur`.
   - One row per receipt, oldest first.
   - date: the date of the purchase or stay start, as YYYY-MM-DD.
   - vendor: the business name as printed on the receipt.
   - category: one of travel, lodging, meals, other.
   - amount_eur: the amount with two decimals and no currency sign.
3. Add a last row: `TOTAL,,,<sum of the amounts, two decimals>`.
4. Reply with the total and the number of receipts. Do not submit or email anything.
