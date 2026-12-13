// Fixture answers apply only to matching findings and prepared source content.
// The injected validator still checks every proposed edit.
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as z from 'zod';
import type {
	ApplicationServices,
	EvidenceReference,
	Explanation,
	Finding,
	FindingApplication,
	FindingsStore,
	InvestigationOperation,
	InvestigationRequest,
	InvestigationResult,
	InvestigationService,
	InvestigationStep,
	Provenance,
	SnapshotService,
	SnapshotSet,
	SuggestionOutcome,
} from '../domain';
import { ReviewStandIn, ValidationStandIn } from '../application/standIn';
import { contentHash } from '../snapshots';
import { createFindingApplication } from './application';

// Paths are relative to the fixture root.
const fixtureRange = z.object({ file: z.string(), startLine: z.int().positive(), endLine: z.int().positive() });
const supported = { evidence: z.array(fixtureRange), uncertainty: z.string() };

const fixtureOutcome = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('conclusion'), text: z.string(), ...supported }),
	z.object({ kind: z.literal('decline'), reason: z.string(), ...supported }),
	z.object({
		kind: z.literal('suggested'),
		reason: z.string(),
		...supported,
		// The whole new content of each edited file, read from a fixture file.
		edits: z.array(z.object({ file: z.string(), replacementFrom: z.string() })),
	}),
	z.object({ kind: z.literal('noChange'), reason: z.string(), ...supported }),
]);

const fixtureScenario = z.object({
	id: z.string(),
	operation: z.enum(['explain', 'suggest']),
	finding: z.object({ code: z.string(), file: z.string(), line: z.int().positive() }),
	steps: z.array(
		z.object({
			kind: z.enum(['readRange', 'search', 'definition', 'references', 'listFiles', 'other']),
			target: z.string(),
			summary: z.string(),
		}),
	),
	outcome: fixtureOutcome,
});

const fixtureFile = z.object({
	producer: z.string(),
	version: z.number(),
	sources: z.array(z.string()),
	scenarios: z.array(fixtureScenario),
});

export type FixtureRange = z.infer<typeof fixtureRange>;
export type FixtureOutcome = z.infer<typeof fixtureOutcome>;
export type FixtureScenario = z.infer<typeof fixtureScenario>;

export interface PreparedFixture {
	readonly producer: string;
	readonly version: number;
	// Relative path to the prepared text. Only these files are supported input.
	readonly sources: ReadonlyMap<string, string>;
	// Replacement text by fixture-relative path.
	readonly replacements: ReadonlyMap<string, string>;
	readonly scenarios: readonly FixtureScenario[];
}

export const FIXTURE_FILE = 'fixture.json';

export async function loadFixture(directory: string): Promise<PreparedFixture> {
	const parsed = fixtureFile.safeParse(JSON.parse(await readFile(path.join(directory, FIXTURE_FILE), 'utf8')));
	if (!parsed.success) {
		throw new Error(`${FIXTURE_FILE} is not a valid fixture:\n${z.prettifyError(parsed.error)}`);
	}
	const { producer, version, scenarios } = parsed.data;
	const text = async (file: string) => [file, await readFile(path.join(directory, file), 'utf8')] as const;
	const sources = new Map(await Promise.all(parsed.data.sources.map(text)));
	const replacementFiles = scenarios.flatMap((scenario) =>
		scenario.outcome.kind === 'suggested' ? scenario.outcome.edits.map((edit) => edit.replacementFrom) : [],
	);
	const replacements = new Map(await Promise.all([...new Set(replacementFiles)].map(text)));
	for (const scenario of scenarios) {
		const files = [scenario.finding.file, ...referencedFiles(scenario.outcome)];
		const missing = files.find((file) => !sources.has(file));
		if (missing !== undefined) throw new Error(`Scenario ${scenario.id} uses ${missing}, which is not a source.`);
	}
	return { producer, version, sources, replacements, scenarios };
}

const referencedFiles = (outcome: FixtureOutcome): string[] => [
	...outcome.evidence.map((range) => range.file),
	...(outcome.kind === 'suggested' ? outcome.edits.map((edit) => edit.file) : []),
];

