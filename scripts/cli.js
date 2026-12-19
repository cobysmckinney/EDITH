// Release and verification scripts are also imported by tests and each other.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function isMain(url) {
  return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(url);
}

// An omitted option and an option missing its value have distinct meanings.
export function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}
