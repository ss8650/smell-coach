// Allow model-chosen steps only when the model has recorded mechanics evidence.
import { DEFAULT_RECIPE, EMPTY_RECIPE } from './recipes';
import type { InvestigationStrategy, ModelProfile, Provenance, RecipeSource, StrategyKind } from '../domain';

export function selectStrategy(smellType: string, recipes: RecipeSource, model: ModelProfile): InvestigationStrategy {
	const recipe = recipes.recipeFor(smellType) ?? DEFAULT_RECIPE;
	const modelSteps = model.mechanicsEvidence === undefined ? 0 : Math.max(0, model.modelSteps ?? 0);
	return { recipe, modelSteps };
}

export function strategyKind(strategy: InvestigationStrategy): StrategyKind {
	if (strategy.modelSteps === 0) {
		return 'codeDirected';
	}
	return strategy.recipe === EMPTY_RECIPE ? 'modelDirected' : 'hybrid';
}

export function provenanceOf(strategy: InvestigationStrategy, model: ModelProfile, promptVersion: string): Provenance {
	return {
		strategy: strategyKind(strategy),
		recipe: strategy.recipe.id,
		recipeVersion: strategy.recipe.version,
		model: model.id,
		modelSteps: strategy.modelSteps,
		promptVersion,
	};
}
