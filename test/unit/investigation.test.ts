// The finding application and fixture investigation, one test per
// behaviour in the ticket's Evidence section. Real shared snapshots on a
// temporary copy of test/fixtures/scenarios/investigation; validation and review
// are the published stand-ins with scripted behaviour.
import * as assert from 'node:assert/strict';
import { unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type {
	ApplicationViewState,
	CandidateValidation,
	FindingApplication,
	InvestigationRequest,
	InvestigationService,
	Provenance,
	SmellDocumentation,
} from '../../src/domain';
import { FakeFindingsStore } from '../../src/domain/testing/fakeFindingsStore';
import { ReviewStandIn, ValidationStandIn } from '../../src/application/standIn';
import { REQUIRED_CANDIDATE_CHECKS } from '../../src/application/validation';
import { createFindingApplication } from '../../src/investigation/application';
import {
	FixtureInvestigation,
	fixtureApplication,
	loadFixture,
	type FixtureControls,
	type PreparedFixture,
} from '../../src/investigation/fixture';
import { SourceSnapshots } from '../../src/snapshots';
import { pythonFinding, pythonWorkspace } from '../shared/python';

// From out/test/unit back to the repository's fixture area.
const FIXTURE_DIR = path.resolve(__dirname, '../../../test/fixtures/scenarios/investigation');

const passingChecks = new ValidationStandIn((request) =>
	Promise.resolve({
		status: 'passed',
		request,
		candidateFindings: [],
		scope: 'completeCandidate',
		checks: REQUIRED_CANDIDATE_CHECKS.map((id) => ({ id, name: id, required: true, status: 'passed' as const })),
	}),
);

// Reads a view's kind without narrowing the live state for later reads.
const kindOf = (view: { readonly kind: string }): string => view.kind;

const reviewKind = (state: ApplicationViewState): string | undefined => state.review?.kind;

function until(
	app: FindingApplication,
	predicate: (state: ApplicationViewState) => boolean,
	what: string,
): Promise<ApplicationViewState> {
	if (predicate(app.state)) return Promise.resolve(app.state);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			subscription.dispose();
			reject(new Error(`Timed out waiting for ${what}.`));
		}, 2_000);
		const subscription = app.onDidChange((state) => {
			if (!predicate(state)) return;
			clearTimeout(timer);
			subscription.dispose();
			resolve(state);
		});
	});
}

// Counts runs and records requests; producer and provenance can be changed
// mid-test to stand for a changed fixture, recipe or model.
class SpyInvestigation implements InvestigationService {
	readonly requests: InvestigationRequest[] = [];
	producerSuffix = '';
	model: string | undefined;
	constructor(private readonly inner: FixtureInvestigation) {}
	get producer() {
		return this.inner.producer + this.producerSuffix;
	}
	provenanceFor(request: InvestigationRequest): Provenance {
		const provenance = this.inner.provenanceFor(request);
		return this.model === undefined ? provenance : { ...provenance, model: this.model };
	}
	run(...args: Parameters<InvestigationService['run']>) {
		this.requests.push(args[0]);
		return this.inner.run(...args);
	}
}

