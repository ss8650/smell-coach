// Check each evidence span against a captured snapshot before the model sees it.
// The result depends on every captured file so later edits invalidate explanations and suggestions.
import * as path from 'node:path';
import type {
	ExplainedOutcome,
	EvidenceSpan,
	Finding,
	InvestigationBudget,
	InvestigationProgress,
	InvestigationRequest,
	InvestigationResult,
	InvestigationService,
	InvestigationStep,
	Judge,
	ModelProfile,
	Provenance,
	RecipeSource,
	SnapshotService,
	SnapshotSet,
	SourceSnapshot,
	StepRequest,
	SuggestionBasis,
	SuggestionCallOutcome,
	ToolSurface,
} from '../domain';
import { isStrictlyWithin } from '../domain';
import {
	promptVersionFor,
	provenanceOf,
	runInvestigation,
	runSuggestion,
	SCREENING_BUDGET,
	selectStrategy,
	SUGGESTION_PROMPT_VERSION,
	toSuggestedChange,
	type CurrentFile,
} from '../pipeline';
import { ABORTED, abortable } from '../pipeline/cancellation';
import { contentHash, withoutBom } from '../snapshots';

class StaleEvidence extends Error {}

export interface PipelineInvestigationDeps {
	readonly toolsFor: (workspaceFolder: string) => ToolSurface;
	// Create a fresh judge so format repair cannot replay another investigation’s reply.
	readonly createJudge: (signal: AbortSignal) => Promise<Judge>;
	// Read settings for provenance without creating a judge.
	readonly model: () => ModelProfile;
	readonly recipesFor: (finding: Finding) => RecipeSource;
	readonly snapshots: SnapshotService;
	// Read the text as the snapshot service sees it, including unsaved edits.
	readonly readText: (file: string) => Promise<string>;
	// Explain and Suggest each get the full budget.
	readonly budget?: InvestigationBudget;
	readonly producer?: string;
}

export const PIPELINE_PRODUCER = 'pipeline';

type FailureReason = (InvestigationResult & { readonly kind: 'failed' })['reason'];

export function createPipelineInvestigation(deps: PipelineInvestigationDeps): InvestigationService {
	const budget = deps.budget ?? SCREENING_BUDGET;

	const explainProvenance = (finding: Finding): Provenance => {
		const model = deps.model();
		return provenanceOf(
			selectStrategy(finding.smellType.code, deps.recipesFor(finding), model),
			model,
			promptVersionFor(finding),
		);
	};

	const provenanceFor = (request: InvestigationRequest): Provenance => {
		const explained = explainProvenance(request.finding);
		if (request.operation === 'explain') return explained;
		return {
			...explained,
			promptVersion: SUGGESTION_PROMPT_VERSION,
			basedOn: request.basedOn?.explanation.provenance ?? explained,
		};
	};

	return {
		producer: deps.producer ?? PIPELINE_PRODUCER,
		provenanceFor,
		async run(request, signal, progress) {
			const run = new Run(deps, budget, request, signal, progress, provenanceFor(request));
			const cancelled = () => signal.aborted;
			if (cancelled()) return run.cancelled();
			try {
				return request.operation === 'explain' ? await run.explain() : await run.suggest();
			} catch (error) {
				return cancelled() ? run.cancelled() : run.failed('judgeError', messageOf(error));
			}
		},
	};
}

class Run {
	private steps: readonly InvestigationStep[] = [];
	private readonly captured = new Map<string, SourceSnapshot>();
	private readonly texts = new Map<string, string>();
	private stale: string | undefined;
	private readonly halt = new AbortController();

	constructor(
		private readonly deps: PipelineInvestigationDeps,
		private readonly budget: InvestigationBudget,
		private readonly request: InvestigationRequest,
		private readonly signal: AbortSignal,
		private readonly progress: (value: InvestigationProgress) => void,
		private readonly provenance: Provenance,
	) {
		for (const snapshot of request.dependencies.files) this.captured.set(snapshot.file, snapshot);
	}

