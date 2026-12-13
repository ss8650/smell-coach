// An in-memory FindingsStore with sample findings, for testing the tree,
// panel, diagnostics and status bar without Ruff. Tests only: extension.ts
// uses the real analysis service. Sample data mirrors the fixture workspace's
// smell types; its documentation text is placeholder, not Ruff's.
import * as path from 'node:path';
import type { Finding, SmellDocumentation, SmellType } from '../finding';
import type { AnalysisStatus, Disposable, Event, FileState, FindingsStore, SavedAnalysisRecord } from '../store';

export class Emitter<T> implements Disposable {
	private listeners = new Set<(event: T) => void>();

	readonly event: Event<T> = (listener) => {
		this.listeners.add(listener);
		return {
			dispose: () => {
				this.listeners.delete(listener);
			},
		};
	};

	fire(event: T): void {
		for (const listener of [...this.listeners]) {
			listener(event);
		}
	}

	dispose(): void {
		this.listeners.clear();
	}
}

const smellType = (code: string, name: string, fixability: SmellType['fixability']): SmellType => ({
	analyzer: 'ruff',
	analyzerName: 'Ruff',
	code,
	name,
	fixability,
	suggestions: 'notEvaluated',
});

export const SAMPLE_SMELL_TYPES = {
	T201: smellType('T201', 'print', 'sometimes'),
	PLR6301: smellType('PLR6301', 'no-self-use', 'never'),
	C901: smellType('C901', 'complex-structure', 'never'),
	// Not in the demo table: exercises the "Ruff can fix" label.
	PLR5501: smellType('PLR5501', 'collapsible-else-if', 'sometimes'),
} as const;

// The fixture needs preview mode for PLR6301, so the whole run carries the note.
export const SAMPLE_ANALYSIS_NOTE = 'Ruff preview mode was on because a selected smell type requires it.';

// Sample findings in a workspace folder, one per fixability case, plus a
// syntax-error file with no findings.
export function sampleFindings(workspaceFolder: string): Finding[] {
	const file = (name: string) => path.join(workspaceFolder, name);
	const range = (line: number, column: number, endColumn: number) => ({
		start: { line, column },
		end: { line, column: endColumn },
	});
	const findings: Omit<Finding, 'analysisNote'>[] = [
		{
			id: 'sample-1',
			smellType: SAMPLE_SMELL_TYPES.T201,
			message: '`print` found',
			file: file('print_usage.py'),
			workspaceFolder,
			range: range(5, 5, 10),
			analyzerFix: 'unsafe',
		},
		{
			id: 'sample-2',
			smellType: SAMPLE_SMELL_TYPES.T201,
			message: '`print` found',
			file: file('print_usage.py'),
			workspaceFolder,
			range: range(9, 5, 10),
			// The analyzer didn't say, so T201's static 'sometimes' decides.
			analyzerFix: 'unknown',
		},
		{
			id: 'sample-3',
			smellType: SAMPLE_SMELL_TYPES.PLR6301,
			message: 'Method `total` could be a function, class method, or static method',
			file: file('no_self_use.py'),
			workspaceFolder,
			range: range(5, 9, 14),
			analyzerFix: 'none',
		},
		{
			id: 'sample-4',
			smellType: SAMPLE_SMELL_TYPES.C901,
			message: '`classify` is too complex (12 > 10)',
			file: file('complexity.py'),
			workspaceFolder,
			range: range(4, 5, 13),
			analyzerFix: 'none',
		},
		{
			id: 'sample-5',
			smellType: SAMPLE_SMELL_TYPES.PLR5501,
			message: 'Use `elif` instead of `else` then `if`, to reduce indentation',
			file: file('complexity.py'),
			workspaceFolder,
			range: range(18, 9, 11),
			analyzerFix: 'safe',
		},
	];
	return findings.map((finding) => ({ ...finding, analysisNote: SAMPLE_ANALYSIS_NOTE }));
}

export const SAMPLE_SYNTAX_ERROR_FILE = 'syntax_error.py';

