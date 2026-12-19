// The smoke tests and site recorder load the real desktop entrypoint.
// A different userData alone still lets startup refresh this checkout's
// shortcuts and terminal commands, or prune the user's temporary files.
// Set these paths before importing the desktop. Children get the same home.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function useDesktopFixture(app, root, { home = root, env = process.env } = {}) {
  const folder = (...parts) => {
    const path = join(root, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const temp = folder("tmp");
  delete env.ORION_HOME;
  delete env.WINGMAN_HOME;
  Object.assign(env, {
    HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp,
    WINGMAN_BIN_DIR: folder("bin"), XDG_DATA_HOME: folder("share"),
    APPDATA: folder("AppData", "Roaming"), LOCALAPPDATA: folder("AppData", "Local"),
  });
  app.setPath("userData", folder("electron"));
  app.setPath("desktop", folder("Desktop"));
  app.setPath("documents", folder("Documents"));
  app.setPath("downloads", folder("Downloads"));
  app.setPath("temp", temp);
}
