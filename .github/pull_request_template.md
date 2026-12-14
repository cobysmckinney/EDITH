## What changes

<!-- What this pull request does and why. Link its issue: Closes #123. -->

## Tested

<!-- What you ran, and what it showed. Say what was not tested. -->

## Prompt and tool text

<!--
Required when this pull request changes what the model reads: src/protocol.js,
a tool's description or schema (src/tool-definitions.js, src/agent-tools.js,
a feature's tool definition, src/web.js), a built-in skill (src/skills/),
src/context.js, src/agent/request-builder.js or src/model-runtimes/.
The rule is in docs/maintaining.md, Evals. Otherwise write "Not affected".
-->

- [ ] Smoke delta: the output of `npm run eval -- --provider <claude provider id> --compare eval/baselines/claude.json`, pasted below. A task below its baseline pass rate is explained or fixed.
- [ ] Budget diff: `npm run budget:update`, and the diff of `test/fixtures/request-budget.json`, pasted below.

```
(smoke delta)
```

```
(budget diff)
```
