// What a few Linux admin tools are asked to do, read the way the tools read
// their own arguments. Shared by the command classifier (command-safety.js)
// and the read-only gate (read-only-commands.js), which must agree.

// ---------------------------------------------------------------------------
// ip (iproute2): ip [OPTIONS] OBJECT [ACTION [ARGS]]. iproute2 accepts any
// prefix of an object, action or option ("ip a f" is "ip address flush",
// "ip l s" is "ip link set"), so only the query actions are named here and
// everything else counts as a change.

// Options that take no value, as iproute2 spells them.
const IP_FLAGS = new Set(["-4", "-6", "-0", "-B", "-M", "-s", "-stats", "-statistics", "-d", "-details", "-j", "-json", "-p", "-pretty",
  "-o", "-oneline", "-t", "-timestamp", "-ts", "-tshort", "-br", "-brief", "-c", "-color", "-h", "-human", "-human-readable", "-iec",
  "-N", "-Numeric", "-a", "-all", "-V", "-Version"]);
// Options whose value is the next word, and the values that are accepted.
const IP_VALUE_OPTIONS = new Map([
  ["-f", /^(inet6?|link|bridge|mpls|help)$/], ["-family", /^(inet6?|link|bridge|mpls|help)$/],
  ["-n", /^[\w.-]+$/], ["-netns", /^[\w.-]+$/], ["-l", /^\d+$/], ["-loops", /^\d+$/], ["-rc", /^\d+$/], ["-rcvbuf", /^\d+$/],
]);
// Objects whose actions sit one word further in ("ip xfrm state list").
const IP_NESTED_OBJECTS = new Set(["xfrm", "mptcp"]);
// Query actions. A one-letter prefix is left out on purpose: iproute2 reads
// "s" as "set" in "ip link s" and "l" means different things per object.
const IP_QUERY_ACTION = /^(sh|sho|show|li|lis|list|lst|ge|get|help)$/;

// null when "ip <args>" only shows something, otherwise what it does.
export function ipCommandProblem(args) {
  const words = args.map(String);
  let index = 0;
  for (; index < words.length && words[index].startsWith("-"); index++) {
    const word = words[index];
    if (/^-c(olor)?=(always|auto|never)$/.test(word) || IP_FLAGS.has(word)) continue;
    const value = IP_VALUE_OPTIONS.get(word);
    if (!value || !value.test(words[index + 1] ?? "")) return `ip ${word}`;
    index += 1;
  }
  const object = words[index];
  if (object === undefined) return null;
  const actionAt = IP_NESTED_OBJECTS.has(object) ? index + 2 : index + 1;
  if (IP_NESTED_OBJECTS.has(object) && words[index + 1] === undefined) return null;
  const action = words[actionAt];
  return action === undefined || IP_QUERY_ACTION.test(action) ? null : `ip ${object} ${action}`;
}

// ---------------------------------------------------------------------------
// systemctl: the verb is its first word that is not an option. An option
// that takes a value can take it from the next word ("--property status"),
// so the verb is only known when every option before it either takes no
// value or carries its value attached (--property=x, -px).

const SYSTEMCTL_LONG_FLAGS = new Set(["all", "full", "no-pager", "no-legend", "quiet", "user", "system", "failed", "plain",
  "no-ask-password", "recursive", "reverse", "after", "before", "show-types", "value", "global", "help"]);
const SYSTEMCTL_SHORT_FLAGS = "alqrh";
const SYSTEMCTL_SHORT_VALUES = "tpPsnoHM";

// The verb, or { problem } when an option before it may take the next word.
export function systemctlVerb(args) {
  const words = args.map(String);
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (word === "--") return { verb: words[index + 1] ?? null };
    if (!word.startsWith("-") || word === "-") return { verb: word };
    const problem = word.startsWith("--") ? systemctlLongOptionProblem(word) : systemctlShortOptionProblem(word);
    if (problem) return { problem };
  }
  return { verb: null };
}

function systemctlLongOptionProblem(word) {
  return word.includes("=") || SYSTEMCTL_LONG_FLAGS.has(word.slice(2)) ? null : `systemctl ${word} without =value`;
}

function systemctlShortOptionProblem(word) {
  for (let at = 1; at < word.length; at++) {
    if (SYSTEMCTL_SHORT_FLAGS.includes(word[at])) continue;
    // A value option takes the rest of the word; with nothing left it takes the next word.
    if (SYSTEMCTL_SHORT_VALUES.includes(word[at]) && at < word.length - 1) return null;
    return `systemctl ${word}`;
  }
  return null;
}
