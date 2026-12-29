# exit1.dev: engineering rules

Uptime monitoring SaaS at `app.exit1.dev`. Three parts in this repo:

- `src/`: React 19 + Vite SPA (Clerk auth, Firebase Hosting).
- `functions/src/`: Firebase Cloud Functions Gen2 (Firestore, BigQuery, alerts, public API, hosted MCP server).
- `vps/src/`: Node runner on two VPSes (Frankfurt and Boston). It runs the probes and imports alert code from `functions/lib`.

See `DESIGN.md` for the look and `PRODUCT.md` for the product. These rules apply to every change, by people and by agents.

## 1. Light CQRS

Keep writes and reads apart.

- A **command** changes data. It returns success or ids, not a read that happens to be handy.
- A **query** only reads. A function named `get...`, `list...` or `check...` never writes.
- If the caller needs fresh data after a command, it calls a query.
- One model and one database is fine. Full CQRS (separate read and write stores, event sourcing) only after asking the owner.

## 2. Light Onion

Dependencies point inward: infrastructure knows the business rules, never the other way round.

**Rules** are plain functions and types. They import no Firestore, BigQuery, `firebase-functions`, HTTP or UI. Examples: `functions/src/ssl-alert-state.ts`, `status-transition.ts`, `plan-cut-policy.ts`. Pure rule files often end in `-policy` (`check-limits-policy.ts`, `plan-hold-policy.ts`). Pass in the data and the clock, return a decision.

**Data access** lives in data modules, not in handlers or React components. The first one is `functions/src/checks-repo.ts`, the place for reading and writing check documents. New check queries go there.

**Handlers** (callables, HTTP routes, schedulers) sit between the two. A handler does four things:

1. Validate the input.
2. Authorise with the account helpers: `resolveAccount`, `resolveAccountId` and `requireAccountOwner` in `functions/src/team-access.ts`, and `requireAdmin` in `functions/src/require-admin.ts`. Never trust a `userId` from the payload.
3. Call rules and data modules.
4. Return a result or throw `HttpsError`.

**Frontend:** components and pages do not import `firebase/firestore`. Reads go through hooks in `src/hooks/` (for example `useChecks.ts`). Callables go through `httpsCallable` from `src/lib/callable.ts`, never straight from `firebase/functions`, because the wrapper adds the team `accountId`. Pure frontend logic lives in `src/lib/`.

No interface per class. No extra packages or projects for layers. Do not fight Firebase or Vite conventions.

## 3. DRY

- Share real duplicates: types, ownership checks, validation.
- Do not merge things that only look alike. Two rules that change for different reasons stay apart.
- One deliberate duplicate: the MCP tool catalog in `functions/src/mcp-tools.ts` mirrors `src/tools.ts` in the `exit1.dev.mcp` repo. Change one, change the other. `npm run check:catalog` in that repo fails CI on drift.

## 4. Conventions

- Backend file names are kebab-case (`alert-email.ts`).
- Callable names start with a verb (`addCheck`, `listApiKeys`, `revokeApiKey`).
- Callable errors are `HttpsError` with a proper code.
- Log with `firebase-functions/logger`, not `console`.
- Constants (memory, timeouts, limits, tiers) live in `functions/src/config.ts`.
- BigQuery only through `createBigQuery()` from `functions/src/bigquery-client.ts`, and every query has a lower time bound.
- Strict TypeScript in all three parts. Avoid `any`.
- Tests use `node:test` and sit next to the code in `__tests__` (`functions/src/__tests__`, `vps/src/__tests__`, `src/lib/__tests__`). Every pure rule module gets a test.
- Run backend tests with `npm test` in `functions/` and in `vps/`.

## 5. Cost rule

Before shipping anything that adds a BigQuery query, a Firestore read or write path, a polling loop or a scheduled job, write its cost in the commit message: **cost per call × calls per day**. Dry-run BigQuery queries to get real bytes.

- `check_history_new` is clustered, but its day partitions are too small for clustering to prune. A query costs about (days scanned) × (9 MB for a few columns). Every query needs a lower time bound, including "last row before X" lookups.
- Use `createBigQuery()`, never `new BigQuery()`. It caps every query at 5 GiB billed. Pass `maximumBytesBilled` only when a query truly needs more.
- Free tiers hide growth until month end: BigQuery 1 TiB a month, Cloud Run 180k vCPU-seconds a month, Firestore 50k reads and 20k writes a day.
- `functions/src/cost-watch.ts` mails the owner each day when a service, function or query shape doubles, or a free tier is on course to run out.

## 6. Change gradually

When you touch a file that breaks these rules, improve the part you touch. No big rewrites without asking the owner. Keep wire contracts backward compatible: old browser tabs, the public API and the MCP package keep working.

Known gaps: parts of the code do not follow sections 1 and 2 yet. The list and the order of work are in `docs/structure-and-deploy-plan.md` (a local file, `docs/` is gitignored).

## 7. Deploy

- **Functions:** `npm run deploy:changed` in `functions/`. Never a full `firebase deploy --only functions` and never the root `npm run deploy`: a full deploy runs into Google's write quota.
- **Alert code** (anything the runner imports from `functions/lib`, such as `alert*.ts`, `status-transition.ts`, `ssl-alert-state.ts`) also needs a VPS rebuild on **both** regions. A functions deploy alone leaves the runners on the old code.
- **VPS:** `vps/ops/deploy.sh`, installed on each box as `/opt/exit1/deploy.sh`. It pauses checks around the restart. See `vps/ops/README.md`.
- When testing deploy tooling, use `npm run deploy:changed -- --dry-run`. Never start a live deploy to verify a script.

## 8. Also

- The app is dark-mode only. Edit the `.dark` tokens in `src/style.css`. The `:root` light palette is dead code.
- The contact email is `connect@exit1.dev`, not `support@`.
- No em dashes, en dashes or double hyphens as punctuation, anywhere: code comments, UI strings, commits, docs, email. Rewrite the sentence with a comma, a colon, parentheses or a full stop. Write ranges with "to".
