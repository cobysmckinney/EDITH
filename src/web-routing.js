// Where web pages that need a sign-in or interaction go.
//
// Wingman's own browser (the `browser` feature) exists only in the desktop app
// and the scheduled runs it starts (src/browser/run-channel.js). There,
// websites belong to it; in the terminal the computer tool on the user's own
// browser is the only route. Every text that
// tells the model which one to use asks this module, so the always-sent
// prompt, the web_fetch wording and the built-in skills agree.
//
// This module imports nothing: src/web.js is loaded while the feature list is
// still being built, so the route is declared to it (src/features/index.js)
// instead of being looked up here.

const COMPUTER_ROUTE = Object.freeze({ tool: "computer", label: "the computer tool" });
let declaredRoute = null;

// Called once by the feature list with the `webRoute` a feature declares.
export function declareInteractiveWebRoute(route) {
  declaredRoute = route && typeof route.tool === "string" && typeof route.label === "string"
    ? Object.freeze({ tool: route.tool, label: route.label, ...(typeof route.group === "string" ? { group: route.group } : {}) })
    : null;
}

// { tool, label, group? } of the tool for interactive or signed-in web pages.
// offered: optional (toolName) => boolean for a run that has fewer tools than
// the process (a subagent); the declared route counts only when it is offered.
export function interactiveWebRoute(offered) {
  if (declaredRoute && (typeof offered !== "function" || offered(declaredRoute.tool))) return declaredRoute;
  return COMPUTER_ROUTE;
}

export function hasOwnBrowser(offered) {
  return interactiveWebRoute(offered).tool !== COMPUTER_ROUTE.tool;
}

// Words that used to select the full computer-use skill for any mention of
// the web. A site name alone is not a cue: reading a public page needs only
// web_fetch. "Sign in to ..." is one, but "login" alone is not ("design a
// login form").
const WEB_TASK = /\b(?:browser|bookmark(?:s|ed)?|web ?pages?|web ?sites?|web ?apps?|gmail|(?:sign|log)[ -]?(?:in|on) to|logged[ -]in)\b/i;

// True when a user message is about working on a website.
export function mentionsWebWork(text) {
  return WEB_TASK.test(String(text || ""));
}

// What web_fetch tells the model when a page could not be read as text.
export function interactiveWebHint(reason, offered) {
  const route = interactiveWebRoute(offered);
  const how = route.tool === COMPUTER_ROUTE.tool
    ? "If the user needs this page, read it with the computer tool in a browser window they have open."
    : `Open it with ${route.label}, where scripts run and the user's sign-ins are kept.`;
  return `${reason} ${how}`;
}
