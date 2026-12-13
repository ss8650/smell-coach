// Analyzer-specific recipes live in adapters.
import type { ContextRecipe } from '../domain';

export const DEFAULT_RECIPE: ContextRecipe = {
	id: 'default',
	version: 1,
	next(finding, done) {
		return done.length === 0
			? { kind: 'enclosingScope', file: finding.file, line: finding.range.start.line }
			: undefined;
	},
};

export const EMPTY_RECIPE: ContextRecipe = {
	id: 'empty',
	version: 1,
	next: () => undefined,
};
