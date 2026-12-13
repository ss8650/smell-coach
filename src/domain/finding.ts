// Lines and columns count from one, as analyzers report them.
export interface SourcePosition {
	readonly line: number;
	readonly column: number;
}

export interface SourceRange {
	readonly start: SourcePosition;
	readonly end: SourcePosition;
}

// Whether an analyzer can offer a fix for findings of a smell type at all. It
// is the fallback when a finding does not say whether it has one.
export type StaticFixability = 'never' | 'sometimes' | 'always';

// Whether this particular finding comes with an analyzer fix, and how safe the
// analyzer says it is. Only a safe fix counts as the analyzer fixing it.
// 'unknown' means the analyzer's output did not say; the smell type's static
// fixability then decides the label.
export type AnalyzerFix = 'safe' | 'unsafe' | 'none' | 'unknown';

export type SuggestionEvaluation = 'evaluated' | 'notEvaluated';

export interface SmellType {
	readonly analyzer: string;
	// Readable analyzer name for labels, e.g. "Ruff" in "Ruff can fix".
	readonly analyzerName: string;
	readonly code: string;
	// Readable name, e.g. complex-structure.
	readonly name: string;
	readonly fixability: StaticFixability;
	readonly suggestions: SuggestionEvaluation;
}

export interface Finding {
	// Unique within one analysis of the workspace; stable only while the
	// finding does not move. Use the adapter's recognise() across edits.
	readonly id: string;
	readonly smellType: SmellType;
	readonly message: string;
	// Absolute path of the analysed file.
	readonly file: string;
	// Absolute path of the workspace folder the file was analysed in.
	readonly workspaceFolder: string;
	readonly range: SourceRange;
	readonly analyzerFix: AnalyzerFix;
	// Displayed verbatim in the panel, e.g. that Ruff preview mode was enabled.
	readonly analysisNote?: string;
	// The analyzer's own record of the finding. Only its adapter reads it.
	readonly native?: Readonly<Record<string, unknown>>;
}

export interface SmellDocumentation {
	readonly analyzer: string;
	// Readable analyzer name for the label, e.g. "Ruff".
	readonly analyzerName: string;
	// Version of the installed analyzer the documentation came from.
	readonly analyzerVersion: string;
	readonly smellType: string;
	readonly markdown: string;
}
