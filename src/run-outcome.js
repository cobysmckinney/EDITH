import { isSuccess } from "./outcomes.js";

// A completed report can still have a gap or an operation requiring a person.
export function needsReview(run) {
  return !isSuccess(run.outcome) || Boolean(run.approval?.refused || run.coverage?.partial || run.coverage?.gaps || run.errors?.length);
}
