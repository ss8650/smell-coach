import type { Provenance } from './application';
import type { Finding, SmellDocumentation } from './finding';
import type { ContextRecipe, EvidenceSpan, RecipeSource, StepRequest, ToolSurface } from './recipe';
import type { EvidenceReference, Explanation, InvestigationStep } from './workflow';

// ---- Strategy -----------------------------------------------------------

export type StrategyKind = 'codeDirected' | 'hybrid' | 'modelDirected';

export interface InvestigationStrategy {
	readonly recipe: ContextRecipe;
	// N: how many steps the model may choose after the recipe. 0 is code-directed.
	readonly modelSteps: number;
}

export interface ModelProfile {
	// Recorded in provenance, e.g. "ollama:qwen2.5-coder:3b@<digest>".
	readonly id: string;
	// The model may choose steps only when there is recorded mechanics evidence.
	readonly mechanicsEvidence?: string;
	// The N to use once mechanics evidence exists.
	readonly modelSteps?: number;
}

// ---- Budgets ------------------------------------------------------------

export interface InvestigationBudget {
	// Every tool call, recipe or model, counts toward this.
	readonly maxToolCalls: number;
	// Characters of evidence shown to the model. A provider-neutral stand-in
	// for the context limit; the provider adapter checks real tokens.
	readonly maxEvidenceChars: number;
	// Hard limit for the whole investigation.
	readonly deadlineMs: number;
	// Per tool call; the tool surface may enforce a shorter one.
	readonly toolTimeoutMs: number;
}

// ---- Judge (the model) --------------------------------------------------

export interface JudgementPrompt {
	readonly version: string;
	readonly system: string;
	readonly user: string;
	// Providers decode JSON to an object and pass Markdown through as text.
	readonly answerFormat: 'json' | 'markdown';
}

export interface JudgementRequest {
	readonly prompt: JudgementPrompt;
	// How many more steps the model may choose now. 0: it must answer.
	readonly stepsAllowed: number;
	// Set on the single format repair: what was wrong with the last answer.
	readonly repair?: string;
}

export type JudgeReply =
	{ readonly kind: 'step'; readonly request: StepRequest } | { readonly kind: 'answer'; readonly answer: unknown };

export interface Judge {
	readonly model: ModelProfile;
	judge(request: JudgementRequest, signal: AbortSignal): Promise<JudgeReply>;
}

// ---- Outcomes -----------------------------------------------------------

// Once the tool budget runs out, the model answers with the evidence gathered.
export type FailureReason = 'noEvidence' | 'deadline' | 'invalidAnswer' | 'judgeError';

interface OutcomeBase {
	readonly finding: Finding;
	readonly steps: readonly InvestigationStep[];
	readonly provenance: Provenance;
	readonly formatRepairs: number;
}

export interface ExplainedOutcome extends OutcomeBase {
	readonly kind: 'explained';
	readonly explanation: Explanation;
	// The spans the model was shown. A suggested change builds on these.
	readonly evidence: readonly EvidenceSpan[];
}

export interface FailedOutcome extends OutcomeBase {
	readonly kind: 'failed';
	readonly reason: FailureReason;
	readonly detail: string;
}

export interface CancelledOutcome extends OutcomeBase {
	readonly kind: 'cancelled';
}

export type InvestigationOutcome = ExplainedOutcome | FailedOutcome | CancelledOutcome;

export interface InvestigationInput {
	readonly finding: Finding;
	// Required by judgement/v5. The Ruff explanation prompt omits documentation.
	readonly documentation?: SmellDocumentation;
	readonly strategy: InvestigationStrategy;
	readonly tools: ToolSurface;
	readonly judge: Judge;
	readonly budget: InvestigationBudget;
	readonly signal?: AbortSignal;
	// Called whenever a step starts or finishes, for progress in the panel.
	readonly onStep?: (steps: readonly InvestigationStep[]) => void;
}

// ---- Suggested change ---------------------------------------------------

// A line edit within shown evidence. The caller reads and hashes the whole
// file when mapping it to a SuggestedChange.
export interface ProposedEdit {
	readonly file: string;
	// Inclusive and one-based.
	readonly startLine: number;
	readonly endLine: number;
	// Shown text used to detect changes since the model saw it.
	readonly original: string;
	// Lines joined by "\n". Empty deletes the lines.
	readonly replacement: string;
}

export interface SuggestionProvenance extends Provenance {
	readonly basedOn: Provenance;
}

export interface SuggestionInput {
	// Only a conclusion gets a suggestion; a decline is refused.
	readonly explained: ExplainedOutcome;
	readonly judge: Judge;
	// Hard limit for the whole call, including the format repair.
	readonly deadlineMs: number;
	readonly signal?: AbortSignal;
	// Consulted before any model call: a withheld smell type is not offered.
	readonly recipes?: RecipeSource;
}

// Why the call failed. Never a reason to doubt the explanation itself.
export type SuggestionFailureReason = 'deadline' | 'invalidAnswer' | 'judgeError';

interface SuggestionOutcomeBase {
	readonly finding: Finding;
	readonly provenance: SuggestionProvenance;
	readonly formatRepairs: number;
}

// The suggestion inherits evidence and uncertainty from its explanation.
interface SuggestionBasisFields {
	readonly evidence: readonly EvidenceReference[];
	readonly uncertainty: string;
}

export interface SuggestedOutcome extends SuggestionOutcomeBase, SuggestionBasisFields {
	readonly kind: 'suggested';
	readonly edits: readonly ProposedEdit[];
	readonly reason: string;
}

// The model judged that no change is warranted. A valid result, like a decline.
export interface NoChangeOutcome extends SuggestionOutcomeBase, SuggestionBasisFields {
	readonly kind: 'noChange';
	readonly reason: string;
}

// Not offered: the explanation was a decline or rests on no shown evidence.
// No model call was made.
export interface NotOfferedOutcome extends SuggestionOutcomeBase {
	readonly kind: 'notOffered';
	readonly detail: string;
}

export interface SuggestionFailedOutcome extends SuggestionOutcomeBase {
	readonly kind: 'failed';
	readonly reason: SuggestionFailureReason;
	readonly detail: string;
}

export interface SuggestionCancelledOutcome extends SuggestionOutcomeBase {
	readonly kind: 'cancelled';
}

export type SuggestionCallOutcome =
	SuggestedOutcome | NoChangeOutcome | NotOfferedOutcome | SuggestionFailedOutcome | SuggestionCancelledOutcome;
