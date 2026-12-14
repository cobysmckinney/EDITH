// Progress lines of `src/main.js update` (src/update/update-cli.js) when
// its output goes to a file, as it does run as an administrator: nobody sees
// a console, so the desktop reads them back from the elevated output folder
// (src/update/elevate.js) and shows "Updating… 40%" (#728). One line per
// step and per whole percent:
//   Progress: Desktop runtime
//   Progress 40%: Desktop runtime
// A release that writes none leaves the desktop showing the step without a
// percentage.
const PROGRESS_LINE = /^Progress(?: (\d{1,3})%)?: (\S.{0,119})$/;

export function progressLine(step, percent = null) {
  const label = String(step ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "Working";
  return Number.isInteger(percent) ? `Progress ${Math.max(0, Math.min(100, percent))}%: ${label}` : `Progress: ${label}`;
}

export function isProgressLine(line) {
  return PROGRESS_LINE.test(String(line ?? "").trim());
}

// The last progress line in the output so far: { step, percent } (percent
// null while the step's size is not known), or null when there is none.
export function latestProgress(text) {
  // The text after the last line break may be a line still being written.
  const lines = String(text ?? "").split(/\r?\n/).slice(0, -1);
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = PROGRESS_LINE.exec(lines[index].trim());
    if (!match) continue;
    const percent = match[1] === undefined ? null : Math.min(100, Number(match[1]));
    return { step: match[2], percent };
  }
  return null;
}
