# Contributing

Keep changes small and focused. Describe public behavior, not internal service
topology or development history.

Pull requests are squash-merged, so the title and description become the
commit on `main`. Write them as the final commit message.

## Commit messages

Use a short, imperative subject:

```text
<type>(<scope>): <outcome>
```

Common types are `feat`, `fix`, `refactor`, `test`, `docs`, `ci`, `chore`, and
`release`. Common scopes are `cli`, `python`, `typescript`, `go`, `sdk`,
`contract`, and `examples`.

- Keep the subject at or below 72 characters.
- Put one observable change in each commit.
- Add a body only when the reason, compatibility effect, or invariant is not
  clear from the diff.
- Describe current behavior. Do not include tickets, private endpoints,
  incident notes, squash logs, or validation transcripts.
- Use `BREAKING CHANGE:` only for a public compatibility break.

Examples:

```text
fix(cli): reject extra positional arguments
feat(go): add identity lookup
docs(examples): simplify the pool quickstart
```

## Generated API files

`openapi.json` is synced from upstream, which regenerates the language
bindings:

```bash
./scripts/sync-openapi --source-file <path-to-upstream>/openapi.json
```

One OpenAPI Generator run writes every SDK's methods: `go/generated.go`,
`python/src/arker/generated/methods.py` and `typescript/src/generated/methods.ts`.
It needs `gofmt` on the `PATH`. `scripts/sdk_operations.py` holds what the contract
does not say, once for all three, and names the few calls each SDK writes by hand.
A new operation or parameter therefore reaches every SDK in the sync that adds it.
Names that only one language needs are in `scripts/go_contract.py` and
`scripts/method_contract.py`, and the printed code is in `scripts/sdk-templates`.

Fix description wording upstream, or the next sync reverts it. Do not edit
`openapi.json` or the generated models directly.

When a sync adds a field to a call written by hand, each SDK's hand-written-calls
test fails until its method sends it.

## Behaviour every SDK shares

`tests/request-cases.json` says when a request is sent again, how long each wait
is, and what an error reports. Every SDK's unit tests run every case. The cases
under `waits` run with the SDK's own defaults, unless the case sets `retry`, and
on a clock the test controls. To change a retry or a wait,
change the case and all three SDKs in one pull request: a change to only one of
them fails its tests.

## Validation

Run `scripts/check-local` before opening a pull request.
