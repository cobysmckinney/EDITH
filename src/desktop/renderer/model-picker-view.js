// Whether the composer shows its model picker (board M4, #749). It hides only
// when there is one provider whose full model list really has one model: its
// catalog was listed and offers nothing else. A provider whose catalog was
// never listed keeps the picker, so "Show all models" and typing a model ID
// still work; so does any setup with a second provider or model. With no
// provider at all the picker offers to add one.
export function showsModelPicker(view) {
  const providers = view?.providers ?? [];
  if (providers.length !== 1) return true;
  const count = providers[0].modelCount;
  return !Number.isInteger(count) || count > 1;
}
