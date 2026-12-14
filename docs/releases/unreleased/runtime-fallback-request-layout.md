When Claude Code or Codex reaches its usage limit and another saved provider
serves the same model through its API, Wingman now builds the request the way
that provider expects. Before, it could send Claude Code's or Codex's request
layout, which a strict API may refuse, just when the fallback was needed.
