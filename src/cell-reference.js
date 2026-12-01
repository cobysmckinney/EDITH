// Spreadsheet column names, for every reader and writer of workbooks:
// column 1 is "A", column 26 "Z", column 28 "AB".

// The columns a worksheet can have: A to XFD.
export const MAX_COLUMNS = 16_384;

// The number of a column's letters ("AB" is 28). Letters in either case.
export function columnNumber(letters) {
  let column = 0;
  for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return column;
}

// The letters of a column number (28 is "AB").
export function columnLetters(column) {
  let letters = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return letters;
}
