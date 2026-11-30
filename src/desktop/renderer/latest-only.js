// Requests that may overlap, where only the newest one's reply counts: the
// Activity drawer asking for a chat's figures, then for the next chat's after
// a quick switch. Replies arrive in any order; an older one must not replace
// what the newer one shows.
//
// start() marks a new request and returns a check that is true while it is
// still the newest.
export function latestOnly() {
  let newest = 0;
  return {
    start() {
      const mine = ++newest;
      return () => mine === newest;
    },
  };
}
