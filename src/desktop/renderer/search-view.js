// What a page's search box keeps: the items whose text holds every word typed,
// in any order and any case. fields(item) gives the strings searched; anything
// else it returns is skipped.
export function searchWords(query) {
  return typeof query === 'string' ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
}

export function filterByWords(items, query, fields) {
  const list = Array.isArray(items) ? items : [];
  const words = searchWords(query);
  if (!words.length) return list;
  return list.filter(item => {
    const haystack = fields(item).filter(value => typeof value === 'string').join('\n').toLowerCase();
    return words.every(word => haystack.includes(word));
  });
}

// A list filter's value as it applies: '' (everything) once the value is no
// longer among the choices offered, so a filter the user can no longer see
// or change never hides the list.
export function offeredFilter(value, choices) {
  return value && Array.isArray(choices) && choices.includes(value) ? value : '';
}
