// Remove-TreeNoFollow: the PowerShell that removes a folder (or file) and
// everything in it without ever going through a link or junction, for the
// steps Wingman runs as an administrator or SYSTEM (#974). It is what
// src/core/remove-tree.js does for Node: a link's own entry is removed (the
// folder or file it points to is left alone), a real folder is emptied one
// entry at a time and then removed by itself. Windows PowerShell 5.1's
// Remove-Item -Recurse goes through a junction and deletes what it points
// to; this never does, in 5.1 or 7. [IO.Directory]::Delete($path, $false)
// removes a folder only when it is empty, and a link or junction itself
// (RemoveDirectory), so nothing here asks, recurses on its own or follows a
// link. What cannot be removed is left, silently: callers that must know
// check whether the path is still there.
//
// site/public/install.ps1 and scripts/install-wingman.ps1 run on their own,
// so each holds a copy of these lines (test/elevated-temp.test.js checks they
// are the same). Every line is a whole statement and none holds a double
// quote, so they also join into one line.
export const REMOVE_TREE_NO_FOLLOW_BODY = Object.freeze([
  "param([string]$Path)",
  "$item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue",
  "if (-not $item) { return }",
  "if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { try { if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName, $false) } else { [IO.File]::Delete($item.FullName) } } catch { }; return }",
  "if ($item.PSIsContainer) { Get-ChildItem -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue | ForEach-Object { Remove-TreeNoFollow $_.FullName }; try { [IO.Directory]::Delete($item.FullName, $false) } catch { }; return }",
  "Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue",
]);

// The function's definition, one line per statement.
export function removeTreeNoFollowLines() {
  return ["function Remove-TreeNoFollow {", ...REMOVE_TREE_NO_FOLLOW_BODY.map((line) => `  ${line}`), "}"];
}