export interface FixtureControls {
	// Scenario IDs that may answer; all of them when omitted. With several for
	// the same finding and operation, the first listed in fixture.json wins.
	readonly scenarios?: readonly string[];
	readonly stepDelayMs?: number;
	readonly failure?: {
		readonly afterSteps: number;
		readonly reason: (InvestigationResult & { kind: 'failed' })['reason'];
		readonly detail: string;
	};
	// Simulate a producer that ignores cancellation so tests can check rejection of late results.
	readonly ignoreCancellation?: boolean;
}

export class FixtureInvestigation implements InvestigationService {
	readonly producer: string;

	constructor(
		private readonly fixture: PreparedFixture,
		private readonly root: string,
		private readonly snapshots: SnapshotService,
		private readonly controls: FixtureControls = {},
	) {
		this.producer = fixture.producer;
	}

	provenanceFor(request: InvestigationRequest): Provenance {
		const scenario = this.scenarioFor(request.finding, request.operation);
		const base = {
			strategy: 'codeDirected',
			recipeVersion: this.fixture.version,
			model: 'fixture:prepared',
			modelSteps: 0,
			promptVersion: 'fixture-v1',
		} as const;
		const recipe = (id: string | undefined) => `fixture:${id ?? 'unmatched'}`;
		if (request.operation === 'explain') return { ...base, recipe: recipe(scenario?.id) };
		const explained = this.scenarioFor(request.finding, 'explain');
		return { ...base, recipe: recipe(scenario?.id), basedOn: { ...base, recipe: recipe(explained?.id) } };
	}

