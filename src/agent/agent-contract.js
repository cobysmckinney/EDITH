// The agent context contract: what `ctx` must hold once createAgent
// (src/agent.js) has installed every agent module.
//
// ctx starts as createAgentContext (src/agent/agent-state.js): the agent's
// mutable state, its long-lived services and a few core helpers. Each module
// in src/agent/ then returns, from its install function, the functions it
// shares with the others; installAgentModules puts them on ctx and refuses a
// module that shares nothing or a name ctx already has. A module keeps every
// other function to itself. test/agent-contract.test.js checks that every
// ctx.<name>(...) call in the agent modules names a function some module
// shares, so a function renamed on one side only fails the tests instead of
// silently switching off what it does (approval modes, the quota pause, the
// learning loop, ...). Callers therefore call these functions directly,
// never with optional chaining; `?.` is kept for optional UI methods and
// for state that may be absent.
//
// Install order: a module reads only agent-state's services and helpers
// while it installs; it reaches the other modules' functions through ctx
// when it runs. So the order of installation is not significant, and a
// module may call any function another module shares.

/**
 * The agent context shared by the modules in src/agent/.
 *
 * @typedef {object} AgentContext
 * @property {object} ui              the host UI (desktop chat, REPL, scheduler run)
 * @property {object} dependencies    what createAgent was given (src/agent.js)
 * @property {object[]} conversation  the chat's message history
 * @property {object|null} operation  the request in flight, or null
 * @property {number} generation      bumped when the conversation is replaced
 * @property {"bridge"|"native"} toolMode
 * @property {number} maxToolRounds
 * @property {object|null} selection  this chat's own { providerId, model }, or null
 * @property {object} featureStates   this chat's feature-module state (src/features/)
 * The rest of the state is listed, with comments, in initialState
 * (src/agent/agent-state.js); the functions are those the modules share
 * (installAgentModules).
 */

// Installs each module ({ name, install }) in order and puts the functions
// its install returns onto ctx. Returns the contract that resulted: the
// function names by providing module, "agent-state" first. Throws, naming
// the module, when one shares nothing, shares something that is not a
// function, or shares a name ctx already has (two modules, or a module and
// agent-state, would otherwise silently replace one another).
export function installAgentModules(ctx, modules) {
  const contract = { "agent-state": contextFunctionNames(ctx) };
  for (const { name, install } of modules) {
    const shared = install(ctx);
    const names = Object.keys(shared ?? {});
    if (!names.length) throw new Error(`The Wingman agent module ${name} shares no functions (src/agent/agent-contract.js).`);
    const invalid = names.filter((key) => typeof shared[key] !== "function");
    if (invalid.length) throw new Error(`The Wingman agent module ${name} shares ${invalid.join(", ")}, which are not functions.`);
    const taken = names.filter((key) => key in ctx);
    if (taken.length) throw new Error(`The Wingman agent module ${name} shares ${taken.join(", ")}, which ctx already has.`);
    Object.assign(ctx, shared);
    contract[name] = Object.freeze(names);
  }
  return Object.freeze(contract);
}

// The names of the functions ctx holds, sorted.
export function contextFunctionNames(ctx) {
  return Object.keys(ctx).filter((key) => typeof ctx[key] === "function").sort();
}
