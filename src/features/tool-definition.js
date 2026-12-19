// Built-ins and features use the same strict object schema. Keep host
// fields (approval, evidence, etc.) outside the provider's function.
// A null required list preserves schemas that omit the field entirely.
export function toolDefinition(name, description, properties = {}, required = [], extra = {}) {
  const parameters = { type: "object", properties, ...(required === null ? {} : { required }), additionalProperties: false };
  return { type: "function", ...extra, function: { name, description, parameters } };
}
