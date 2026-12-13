// Preview status can change between versions, so the CLI asks the installed Ruff.
import type { SmellType, StaticFixability, SuggestionEvaluation } from '../domain';

export const RUFF_ID = 'ruff';
export const RUFF_NAME = 'Ruff';

export interface SmellTypeEntry {
	readonly code: string;
	readonly name: string;
	// From `ruff rule <code>`'s fix_availability in Ruff 0.17.6. Only a fallback:
	// each finding's own fix decides its fixability.
	readonly fixability: StaticFixability;
	readonly suggestions: SuggestionEvaluation;
}

export const DEMO_SMELL_TYPES: readonly SmellTypeEntry[] = [
	{ code: 'T201', name: 'print', fixability: 'sometimes', suggestions: 'notEvaluated' },
	{ code: 'PLR6301', name: 'no-self-use', fixability: 'never', suggestions: 'notEvaluated' },
	{ code: 'C901', name: 'complex-structure', fixability: 'never', suggestions: 'notEvaluated' },
	{ code: 'PLR0911', name: 'too-many-return-statements', fixability: 'never', suggestions: 'notEvaluated' },
	{ code: 'PLR0912', name: 'too-many-branches', fixability: 'never', suggestions: 'notEvaluated' },
	{ code: 'PLR0913', name: 'too-many-arguments', fixability: 'never', suggestions: 'notEvaluated' },
	{ code: 'PLR0914', name: 'too-many-locals', fixability: 'never', suggestions: 'notEvaluated' },
	{ code: 'PLR0915', name: 'too-many-statements', fixability: 'never', suggestions: 'notEvaluated' },
];

export const toSmellType = (entry: SmellTypeEntry): SmellType => ({
	analyzer: RUFF_ID,
	analyzerName: RUFF_NAME,
	code: entry.code,
	name: entry.name,
	fixability: entry.fixability,
	suggestions: entry.suggestions,
});

// Extra smell types from the setting that aren't in the demo table, each once,
// in the order the setting lists them. Ported from reek-viewer's extraSmellTypes.
export function extraCodes(extras: readonly string[] = []): string[] {
	const demo = new Set(DEMO_SMELL_TYPES.map((entry) => entry.code));
	return [...new Set(extras.map((code) => code.trim()))].filter((code) => code !== '' && !demo.has(code));
}

// Ruff's fix_availability ("None", "Sometimes", "Always") as static fixability.
export function staticFixability(fixAvailability: unknown): StaticFixability {
	switch (fixAvailability) {
		case 'Always':
			return 'always';
		case 'Sometimes':
			return 'sometimes';
		default:
			return 'never';
	}
}
