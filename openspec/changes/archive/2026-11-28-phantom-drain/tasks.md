# Tasks

## 1. Lua (src/store.ts)

- [x] 1.1 `stage` records `pending[call]` only when at least one path is staged; red test first in `test/store.test.mjs`.
- [x] 1.2 Drain condition counts only pending entries with at least one path; red test first.
- [x] 1.3 `who`/`exclusive` replies carry the drain blocker so `coord_who` can name it; red test first.

## 2. TypeScript (src/index.ts)

- [x] 2.1 After join, sweep the session's recorded pending entries: abandon every call id not held in `m.staged`; red wiring test in `test/child.test.mjs` (new fixture instance over an existing Redis row).
- [x] 2.2 `coord_who` shows the drain blocker for a session with a pending policy; red wiring test.

## 3. Gates and coverage

- [x] 3.1 Acceptance scenario (reload mid-call → exclusivity succeeds) in `test/acceptance.mjs`, registered in `test/suite.mjs`.
- [x] 3.2 All existing exclusivity/veto/build tests green unchanged.
- [x] 3.3 Full gates: `npm test` (throwaway Redis), `npm run test:managed`, `npm run test:acceptance`, `format:check`, `check:public`, `openspec validate --all --strict`.

## 4. Docs and review

- [x] 4.1 README lock description updated if user-facing behavior changed (who naming, phantom resolution).
- [x] 4.2 Two review passes on the diff (rule checklist + lean review), findings merged, fixed or dismissed with reasons.
- [x] 4.3 `openspec archive phantom-drain --yes`; `openspec validate --all --strict` after archiving.
