# Hot reload and form-cell errors

`HotReloadValidator` keeps JSON Schema validation resident in a long-running
process while allowing shared definitions (for example a refund-amount rule)
to be pushed at runtime **without restarting** and **without recompiling every
tool**.

## Why

A compiled AJV validator captures its schema, so mutating a shared `$defs`
block after `compile()` has no effect until the process is restarted. Replacing
the whole validator set on every push also stalls traffic and, on a single AJV
instance, leaks codegen scope entries. This module solves both problems.

## Usage

```ts
import {HotReloadValidator} from "ajv"

const service = new HotReloadValidator({reloadTimeoutMs: 1000})

// Shared rule, referenced from tools as `$ref: "#/$defs/refundAmount"`.
service.registerDefinition("refundAmount", {type: "number", minimum: 0.01})

service.registerTool("refund", {
  type: "object",
  properties: {
    kind: {type: "string"},
    amount: {$ref: "#/$defs/refundAmount"},
    reason: {type: "string"},
  },
  required: ["kind", "amount", "reason"],
})

// 01:40 push: raise the refund floor from 0.01 to 100.
const result = service.reloadDefinitions({
  refundAmount: {type: "number", minimum: 100},
})
// result.durationMs, result.compiled, result.skipped, result.failed, result.timedOut

const {valid, formErrors} = service.validate("refund", {
  kind: "refund",
  amount: 5,
})
// valid === false; formErrors points at the "amount" cell.
```

## Guarantees

- **Sub-second hot reload.** Only tools that reference a changed definition are
  recompiled; untouched validators keep serving with zero downtime.
- **Replay parity.** A reloaded validator is functionally identical to a fresh
  validator compiled from the new definition, so a traffic replay matches the
  new rule one-for-one.
- **Atomic, crash-free swap.** Each reload builds a fresh AJV generation. On any
  compilation failure the previous generation stays fully active and the state
  is rolled back; a bad push never blanks enforcement or throws into request
  handling. The previous generation is released for garbage collection, so
  resident memory stays bounded (the live heap does not grow across reloads).
- **Compile-time schema safety.** Strict schema validation is forced on, so a
  misspelled keyword such as `require` instead of `required` fails when the
  schema is registered, before it can silently skip enforcement.

## Form-cell error mapping

`validate` returns `formErrors`, one actionable error per form cell:

- errors produced inside a shared `$defs` block still report the **data** cell
  via `instancePath`, never the internal `schemaPath` that the front-end lookup
  table does not have;
- `required` errors land on the missing property cell (e.g. `reason`) rather
  than painting the whole form or an unrelated field such as `kind`;
- `field` uses a dot/bracket path (`amount`, `items[0].reason`); an empty
  string means the whole document.

The helpers `toFormErrors`, `errorsForField` and `instancePathToField` are also
exported for use with raw AJV errors.