	async explain(): Promise<InvestigationResult> {
		const investigated = await this.investigate();
		if (!('pipeline' in investigated)) return investigated;
		const { explanation, evidence } = investigated.pipeline;
		const dependencies = this.dependencies();
		const base = this.base(dependencies);
		if (explanation.kind !== 'conclusion') return { ...base, kind: 'explained', explanation };
		const basis: SuggestionBasis = { explanation, evidence, dependencies };
		return { ...base, kind: 'explained', explanation, basis };
	}

	async suggest(): Promise<InvestigationResult> {
		const { finding } = this.request;
		const recipes = this.deps.recipesFor(finding);
		const withheld = recipes.suggestionWithheld?.(finding.smellType.code);
		if (withheld !== undefined) {
			return {
				...this.base(this.request.dependencies),
				kind: 'suggestion',
				outcome: { kind: 'noChange', reason: withheld, evidence: [], uncertainty: '' },
			};
		}

		let explained: Omit<ExplainedOutcome, 'kind' | 'finding'>;
		let dependencies: SnapshotSet;
		const basis = this.request.operation === 'suggest' ? this.request.basedOn : undefined;
		if (basis !== undefined && (await this.deps.snapshots.isCurrent(basis.dependencies))) {
			const { explanation, evidence } = basis;
			explained = { explanation, evidence, steps: [], provenance: explanation.provenance, formatRepairs: 0 };
			dependencies = mergeSnapshots(this.request.dependencies, basis.dependencies);
		} else {
			const investigated = await this.investigate();
			if (!('pipeline' in investigated)) return investigated;
			explained = investigated.pipeline;
			dependencies = this.dependencies();
		}
		if (this.signal.aborted) return this.cancelled();
		const { explanation } = explained;
		if (explanation.kind === 'decline') {
			return {
				...this.base(dependencies),
				kind: 'suggestion',
				outcome: {
					kind: 'noChange',
					reason: `The explanation concluded the code is best left as it is: ${explanation.reason}`,
					evidence: explanation.evidence,
					uncertainty: explanation.uncertainty,
				},
			};
		}

		const startedAt = Date.now();
		const judge = await this.judge();
		if (!('judge' in judge)) return judge;
		const outcome = await runSuggestion({
			explained: { ...explained, kind: 'explained', finding },
			judge: this.announcing(judge.judge, 'Proposing a change'),
			deadlineMs: this.remaining(startedAt),
			signal: this.signal,
			recipes,
		});
		return this.suggestionResult(outcome, dependencies);
	}

	private async suggestionResult(
		outcome: SuggestionCallOutcome,
		dependencies: SnapshotSet,
	): Promise<InvestigationResult> {
		const base = this.base(dependencies);
		switch (outcome.kind) {
			case 'cancelled':
				return this.cancelled();
			case 'failed':
				return this.failed(outcome.reason, outcome.detail);
			case 'notOffered':
				return {
					...base,
					kind: 'suggestion',
					outcome: { kind: 'noChange', reason: outcome.detail, evidence: [], uncertainty: '' },
				};
			case 'noChange': {
				const { reason, evidence, uncertainty } = outcome;
				return { ...base, kind: 'suggestion', outcome: { kind: 'noChange', reason, evidence, uncertainty } };
			}
			case 'suggested':
				break;
		}
		// Match the snapshot hash before checking edited ranges against the evidence.
		const files = new Map<string, CurrentFile>();
		for (const file of new Set(outcome.edits.map((edit) => edit.file))) {
			const snapshot = dependencies.files.find((entry) => entry.file === file);
			const text = snapshot === undefined ? undefined : await this.readText(file);
			if (snapshot === undefined || text === undefined || contentHash(text) !== snapshot.contentHash) {
				return this.failed('invalidAnswer', `${this.label(file)} changed while the change was being written.`);
			}
			files.set(file, { text, hash: snapshot.contentHash });
		}
		const mapped = toSuggestedChange(outcome, (file) => files.get(file));
		if (!mapped.ok) return this.failed('invalidAnswer', mapped.problem);
		return { ...base, kind: 'suggestion', outcome: { kind: 'suggested', change: mapped.change } };
	}