export interface FakeFindingsStoreOptions {
	readonly findings?: readonly Finding[];
	readonly status?: AnalysisStatus;
	readonly fileStates?: ReadonlyMap<string, FileState>;
	readonly savedAnalyses?: ReadonlyMap<string, SavedAnalysisRecord>;
	// Documentation by smell type code; missing codes reject like a missing rule.
	readonly documentation?: ReadonlyMap<string, string>;
	readonly analyzerVersion?: string;
}

export class FakeFindingsStore implements FindingsStore {
	private readonly saved = new Map<string, SavedAnalysisRecord>();
	savedAnalysis(file: string): SavedAnalysisRecord | undefined {
		return this.saved.get(file);
	}
	private readonly emitter = new Emitter<void>();
	private currentFindings: readonly Finding[];
	private currentStatus: AnalysisStatus;
	private readonly states: Map<string, FileState>;
	private readonly docs: ReadonlyMap<string, string>;
	private readonly analyzerVersion: string;
	// How many times rescanWorkspace() ran, for tests.
	rescanCount = 0;

	readonly onDidChange = this.emitter.event;

	constructor(options: FakeFindingsStoreOptions = {}) {
		for (const [file, record] of options.savedAnalyses ?? []) this.saved.set(file, record);
		this.currentFindings = options.findings ?? [];
		this.currentStatus = options.status ?? {
			kind: 'ready',
			analysedFileCount: new Set(this.currentFindings.map((f) => f.file)).size,
		};
		this.states = new Map(options.fileStates ?? this.currentFindings.map((f) => [f.file, { kind: 'analysed' }]));
		this.docs =
			options.documentation ??
			new Map(
				Object.values(SAMPLE_SMELL_TYPES).map((t) => [
					t.code,
					`## What it does\n\nSample documentation for ${t.code} (${t.name}).\n\n## Example\n\n\`\`\`python\nprint("hello")\n\`\`\`\n`,
				]),
			);
		this.analyzerVersion = options.analyzerVersion ?? '0.17.6';
	}

	// A store with the sample findings and a syntax-error file in workspaceFolder.
	static withSamples(workspaceFolder: string): FakeFindingsStore {
		const findings = sampleFindings(workspaceFolder);
		const states = new Map<string, FileState>(findings.map((f) => [f.file, { kind: 'analysed' }]));
		states.set(path.join(workspaceFolder, SAMPLE_SYNTAX_ERROR_FILE), {
			kind: 'syntaxError',
			line: 4,
			message: 'Expected a parameter or the end of the parameter list',
		});
		return new FakeFindingsStore({ findings, fileStates: states, status: { kind: 'ready', analysedFileCount: 4 } });
	}

	get findings(): readonly Finding[] {
		return this.currentFindings;
	}

	get status(): AnalysisStatus {
		return this.currentStatus;
	}

	get files(): readonly string[] {
		return [...this.states.keys()];
	}

	fileState(file: string): FileState | undefined {
		return this.states.get(file);
	}

	documentation(finding: Finding): Promise<SmellDocumentation> {
		const markdown = this.docs.get(finding.smellType.code);
		if (markdown === undefined) {
			return Promise.reject(
				new Error(`Ruff ${this.analyzerVersion} has no documentation for ${finding.smellType.code}.`),
			);
		}
		return Promise.resolve({
			analyzer: finding.smellType.analyzer,
			analyzerName: finding.smellType.analyzerName,
			analyzerVersion: this.analyzerVersion,
			smellType: finding.smellType.code,
			markdown,
		});
	}

	rescanWorkspace(): Promise<void> {
		this.rescanCount++;
		return Promise.resolve();
	}

	// Test controls: each change fires onDidChange once.
	setSavedAnalysis(file: string, record: SavedAnalysisRecord | undefined): void {
		if (record === undefined) this.saved.delete(file);
		else this.saved.set(file, record);
		this.emitter.fire();
	}
	setFindings(findings: readonly Finding[]): void {
		this.currentFindings = findings;
		this.emitter.fire();
	}

	setStatus(status: AnalysisStatus): void {
		this.currentStatus = status;
		this.emitter.fire();
	}

	setFileState(file: string, state: FileState | undefined): void {
		if (state === undefined) {
			this.states.delete(file);
		} else {
			this.states.set(file, state);
		}
		this.emitter.fire();
	}

	dispose(): void {
		this.emitter.dispose();
	}
}
