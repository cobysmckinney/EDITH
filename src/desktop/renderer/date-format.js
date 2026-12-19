// Dates and times in the user's locale, with one Intl.DateTimeFormat per set
// of options. toLocaleTimeString(undefined, options) builds a new formatter on
// every call, which a list of hundreds of rows (the Activity log, History)
// paid on every render.

const formatters = new Map();

function formatter(options) {
  const key = JSON.stringify(options);
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(undefined, options);
    formatters.set(key, found);
  }
  return found;
}

// The same text as date.toLocaleString(undefined, options) (and the Date and
// Time variants, whose options always name what to show).
export function formatDate(date, options) {
  return formatter(options).format(date);
}

export const formatTime = date => formatDate(date, { hour: 'numeric', minute: '2-digit' });