	private async investigate(): Promise<{ readonly pipeline: ExplainedOutcome } | InvestigationResult> {
		const { finding, documentation } = this.request;
		const startedAt = Date.now();
		const judge = await this.judge();
		if (!('judge' in judge)) return judge;
		const outcome = await runInvestigation({
			finding,
			...(documentation === undefined ? {} : { documentation }),
			strategy: selectStrategy(finding.smellType.code, this.deps.recipesFor(finding), judge.judge.model),
			tools: this.capturing(this.deps.toolsFor(finding.workspaceFolder), finding.workspaceFolder),
			judge: this.announcing(judge.judge, 'Writing the explanation'),
			budget: { ...this.budget, deadlineMs: this.remaining(startedAt) },
			signal: AbortSignal.any([this.signal, this.halt.signal]),
			onStep: (steps) => {
				this.report(steps);
			},
		});
		if (this.signal.aborted) return this.cancelled();
		if (this.stale !== undefined) return this.failed('noEvidence', this.stale);
		switch (outcome.kind) {
			case 'cancelled':
				return this.cancelled();
			case 'failed':
				return this.failed(outcome.reason, outcome.detail);
			case 'explained':
				return { pipeline: outcome };
		}
	}

	// Bound judge setup too, since a pending key lookup may ignore cancellation.
	private async judge(): Promise<{ readonly judge: Judge } | InvestigationResult> {
		const deadline = AbortSignal.timeout(this.budget.deadlineMs);
		const signal = AbortSignal.any([this.signal, deadline]);
		let judge: Judge | typeof ABORTED;
		try {
			judge = await abortable(this.deps.createJudge(signal), signal);
		} catch (error) {
			return this.signal.aborted ? this.cancelled() : this.failed('judgeError', messageOf(error));
		}
		if (judge !== ABORTED) {
			// Reject provider changes during setup so the result is cached under the right model.
			if (judge.model.id === this.provenance.model) return { judge };
			return this.failed('judgeError', 'The model settings changed while this was starting. Try again.');
		}
		return this.signal.aborted
			? this.cancelled()
			: this.failed('deadline', `No model within ${Math.round(this.budget.deadlineMs / 1000)} s.`);
	}

	private announcing(judge: Judge, summary: string): Judge {
		const ours = (step: InvestigationStep) => step.kind === 'other' && step.summary.startsWith(summary);
		return {
			model: judge.model,
			judge: async (request, signal) => {
				const before = this.steps.filter((step) => !ours(step));
				const step = (status: InvestigationStep['status'], text: string): InvestigationStep => ({
					kind: 'other',
					target: judge.model.id,
					summary: `${summary}${text}`,
					status,
				});
				this.report([...before, step('running', '…')]);
				try {
					const reply = await judge.judge(request, signal);
					this.report([...before, step('succeeded', '')]);
					return reply;
				} catch (error) {
					this.report([...before, step(signal.aborted ? 'cancelled' : 'failed', ': no answer')]);
					throw error;
				}
			},
		};
	}

	// Fail the investigation if any evidence cannot be verified against a snapshot.
	private capturing(tools: ToolSurface, workspaceFolder: string): ToolSurface {
		return {
			run: async (request, signal) => {
				const named = fileOf(request);
				if (named !== undefined) {
					const file = path.resolve(workspaceFolder, named);
					// Let the tool report missing files.
					if (isStrictlyWithin(workspaceFolder, file)) await this.capture(file).catch(() => undefined);
				}
				const result = await tools.run(request, signal);
				if (signal.aborted || this.stale !== undefined) return result;
				try {
					for (const span of result.evidence) await this.check(span, workspaceFolder);
					return result;
				} catch (error) {
					this.stale = error instanceof StaleEvidence ? error.message : messageOf(error);
					this.halt.abort();
					return { ...result, status: 'error', summary: this.stale, evidence: [] };
				}
			},
		};
	}