	async run(
		request: InvestigationRequest,
		signal: AbortSignal,
		progress: (value: { requestId: string; steps: readonly InvestigationStep[] }) => void,
	): Promise<InvestigationResult> {
		const requestId = request.id;
		const provenance = this.provenanceFor(request);
		const cancelled = (): boolean => signal.aborted && this.controls.ignoreCancellation !== true;
		const ended = (
			steps: readonly InvestigationStep[],
			end:
				| { kind: 'cancelled' }
				| { kind: 'failed'; reason: 'noEvidence' | 'deadline' | 'invalidAnswer' | 'judgeError'; detail: string },
			dependencies: SnapshotSet = request.dependencies,
		): InvestigationResult => ({ requestId, provenance, steps, dependencies, ...end });

		if (cancelled()) return ended([], { kind: 'cancelled' });
		const scenario = this.scenarioFor(request.finding, request.operation);
		if (scenario === undefined) {
			return ended([], {
				kind: 'failed',
				reason: 'noEvidence',
				detail: 'Fixture investigation has no prepared result for this finding.',
			});
		}
		// Capture dependencies before replaying steps.
		const files = [scenario.finding.file, ...referencedFiles(scenario.outcome)];
		let dependencies: SnapshotSet;
		try {
			dependencies = await this.snapshots.capture(files.map((file) => this.absolute(file)));
		} catch (error) {
			return ended([], {
				kind: 'failed',
				reason: 'noEvidence',
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		const changed = files.find((file) => {
			const snapshot = dependencies.files.find((entry) => entry.file === this.absolute(file));
			return snapshot?.contentHash !== contentHash(this.fixture.sources.get(file) ?? '');
		});
		if (changed !== undefined) {
			return ended([], {
				kind: 'failed',
				reason: 'noEvidence',
				detail: `${changed} differs from the prepared fixture source, so no prepared result applies.`,
			});
		}

		const done: InvestigationStep[] = [];
		for (const step of scenario.steps) {
			const { failure } = this.controls;
			if (failure !== undefined && done.length >= failure.afterSteps) {
				return ended([...done], { kind: 'failed', reason: failure.reason, detail: failure.detail }, dependencies);
			}
			progress({ requestId, steps: [...done, { ...step, status: 'running' }] });
			await delay(this.controls.stepDelayMs ?? 0, this.controls.ignoreCancellation ? undefined : signal);
			if (cancelled()) return ended([...done, { ...step, status: 'cancelled' }], { kind: 'cancelled' }, dependencies);
			done.push({ ...step, status: 'succeeded' });
			progress({ requestId, steps: [...done] });
		}
		const { failure } = this.controls;
		if (failure !== undefined) {
			return ended([...done], { kind: 'failed', reason: failure.reason, detail: failure.detail }, dependencies);
		}
		const base = { requestId, provenance, steps: done, dependencies };
		const finding = request.finding;
		const outcome = scenario.outcome;
		const evidence = outcome.evidence.map((range) => this.reference(range));
		switch (outcome.kind) {
			case 'conclusion':
			case 'decline': {
				const explanation: Explanation =
					outcome.kind === 'conclusion'
						? {
								kind: 'conclusion',
								finding,
								provenance,
								evidence,
								uncertainty: outcome.uncertainty,
								text: outcome.text,
							}
						: {
								kind: 'decline',
								finding,
								provenance,
								evidence,
								uncertainty: outcome.uncertainty,
								reason: outcome.reason,
							};
				if (explanation.kind === 'decline') return { ...base, kind: 'explained', explanation };
				const spans = outcome.evidence.map((range) => ({ ...this.reference(range), text: this.lines(range) }));
				return { ...base, kind: 'explained', explanation, basis: { explanation, evidence: spans, dependencies } };
			}
			case 'noChange': {
				const result: SuggestionOutcome = {
					kind: 'noChange',
					reason: outcome.reason,
					evidence,
					uncertainty: outcome.uncertainty,
				};
				return { ...base, kind: 'suggestion', outcome: result };
			}
			case 'suggested': {
				const edits = outcome.edits.map((edit) => ({
					file: this.absolute(edit.file),
					originalHash: contentHash(this.fixture.sources.get(edit.file) ?? ''),
					replacement: this.fixture.replacements.get(edit.replacementFrom) ?? '',
					checks: [],
				}));
				return {
					...base,
					kind: 'suggestion',
					outcome: {
						kind: 'suggested',
						change: { finding, provenance, evidence, uncertainty: outcome.uncertainty, reason: outcome.reason, edits },
					},
				};
			}
		}
	}

	private scenarioFor(finding: Finding, operation: InvestigationOperation): FixtureScenario | undefined {
		if (path.resolve(finding.workspaceFolder) !== path.resolve(this.root)) return undefined;
		const file = path.relative(this.root, finding.file).split(path.sep).join('/');
		const enabled = this.controls.scenarios;
		return this.fixture.scenarios.find(
			(scenario) =>
				scenario.operation === operation &&
				scenario.finding.code === finding.smellType.code &&
				scenario.finding.file === file &&
				scenario.finding.line === finding.range.start.line &&
				(enabled === undefined || enabled.includes(scenario.id)),
		);
	}

	private absolute(file: string): string {
		return path.resolve(this.root, file);
	}

	private reference(range: FixtureRange): EvidenceReference {
		return { file: this.absolute(range.file), startLine: range.startLine, endLine: range.endLine };
	}

	private lines(range: FixtureRange): string {
		const lines = (this.fixture.sources.get(range.file) ?? '').split('\n');
		return lines.slice(range.startLine - 1, range.endLine).join('\n') + '\n';
	}
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener('abort', done);
	});
}

export interface CompositionServices {
	readonly store: FindingsStore;
	readonly snapshots: SnapshotService;
}

export interface FixtureCompositionOptions {
	readonly fixture: PreparedFixture;
	readonly root: string;
	readonly controls?: FixtureControls;
	// Without injected validation or review, the stand-ins never report success.
	readonly validator?: (services: CompositionServices) => ApplicationServices['validator'];
	readonly reviewer?: (services: CompositionServices) => ApplicationServices['reviewer'];
	readonly navigate?: ApplicationServices['navigate'];
}

export function fixtureApplication(
	options: FixtureCompositionOptions,
): (services: CompositionServices) => FindingApplication {
	return (services) => {
		const reviewer = options.reviewer?.(services) ?? new ReviewStandIn();
		const application = createFindingApplication({
			store: services.store,
			snapshots: services.snapshots,
			investigation: new FixtureInvestigation(options.fixture, options.root, services.snapshots, options.controls),
			validator: options.validator?.(services) ?? new ValidationStandIn(),
			reviewer,
			navigate:
				options.navigate ?? (() => Promise.reject(new Error('Evidence navigation is not configured in this build.'))),
		});
		return {
			get state() {
				return application.state;
			},
			onDidChange: application.onDidChange,
			select: (finding) => {
				application.select(finding);
			},
			explain: () => application.explain(),
			suggest: () => application.suggest(),
			cancel: () => {
				application.cancel();
			},
			preview: () => application.preview(),
			revealEvidence: (evidence) => application.revealEvidence(evidence),
			dispose: () => {
				application.dispose();
				reviewer.dispose();
			},
		};
	};
}