suite('Finding application with fixture investigation', () => {
	let fixture: PreparedFixture;
	let workspace: Awaited<ReturnType<typeof pythonWorkspace>>;
	let snapshots: SourceSnapshots;
	let app: FindingApplication | undefined;
	const store = new FakeFindingsStore();

	suiteSetup(async () => {
		fixture = await loadFixture(FIXTURE_DIR);
	});
	setup(async () => {
		workspace = await pythonWorkspace(Object.fromEntries(fixture.sources));
		snapshots = new SourceSnapshots();
	});
	teardown(async () => {
		app?.dispose();
		app = undefined;
		snapshots.dispose();
		await workspace.dispose();
	});

	const source = (name: string): string => fixture.sources.get(name) ?? '';
	const orders = () => pythonFinding(workspace.root, 'orders.py', 7);
	const cli = () => pythonFinding(workspace.root, 'cli.py', 8);
	const compose = (
		options: { controls?: FixtureControls; validator?: ValidationStandIn; reviewer?: ReviewStandIn } = {},
	) => {
		const { validator, reviewer, controls } = options;
		app = fixtureApplication({
			fixture,
			root: workspace.root,
			...(controls ? { controls } : {}),
			...(validator ? { validator: () => validator } : {}),
			...(reviewer ? { reviewer: () => reviewer } : {}),
		})({ store, snapshots });
		return app;
	};
	const spied = (controls: FixtureControls = {}) => {
		const spy = new SpyInvestigation(new FixtureInvestigation(fixture, workspace.root, snapshots, controls));
		app = createFindingApplication({
			store,
			snapshots,
			investigation: spy,
			validator: new ValidationStandIn(),
			reviewer: new ReviewStandIn(),
			navigate: () => Promise.resolve(),
		});
		return { app, spy };
	};
	// The shared editor snapshots report file events; these tests stand in.
	const change = async (name: string, content: string) => {
		await writeFile(workspace.file(name), content);
		snapshots.invalidate(workspace.file(name));
	};

	test('Explain and Suggest change are independent operations', async () => {
		const { app, spy } = spied();
		app.select(orders());
		await app.suggest();
		assert.equal(kindOf(app.state.explanation), 'idle');
		assert.equal(kindOf(app.state.suggestion), 'completed');
		const first = spy.requests[0];
		assert.ok(first.operation === 'suggest' && first.basedOn === undefined);

		await app.explain();
		const explained = app.state.explanation;
		assert.ok(explained.kind === 'completed' && explained.result.kind === 'conclusion');
		await app.suggest();
		const second = spy.requests[2];
		// A current conclusion is passed on unchanged, not required.
		assert.ok(second.operation === 'suggest' && second.basedOn?.explanation === explained.result);
	});

	test('Explain of a Ruff or Reek finding neither waits for nor fails on documentation; other analyzers and Suggest change still need it', async () => {
		class NoDocumentation extends FakeFindingsStore {
			calls = 0;
			override documentation(): Promise<SmellDocumentation> {
				this.calls += 1;
				return Promise.reject(new Error('ruff rule failed.'));
			}
		}
		const failing = new NoDocumentation();
		const spy = new SpyInvestigation(new FixtureInvestigation(fixture, workspace.root, snapshots));
		const application = createFindingApplication({
			store: failing,
			snapshots,
			investigation: spy,
			validator: new ValidationStandIn(),
			reviewer: new ReviewStandIn(),
			navigate: () => Promise.resolve(),
		});
		app = application;
		application.select(orders());
		await application.explain();
		assert.equal(failing.calls, 0);
		assert.equal(kindOf(application.state.explanation), 'completed');
		const explained = spy.requests[0];
		assert.ok(explained.operation === 'explain' && explained.documentation === undefined);

		// Suggest change keeps the documentation for the analyzer version.
		await application.suggest();
		assert.equal(failing.calls, 1);
		assert.equal(kindOf(application.state.suggestion), 'failed');
		assert.equal(spy.requests.length, 1);

		const reek = orders();
		application.select({ ...reek, smellType: { ...reek.smellType, analyzer: 'reek', analyzerName: 'Reek' } });
		await application.explain();
		assert.equal(failing.calls, 1);
		assert.equal(kindOf(application.state.explanation), 'completed');
		assert.equal(spy.requests.length, 2);
		const reekExplained = spy.requests[1];
		assert.ok(reekExplained.operation === 'explain' && reekExplained.documentation === undefined);

		// An analyzer without the v3f prompt (a made-up one) still needs its documentation.
		const other = orders();
		application.select({ ...other, smellType: { ...other.smellType, analyzer: 'example', analyzerName: 'Example' } });
		await application.explain();
		assert.equal(failing.calls, 2);
		assert.equal(kindOf(application.state.explanation), 'failed');
		assert.equal(spy.requests.length, 2);
	});

	test('conclusions, declines and no-change outcomes carry evidence and uncertainty', async () => {
		const app = compose();
		app.select(orders());
		await app.explain();
		const conclusion = app.state.explanation;
		assert.ok(conclusion.kind === 'completed' && conclusion.result.kind === 'conclusion' && conclusion.current);
		assert.deepEqual(
			conclusion.result.evidence.map((entry) => path.basename(entry.file)),
			['orders.py', 'log_setup.py'],
		);
		assert.notEqual(conclusion.result.uncertainty, '');
		assert.equal(conclusion.result.provenance.model, 'fixture:prepared');

		app.select(cli());
		await app.explain();
		await app.suggest();
		const { explanation, suggestion } = app.state;
		// A decline and a no-change outcome are completed results, not failures.
		assert.ok(explanation.kind === 'completed' && explanation.result.kind === 'decline');
		assert.ok(explanation.result.evidence.length > 0 && explanation.result.uncertainty !== '');
		assert.ok(suggestion.kind === 'completed' && suggestion.result.kind === 'noChange');
		assert.ok(suggestion.result.evidence.length > 0 && suggestion.result.uncertainty !== '');
		assert.equal(app.state.canPreview, false);
	});

	test('progress shows the prepared steps as they run', async () => {
		const app = compose();
		const seen: string[] = [];
		app.onDidChange((state) => {
			if (state.explanation.kind === 'running')
				seen.push(state.explanation.steps.map((step) => `${step.target}:${step.status}`).join(','));
		});
		app.select(orders());
		await app.explain();
		assert.deepEqual(seen, [
			'',
			'orders.py:4-9:running',
			'orders.py:4-9:succeeded',
			'orders.py:4-9:succeeded,logger:running',
			'orders.py:4-9:succeeded,logger:succeeded',
			'orders.py:4-9:succeeded,logger:succeeded,log_setup.py:1-3:running',
			'orders.py:4-9:succeeded,logger:succeeded,log_setup.py:1-3:succeeded',
		]);
	});

	test('cancellation keeps completed steps and nothing becomes actionable', async () => {
		const app = compose({ controls: { stepDelayMs: 40 }, validator: passingChecks });
		app.select(orders());
		const running = app.suggest();
		await until(
			app,
			(state) => state.suggestion.kind === 'running' && state.suggestion.steps.length === 2,
			'the second step',
		);
		app.cancel();
		await running;
		const view = app.state.suggestion;
		assert.ok(view.kind === 'cancelled');
		assert.deepEqual(
			view.steps.map((step) => step.status),
			['succeeded', 'cancelled'],
		);
		assert.equal(app.state.validation, undefined);
		assert.equal(app.state.canPreview, false);
	});

	test('switching findings cancels, and a late result is rejected', async () => {
		// The producer ignores cancellation and resolves with a full result.
		const app = compose({ controls: { stepDelayMs: 20, ignoreCancellation: true } });
		app.select(orders());
		const late = app.explain();
		await until(app, (state) => state.explanation.kind === 'running' && state.explanation.steps.length > 0, 'progress');
		app.select(cli());
		await late;
		assert.equal(app.state.finding?.file, workspace.file('cli.py'));
		assert.equal(kindOf(app.state.explanation), 'idle');

		// The same within one finding: a superseded run cannot replace a newer one.
		const superseded = app.explain();
		await until(app, (state) => state.explanation.kind === 'running' && state.explanation.steps.length > 0, 'progress');
		const newer = app.suggest();
		await superseded;
		assert.equal(kindOf(app.state.explanation), 'cancelled');
		await newer;
		assert.equal(kindOf(app.state.explanation), 'cancelled');
		assert.equal(kindOf(app.state.suggestion), 'completed');
	});

	test('fixtures answer only for their prepared findings and unchanged sources', async () => {
		const app = compose();
		const failed = async (finding: ReturnType<typeof orders>, detail: RegExp) => {
			app.select(finding);
			await app.explain();
			const view = app.state.explanation;
			assert.ok(
				view.kind === 'failed',
				`expected a failed investigation for ${finding.file}:${finding.range.start.line}`,
			);
			assert.match(view.message, detail);
			assert.match(view.message, /Try Explain again\./);
		};
		await failed(pythonFinding(workspace.root, 'orders.py', 8), /no prepared result/);
		await failed({ ...orders(), workspaceFolder: path.dirname(workspace.root) }, /no prepared result/);
		await change('log_setup.py', 'import logging\n\nlogger = logging.getLogger("other")\n');
		await failed(orders(), /log_setup\.py differs from the prepared fixture source/);
	});

	test('completed results are reused only while producer, provenance and snapshots match', async () => {
		const { app, spy } = spied();
		app.select(orders());
		await app.explain();
		await app.explain();
		assert.equal(spy.requests.length, 1);
		// Reopening a finding shows its current result again.
		app.select(cli());
		app.select(orders());
		await until(app, (state) => state.explanation.kind === 'completed', 'the reused explanation');
		assert.equal(spy.requests.length, 1);

		spy.model = 'fixture:other-model';
		await app.explain();
		assert.equal(spy.requests.length, 2);
		spy.producerSuffix = ':other';
		await app.explain();
		assert.equal(spy.requests.length, 3);
		await app.explain();
		assert.equal(spy.requests.length, 3);
		// Same content, new revision: a saved or reverted file is not reused.
		snapshots.invalidate(workspace.file('orders.py'));
		await app.explain();
		assert.equal(spy.requests.length, 4);
	});

	test('evidence-only changes and deletion outdate results and block review', async () => {
		const app = compose({ validator: passingChecks });
		app.select(orders());
		await app.explain();
		await app.suggest();
		await until(app, (state) => state.canPreview, 'a reviewable suggestion');

		// log_setup.py is evidence, not an edit target.
		await change('log_setup.py', `${source('log_setup.py')}\n`);
		const { explanation, suggestion, canPreview } = app.state;
		assert.ok(explanation.kind === 'completed' && !explanation.current);
		assert.ok(suggestion.kind === 'completed' && !suggestion.current);
		assert.equal(canPreview, false);
		await assert.rejects(app.preview(), /current suggested change/);

		await unlink(workspace.file('log_setup.py'));
		snapshots.invalidate(workspace.file('log_setup.py'));
		await app.suggest();
		const fresh = app.state.suggestion;
		assert.ok(fresh.kind === 'failed' && fresh.message.includes('log_setup.py'));
		assert.equal(app.state.canPreview, false);
	});

	test('switching findings when a suggestion arrives skips validation of the old suggestion', async () => {
		let checks = 0;
		const validator = new ValidationStandIn((request, signal) => {
			checks++;
			return passingChecks.validate(request, signal);
		});
		const app = compose({ validator });
		app.select(orders());
		const other = cli();
		const listener = app.onDidChange(({ suggestion }) => {
			if (suggestion.kind === 'completed') app.select(other);
		});
		try {
			await app.suggest();
			assert.equal(app.state.finding, other);
			assert.equal(app.state.validation, undefined);
			assert.equal(checks, 0);
		} finally {
			listener.dispose();
		}
	});

	test('validation and review outcomes drive preview through the stand-ins', async () => {
		// Default stand-ins never claim success: checks not run, review blocked.
		const blocked = compose();
		blocked.select(orders());
		await blocked.suggest();
		const notRun = await until(blocked, (state) => state.validation !== undefined, 'checks');
		const suggestion = notRun.suggestion;
		assert.ok(suggestion.kind === 'completed' && suggestion.result.kind === 'suggested');
		// The fixture supplies the proposal only, never check results.
		assert.deepEqual(
			suggestion.result.change.edits.map((edit) => edit.checks),
			[[]],
		);
		assert.ok(notRun.validation?.checks.every((check) => check.status === 'notRun'));
		assert.equal(notRun.canPreview, false);
		blocked.dispose();

		const failedChecks = new ValidationStandIn((request) =>
			passingChecks.validate(request, new AbortController().signal).then((result): CandidateValidation => ({
				...result,
				status: 'failed',
				checks: result.checks.map((check) =>
					check.id === 'syntax' ? { ...check, status: 'failed', detail: 'invalid syntax' } : check,
				),
			})),
		);
		const failing = compose({ validator: failedChecks });
		failing.select(orders());
		await failing.suggest();
		assert.equal((await until(failing, (state) => state.validation !== undefined, 'checks')).canPreview, false);
		failing.dispose();

		// A validator that throws once: the incomplete result is not reused,
		// so the next request for the same unchanged suggestion checks again.
		let attempts = 0;
		const flaky = new ValidationStandIn((request, signal) =>
			++attempts === 1
				? Promise.reject(new Error('ruff busy'))
				: attempts === 2
					? // An early failure that reports no checks at all.
						Promise.resolve({
							status: 'failed',
							request,
							candidateFindings: [],
							scope: 'completeCandidate',
							checks: [],
						})
					: passingChecks.validate(request, signal),
		);
		const retrying = compose({ validator: flaky });
		retrying.select(orders());
		await retrying.suggest();
		const thrown = await until(retrying, (state) => state.validation !== undefined, 'checks');
		assert.ok(thrown.validation?.checks.every((check) => check.status === 'notRun') && !thrown.canPreview);
		await retrying.suggest();
		const empty = await until(retrying, (state) => state.validation?.checks.length === 0, 'an empty check list');
		assert.equal(empty.canPreview, false);
		await retrying.suggest();
		await until(retrying, (state) => state.canPreview, 'checks run again');
		assert.equal(attempts, 3);
		// Switching findings while preview checks freshness never starts review.
		let reviews = 0;
		const counting = new ReviewStandIn(() => {
			reviews++;
			return Promise.resolve({ kind: 'failed', detail: 'unexpected' });
		});
		retrying.dispose();
		const switching = compose({ validator: passingChecks, reviewer: counting });
		switching.select(orders());
		await switching.suggest();
		await until(switching, (state) => state.canPreview, 'a reviewable suggestion');
		const previewing = switching.preview();
		switching.select(cli());
		await previewing;
		assert.equal(reviews, 0);
		assert.equal(reviewKind(switching.state), undefined);
		switching.dispose();

		// Stands in for native acceptance: the edit lands while review settles.
		const reviewer = new ReviewStandIn(async (request) => {
			const [edit] = request.validation.request.change.edits;
			assert.ok(edit);
			await change('orders.py', edit.replacement);
			return { kind: 'observed', nativeAccepted: true, files: [{ file: edit.file, kind: 'deleted' }] };
		});
		const app = compose({ validator: passingChecks, reviewer });
		app.select(orders());
		await app.suggest();
		await until(app, (state) => state.canPreview, 'a reviewable suggestion');
		// A change the event has not reached yet is still caught at preview time.
		await writeFile(workspace.file('orders.py'), `${source('orders.py')}# edited\n`);
		await app.preview();
		assert.equal(reviewKind(app.state), 'stale');
		assert.equal(app.state.canPreview, false);

		await change('orders.py', source('orders.py'));
		await app.suggest();
		await until(app, (state) => state.canPreview, 'a fresh reviewable suggestion');
		await app.preview();
		assert.equal(reviewKind(app.state), 'observed');
		assert.equal(app.state.canPreview, false);
		reviewer.setSavedOutcome({ kind: 'pending', files: [{ file: workspace.file('orders.py'), status: 'unsaved' }] });
		assert.equal(app.state.savedOutcome?.kind, 'pending');
		// The reviewer announces a reset, and switching findings supersedes
		// its review.
		reviewer.setSavedOutcome(undefined);
		assert.equal(app.state.savedOutcome, undefined);
		const cancelled = reviewer.cancelled;
		app.select(cli());
		assert.equal(reviewer.cancelled, cancelled + 1);
	});
});
