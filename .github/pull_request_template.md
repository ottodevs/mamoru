Ticket: <!-- https://git.ot2.me/otto/mamoru/issues/NNN -->

## What

<!-- What is true after this change that was not before. One concern. -->

## Paths

<!-- The files it touches. Say if any is shared with an open pull request. -->

## Tested

<!-- What you ran and what it showed. `bun run release:check` at least. Operator auth, policy ids, finality or a public route: paste the `bun run e2e:smoke` table (`--policy` for policy ids or the registry) down to "smoke N/M passed" (merge-pr.sh refuses without it). -->

## Not tested

<!-- What nobody has seen working yet. "Nothing" is rarely true. -->

## Risk

<!-- What can go wrong, for whom, and how it would be noticed. Does it touch funds, sessions, D1 or the operator? -->

## Deploy notes

<!-- D1 migration (name it XXXX_), new secret or var, operator restart, order of deploys. Soak on beta: yes or no, and what to try there. "None" if none ("None: no migration, no secret, no operator restart. Soak on beta: yes." also reads as none; any other text makes a person cut that beta). A step someone must do in production itself (a secret on prod, a manual check before release): add the label `needs-go`, so the release train waits for Otto's GO. -->
