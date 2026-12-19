// Common tool inputs. Each call gets its own schema so decorating a tool
// for a provider or feature never changes another tool’s parameters.
const scalar = type => (description, constraints) => ({ type, ...constraints, description });
export const param = {
  string: scalar("string"),
  boolean: scalar("boolean"),
  integer: scalar("integer"),
  number: scalar("number"),
  stringList: (description, constraints) => ({ type: "array", items: { type: "string" }, ...constraints, description }),
};

// Built-ins and features use the same strict object schema. Keep host
// fields (approval, evidence, etc.) outside the provider's function.
// A null required list preserves schemas that omit the field entirely.
export function toolDefinition(name, description, properties = {}, required = [], extra = {}) {
  const parameters = { type: "object", properties, ...(required === null ? {} : { required }), additionalProperties: false };
  return { type: "function", ...extra, function: { name, description, parameters } };
}
