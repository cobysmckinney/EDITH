// The function-tool definition a feature module declares (see
// src/features/index.js): parameters is an object schema that allows no
// other properties. extra adds feature fields such as approval and
// approvalDetail.
export function toolDefinition(name, description, properties = {}, required = [], extra = {}) {
  return {
    type: "function", ...extra,
    function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
  };
}
