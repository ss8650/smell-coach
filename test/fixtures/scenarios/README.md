# Scenario fixtures

Use `test/shared/python.ts` to create isolated Python workspaces. Fixture
investigation belongs behind `InvestigationService`; it never supplies passing
validation badges. Real validation and native review run on those workspaces.

Each area has its own fixtures here: `investigation/`, `panel/`,
`validation/`, `review/` and `integration/`.

Tests instantiate `ApplicationStandIn` with prepared `ApplicationViewState`
and explicit handlers, or inject a real application through
`activateWithServices(context, { createApplication(services) { ... } })`.
That factory receives the extension's real store, one `EditorSnapshots`
instance and its `NativeSnapshotGuards`. Inject fixture investigation and real
validation/review there. It runs in the Extension Host, outside the panel.

Development composition lives in `src/development.ts`, bundled
separately as `dist/development.js` and left out of the VSIX. Outside
production mode, `SMELL_COACH_FIXTURE=<fixture directory>` composes fixture
investigation with real validation and native review; `npm run
fixture:workspace` prepares a matching workspace from `integration/`, which
`test/integration/` also runs on. The harness selects a
fixture root/scenario and verifies that workspace before supplying its prepared
results. Default activation supplies no prepared investigation results. There
is no production provider setting, fixture API server or scenario selector in
the panel.
