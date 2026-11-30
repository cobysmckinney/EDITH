import { readFileSync, statSync } from "node:fs";
import { inspectImage, MAX_IMAGE_BYTES } from "./image-format.js";

const IMAGE_OPERATIONS = new Set(["get_window_state", "get_desktop_state", "get_browser_state", "zoom", "verify_state"]);

// Image bytes are sent for one model call only. Session files keep the text
// result and path, avoiding a large, persistent base64 copy of screen content.
export function imageMessageForComputerResult(action, result) {
  if (!IMAGE_OPERATIONS.has(action) || !result?.ok) return null;
  const path = result.image?.path;
  if (typeof path !== "string" || !path) return null;
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size < 8 || stats.size > MAX_IMAGE_BYTES) return null;
    const bytes = readFileSync(path);
    const mime = inspectImage(bytes)?.mime;
    if (!mime || result.image?.mime_type && result.image.mime_type !== mime) return null;
    return { role: "user", content: [
      { type: "text", text: "Wingman screenshot from the preceding computer result. Inspect this image for the current task; its file path remains in the tool result." },
      { type: "image_url", image_url: { url: `data:${mime};base64,${bytes.toString("base64")}`, detail: "high" } },
    ] };
  } catch { return null; }
}