	private async check(span: EvidenceSpan, workspaceFolder: string): Promise<void> {
		const file = path.resolve(workspaceFolder, span.file);
		const changed = () => new StaleEvidence(`${this.label(file)} changed while it was being read. Ask again.`);
		if (!isStrictlyWithin(workspaceFolder, file)) {
			throw new StaleEvidence(`A step returned evidence from ${span.file}, outside the workspace folder.`);
		}
		let text = this.texts.get(file);
		if (text === undefined) {
			let snapshot: SourceSnapshot;
			try {
				snapshot = await this.capture(file);
			} catch (error) {
				throw new StaleEvidence(`${this.label(file)} couldn't be snapshotted: ${messageOf(error)}`);
			}
			text = await this.readText(file);
			if (text === undefined || contentHash(text) !== snapshot.contentHash) throw changed();
			this.texts.set(file, text);
		}
		if (!spanReads(span, text)) throw changed();
	}

	private async capture(file: string): Promise<SourceSnapshot> {
		const held = this.captured.get(file);
		if (held !== undefined) return held;
		const snapshot = (await this.deps.snapshots.capture([file])).files.find((entry) => entry.file === file);
		if (snapshot === undefined) throw new Error('no snapshot was returned');
		// Keep the first capture if another step reached this file while awaiting the snapshot.
		const first = this.captured.get(file) ?? snapshot;
		this.captured.set(file, first);
		return first;
	}

	private async readText(file: string): Promise<string | undefined> {
		try {
			return await this.deps.readText(file);
		} catch {
			return undefined;
		}
	}

	private dependencies(): SnapshotSet {
		return { files: [...this.captured.values()] };
	}

	private base(dependencies: SnapshotSet) {
		return { requestId: this.request.id, provenance: this.provenance, steps: this.steps, dependencies };
	}

	private report(steps: readonly InvestigationStep[]): void {
		this.steps = steps;
		this.progress({ requestId: this.request.id, steps });
	}

	cancelled(): InvestigationResult {
		return { ...this.base(this.dependencies()), kind: 'cancelled' };
	}

	failed(reason: FailureReason, detail: string): InvestigationResult {
		return { ...this.base(this.dependencies()), kind: 'failed', reason, detail };
	}

	private remaining(startedAt: number): number {
		return Math.max(0, this.budget.deadlineMs - (Date.now() - startedAt));
	}

	private label(file: string): string {
		return path.relative(this.request.finding.workspaceFolder, file) || file;
	}
}

function fileOf(request: StepRequest): string | undefined {
	return 'file' in request ? request.file : undefined;
}

// Compare evidence with tool-normalized line endings and BOM handling. A cut span can match a prefix.
function spanReads(span: EvidenceSpan, text: string): boolean {
	const lines = withoutBom(text).split(/\r?\n/);
	if (span.startLine < 1 || span.endLine < span.startLine || span.endLine > lines.length) return false;
	const shown = lines.slice(span.startLine - 1, span.endLine).join('\n');
	const seen = span.startLine === 1 ? withoutBom(span.text) : span.text;
	return span.cutLastLine === true ? shown.startsWith(seen) : shown === seen;
}

// The earlier capture of a file wins: if it changed since, isCurrent() fails.
function mergeSnapshots(first: SnapshotSet, second: SnapshotSet): SnapshotSet {
	const files = new Map(first.files.map((snapshot) => [snapshot.file, snapshot]));
	for (const snapshot of second.files) if (!files.has(snapshot.file)) files.set(snapshot.file, snapshot);
	return { files: [...files.values()] };
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
