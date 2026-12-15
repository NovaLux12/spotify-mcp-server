# v4 M2 notes — measurements before any code

Written 15 Dec 2026, after M1b and the shaped-read annotation fix (#1710).
Nothing here is a design decision; it is what was measured so the next author
does not re-measure it.

## Where v4 stands

| milestone | state |
|---|---|
| M0 harness + baseline | merged (#1699) |
| M1 catalog + `discover` | merged (#1702); M1b measurement written (#1707) |
| M2 primitives | no code yet |

**The blocker M1b established:** with 132 tools visible the model called
`discover` zero times in forty intents. The catalog cannot be measured while
the legacy surface is still registered, so M2 has to register primitives
*instead of* the legacy surface (`docs-internal/eval/OVERNIGHT.md`).

## Primitive mapping (live registry, 562 tools)

`buildCatalog(toolRegistry(server))` over a full registry:

| primitive | before #1710 | after #1710 |
|---|---:|---:|
| `search` | 22 | 22 |
| `read` | 163 | 163 |
| `report` | **21** | **57** |
| `playback` | 39 | 36 |
| `write` | 317 | 284 |

Before #1710, 36 of the 56 shaped-read tools (`_report|_brief|_census|_stats`)
had no `readOnlyHint` (their names start with a noun), and `primitiveFor` reads
`readOnly` to pick report vs write. After #1710, 55 of 56 are `report`;
`search_history_stats` maps to `search` because the `name.startsWith('search')`
branch runs first.

## §5.2 — discriminated unions through the schema projection

`toJsonSchemaCompat(z.discriminatedUnion('op', [...two objects...]), { pipeStrategy: 'input' })`
projects as a `oneOf` of object schemas each carrying `op: { type: 'string',
const: '<literal>' }`. So the discriminator survives the projection the
tools/list boundary uses (`finalInputSchema`). Not tested: passing a union as
`registerTool`'s `inputSchema` end-to-end.

## §3.5 — report tiering size

A candidate `report` schema (view + `range` / `group_by` / `compare_to` /
`limit` + `response_format`):

| `view` shape | JSON schema bytes |
|---|---:|
| 21-value enum | 993 B |
| free string | 498 B |

The 47 core views (56 family − 9 stats.fm/taste) will cost more; settle the
exact view list first, then re-measure. Enum costs ~2× a free string; a free
string needs a lookup (discover) or a corrective validation error.

## Still open — needs product decisions, not more analysis

- §3.5 search vs report boundary: "what did I listen to most this month"
- §5.6 stats.fm / taste placement (9 of the 56 shaped reads)
- §3.5a plan args: `write({op: "plan"})` or its own surface
