// Reads what the pinned Cua SDK (0.28.2) says about an action's outcome.

// A ToolResult's typed `action` gives effect, route and delivery mode as
// numeric enums (ActionEffect.Confirmed is 0). The driver's own JSON, its tool
// schemas and Wingman's skill text use these lowercase names. Each list is in
// the SDK's enum order; test/cua-results.test.js checks it against the
// installed SDK.
export const CUA_ACTION_ENUM_NAMES = Object.freeze({
  ActionEffect: ["confirmed", "partial", "unverifiable", "suspected_noop", "refused"],
  ActionRoute: ["accessibility", "synthetic_events", "global_input", "system_api", "dom", "trusted_input"],
  ActionDeliveryMode: ["background", "foreground", "not_applicable", "unknown"],
});

// A value the table does not have is reported as "unknown", never guessed.
function enumName(names, value) {
  const name = typeof value === "string" ? value : names[value];
  return names.includes(name) ? name : "unknown";
}

// Result fields for a typed action; none when the driver sent no action.
export function describeAction(action) {
  if (!action || typeof action !== "object") return {};
  const described = { effect: enumName(CUA_ACTION_ENUM_NAMES.ActionEffect, action.effect),
    route: enumName(CUA_ACTION_ENUM_NAMES.ActionRoute, action.route) };
  if (action.delivery) described.delivery = enumName(CUA_ACTION_ENUM_NAMES.ActionDeliveryMode, action.delivery.mode);
  return described;
}

// The driver's result schemas allow a refusal that does not set isError:
// status "refused", a `refusal` object, or an action whose effect is refused.
// Other statuses are answers: verify_state replies "unsatisfied" this way.
export function refusedByCua(response, data) {
  const body = data && typeof data === "object" ? data : {};
  return body.status === "refused" || (body.refusal !== null && typeof body.refusal === "object")
    || body.effect === "refused" || describeAction(response.action).effect === "refused";
}

// The SDK copies the refusal's code into errorCode when it sets isError.
export function refusalCode(response, data) {
  if (response.errorCode !== undefined) return response.errorCode;
  return typeof data?.refusal?.code === "string" ? data.refusal.code : undefined;
}
