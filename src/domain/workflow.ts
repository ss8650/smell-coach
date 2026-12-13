import type { Finding } from './finding';
import type { Provenance } from './application';

export interface EvidenceReference {
	// Absolute path.
	readonly file: string;
	// Inclusive, counting from one.
	readonly startLine: number;
	readonly endLine: number;
}

interface ExplanationBase {
	readonly provenance: Provenance;
	readonly finding: Finding;
	readonly evidence: readonly EvidenceReference[];
	// What remains uncertain, in plain words. Empty only when nothing is.
	readonly uncertainty: string;
}

// What the finding means here, why it may matter, and what is reasonable to leave.
export interface Conclusion extends ExplanationBase {
	readonly kind: 'conclusion';
	readonly text: string;
}

// A justified conclusion to leave the finding unchanged, or that the evidence
// can't resolve it. A valid result, never an error.
export interface Decline extends ExplanationBase {
	readonly kind: 'decline';
	readonly reason: string;
}

export type Explanation = Conclusion | Decline;

export type CheckStatus = 'passed' | 'failed' | 'notRun';

// One check on a suggested change, e.g. syntax or a fresh analysis. A passing
// check is not proof that behaviour is preserved.
export interface CheckResult {
	// Stable machine id, separate from the displayed name.
	readonly id: string;
	readonly required: boolean;
	readonly name: string;
	readonly status: CheckStatus;
	readonly detail?: string;
}

export interface FileEdit {
	// Absolute path.
	readonly file: string;
	// Hash of the file the edit was made against; a mismatch makes it stale.
	readonly originalHash: string;
	readonly replacement: string;
	readonly checks: readonly CheckResult[];
}

export interface SuggestedChange {
	readonly evidence: readonly EvidenceReference[];
	readonly uncertainty: string;
	readonly provenance: Provenance;
	readonly finding: Finding;
	readonly edits: readonly FileEdit[];
	readonly reason: string;
}

export type InvestigationStepKind = 'readRange' | 'search' | 'definition' | 'references' | 'listFiles' | 'other';
export type InvestigationStepStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface InvestigationStep {
	readonly kind: InvestigationStepKind;
	// What the step looked at, e.g. "src/app.py:10-40" or a symbol name.
	readonly target: string;
	readonly summary: string;
	readonly status: InvestigationStepStatus;
	// Set on steps the model chose; recipe steps leave it out.
	readonly chosenBy?: 'model';
}
