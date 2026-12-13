// The analyzer adapter interface: everything analyzer-specific
// (running the tool, reading its output, its documentation, recognising a
// finding again) sits behind it. Prompt/provider contracts belong
// to the separate investigation pipeline.
import type { Finding, SmellDocumentation, SmellType } from './finding';
import type { SnapshotSet } from './snapshot';
import type { ContextRecipe } from './recipe';

export interface AnalysisOptions {
	// Smell type codes to run besides the adapter's own table, as the user wrote them.
	readonly extraSmellTypes?: readonly string[];
}

// What to analyse within one workspace folder.
export type AnalysisTarget =
	{ readonly kind: 'folder' } | { readonly kind: 'files'; readonly files: readonly string[] };

export interface AnalysisRequest {
	// Absolute path of the workspace folder; the analyzer runs from its root.
	readonly workspaceFolder: string;
	readonly target: AnalysisTarget;
	readonly options: AnalysisOptions;
}

// The analyzer's raw result, kept as data so translate() can be tested on
// recorded output without running the analyzer.
export interface RawAnalysis {
	// Captured before the analyzer and verified unchanged after it finishes.
	// Absent on historical raw recordings; never invent a saved baseline for them.
	readonly savedSnapshots?: SnapshotSet;
	readonly request: AnalysisRequest;
	// Version of the analyzer that ran, e.g. "0.17.6".
	readonly analyzerVersion: string;
	// Smell type codes that ran.
	readonly smellTypes: readonly string[];
	// How this run differed from a plain one, in the user's words, e.g. that
	// Ruff's preview mode was on. translate() copies it onto each finding.
	readonly analysisNote?: string;
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export interface SyntaxErrorReport {
	readonly file: string;
	readonly line: number;
	readonly message: string;
}

// A requested smell type the installed analyzer can't run, with why.
export interface SkippedSmellType {
	readonly code: string;
	readonly reason: string;
}

export interface TranslatedAnalysis {
	readonly findings: readonly Finding[];
	// A file the analyzer can't parse is reported, never treated as clean.
	readonly syntaxErrors: readonly SyntaxErrorReport[];
	readonly skippedSmellTypes: readonly SkippedSmellType[];
	// Every file the analyzer looked at, with or without findings.
	readonly analysedFiles: readonly string[];
}

// Why an analysis produced no result. analyzerMissing: the project has no
// installed analyzer (no global or bundled fallback). analyzerFailed: it ran
// and failed.
export type AnalyzerErrorKind = 'analyzerMissing' | 'analyzerFailed';

export class AnalyzerError extends Error {
	constructor(
		readonly kind: AnalyzerErrorKind,
		message: string,
	) {
		super(message);
		this.name = 'AnalyzerError';
	}
}

// Whether a fresh analysis still reports a finding after Apply. An honest
// 'nearby' is preferred over claiming a fix that can't be shown.
export type RecognitionVerdict = 'still' | 'nearby' | 'gone';

export interface FindingComparison {
	readonly selected: RecognitionVerdict;
	readonly introduced: readonly Finding[];
	readonly retained: readonly Finding[];
}

export interface AnalyzerAdapter {
	// An absent capability/recipe uses the pipeline's shared default recipe.
	recipeFor(smellType: string): ContextRecipe | undefined;
	compareFindings(selected: Finding, before: readonly Finding[], after: readonly Finding[]): FindingComparison;
	// Stored on each finding and smell type.
	readonly id: string;
	// Names the analyzer in labels, e.g. "Ruff can fix".
	readonly name: string;
	// VS Code language ids the analyzer handles.
	readonly languages: readonly string[];

	// The smell types the adapter reports by default plus the valid extras.
	smellTypes(options: AnalysisOptions): readonly SmellType[];

	// Runs the project's installed analyzer. Rejects with AnalyzerError.
	run(request: AnalysisRequest): Promise<RawAnalysis>;

	// Turns raw output into domain types. Pure: no process, no file system.
	// Throws AnalyzerError('analyzerFailed') for output it can't read.
	translate(raw: RawAnalysis): TranslatedAnalysis;

	// The installed analyzer's own documentation for a smell type. Rejects
	// with AnalyzerError when it has none.
	documentation(workspaceFolder: string, smellType: string): Promise<SmellDocumentation>;

	// Recognises a finding again after Apply, with both complete analyses
	// available so several reports can't pass as one match.
	recognise(selected: Finding, before: readonly Finding[], after: readonly Finding[]): RecognitionVerdict;
}

// A scan selects by workspace folder. Actions on an existing finding use
// the identity recorded when that finding was produced.
export interface AnalyzerSelection {
	readonly name: string;
	readonly languages: readonly string[];
	forFolder(workspaceFolder: string): AnalyzerAdapter;
	forFinding(finding: Finding): AnalyzerAdapter;
}

export function singleAnalyzer(adapter: AnalyzerAdapter): AnalyzerSelection {
	return {
		get name() {
			return adapter.name;
		},
		languages: adapter.languages,
		forFolder: () => adapter,
		forFinding: () => adapter,
	};
}
