// The places of the window and where the sidebar lists them (#746, board M1).
// A place opens in the main area over the chat, replaces the place open
// before it and never becomes a tab (useWorkspaceLayout). The sidebar lists
// them as labelled rows: Skills, Memory and History under the chats (with
// Scripts and Changes when the Windows admin pack is present), then Help and
// Settings at its foot. There is no More menu.

// pack: listed only when the overview says this platform has that feature pack.
export const PLACES = [
  { id: 'skills', label: 'Skills', icon: 'layers' },
  { id: 'memory', label: 'Memory', icon: 'memory' },
  { id: 'history', label: 'History', icon: 'clock' },
  { id: 'scripts', label: 'Scripts', icon: 'code', pack: 'windowsAdmin' },
  { id: 'changes', label: 'Changes', icon: 'shield', pack: 'windowsAdmin' },
];

// At the foot of the sidebar.
export const FOOT_PLACES = [
  { id: 'help', label: 'Help', icon: 'help' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

// Places reached from the Bots band of the sidebar, not from a row of their
// own: the Bots page, which lists the scheduled tasks with the bots (#757).
export const BOT_PLACES = [
  { id: 'bots', label: 'All bots' },
];

// The Schedule page became the Bots page's Upcoming view: a request for it
// (the Upcoming link, an older caller, a notification) opens that view.
export const SCHEDULE_PLACE = 'schedule';

// The links under the Bots band: the Bots page, and its Upcoming view (what
// /schedule opens). request: what the link asks navigate() for; view: the
// Bots page's view it shows, so the link is marked while that view shows.
export const BOT_LINKS = [{ id: 'bots', label: 'All bots', request: 'bots', view: 'all' }, { id: 'upcoming', label: 'Upcoming', request: SCHEDULE_PLACE, view: 'upcoming' }];

// Every place the window can show in its main area.
export const PLACE_IDS = Object.freeze([...PLACES, ...FOOT_PLACES, ...BOT_PLACES].map(place => place.id));
export const isPlace = id => PLACE_IDS.includes(id);

// Usage is a report, not a place: it is a tab of Settings. A request for the
// old page opens that tab.
export const USAGE_SETTINGS_TAB = 'usage';

// Whether this platform offers a place. featurePacks: the overview's; until
// it arrives every place is offered (the page itself checks again).
export function placeOffered(id, featurePacks) {
  const pack = PLACES.find(place => place.id === id)?.pack;
  return !pack || !featurePacks || featurePacks[pack] === true;
}

// The rows of the sidebar's places (featurePacks from the overview: rows
// that need a pack wait for it).
export function navLayout(featurePacks) {
  return { places: PLACES.filter(item => !item.pack || featurePacks?.[item.pack] === true), foot: FOOT_PLACES };
}
