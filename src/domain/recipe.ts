import type { EvidenceReference } from './workflow';
import type { Finding } from './finding';

// ---- Tool surface -------------------------------------------------------

export type StepRequest =
	| { readonly kind: 'readRange'; readonly file: string; readonly startLine: number; readonly endLine: number }
	// The function or class enclosing a line, or the whole file at top level.
	// With scope 'class', the nearest enclosing class instead ('empty' when
	// there is none); omitted means 'innermost'.
	| {
			readonly kind: 'enclosingScope';
			readonly file: string;
			readonly line: number;
			readonly scope?: EnclosingScope;
	  }
	// A literal text search across the workspace folder.
	| { readonly kind: 'search'; readonly query: string }
	| { readonly kind: 'definition'; readonly file: string; readonly line: number; readonly symbol: string }
	| { readonly kind: 'references'; readonly file: string; readonly line: number; readonly symbol: string }
	| { readonly kind: 'listFiles'; readonly glob: string };

export type EnclosingScope = 'innermost' | 'class';

export type ToolStatus =
	'ok' | 'empty' | 'noProvider' | 'providerWarming' | 'timeout' | 'cancelled' | 'notFound' | 'outOfScope' | 'error';

// Empty references have 'unknown' completeness because callers may still exist.
export type Completeness = 'complete' | 'partial' | 'unknown';

// A span of source the step showed. Citations must fall inside one of these.
export interface EvidenceSpan extends EvidenceReference {
	readonly text: string;
	// A partial last line is ineligible for citations and edits.
	readonly cutLastLine?: true;
}

export interface ToolResult {
	readonly status: ToolStatus;
	readonly completeness: Completeness;
	readonly truncated: boolean;
	// One line for the step list, e.g. "3 matches in 2 files".
	readonly summary: string;
	readonly evidence: readonly EvidenceSpan[];
}

export interface ToolSurface {
	// Resolves with a result for every request, including on cancellation.
	run(request: StepRequest, signal: AbortSignal): Promise<ToolResult>;
}

// ---- Context recipes ----------------------------------------------------

export type StepOrigin = 'recipe' | 'model';

export interface CompletedStep {
	readonly origin: StepOrigin;
	readonly request: StepRequest;
	readonly result: ToolResult;
}

// The same finding and completed steps always give the same next request.
export interface ContextRecipe {
	readonly id: string;
	// Bumped whenever the steps change; it is part of the provenance.
	readonly version: number;
	// The next step, or undefined when the recipe is finished.
	next(finding: Finding, done: readonly CompletedStep[]): StepRequest | undefined;
}

export interface RecipeSource {
	// Returning undefined selects the default recipe.
	recipeFor(smellType: string): ContextRecipe | undefined;
	// Why a smell type never gets a suggested change (for example, fixing it
	// needs a refactor, not a small edit); undefined when one is offered.
	suggestionWithheld?(smellType: string): string | undefined;
}
