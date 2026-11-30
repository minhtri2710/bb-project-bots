# AGENTS.md

## Commit messages

Conventional Commits with a body:

```
type(scope): imperative summary

Why the change is needed, and what it changes that the diff does not show.
```

- Subject: `type(scope): summary`, at most 72 characters, imperative mood ("add", not "added"), no trailing period.
- Types: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `chore`.
- Scope: the area touched, e.g. `store`, `inbox`, `messaging`, `sweep`, `dream`, `bot-file`, `server`, `ui`.
- A blank line, then the body. The body is required for `feat`, `fix`, `refactor` and `perf`, and explains why.
- Pushed history is never rewritten to match.
