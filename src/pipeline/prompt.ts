import type { CompletedStep, Finding, JudgementPrompt, SmellDocumentation } from '../domain';
import { buildExplanationV3fPrompt, EXPLANATION_PROMPT_VERSION } from './explanationPrompt';
import { buildJudgementV5Prompt, JUDGEMENT_PROMPT_VERSION } from './judgementPrompt';

export { EXPLANATION_PROMPT_VERSION, EXPLANATION_SYSTEM_PROMPT, promptPath } from './explanationPrompt';
export { JUDGEMENT_PROMPT_VERSION } from './judgementPrompt';

// The pipeline has no adapter imports. A test checks this ID against the Ruff adapter.
export const V3F_ANALYZER = 'ruff';

const usesV3f = (finding: Finding): boolean =>
	finding.smellType.analyzer === V3F_ANALYZER || finding.smellType.analyzer === 'reek';

export function promptVersionFor(finding: Finding): string {
	return usesV3f(finding) ? EXPLANATION_PROMPT_VERSION : JUDGEMENT_PROMPT_VERSION;
}

export function explanationUsesDocumentation(finding: Finding): boolean {
	return !usesV3f(finding);
}

export function buildJudgementPrompt(
	finding: Finding,
	documentation: SmellDocumentation | undefined,
	steps: readonly CompletedStep[],
	stepsAllowed: number,
): JudgementPrompt | undefined {
	if (usesV3f(finding)) {
		return buildExplanationV3fPrompt(finding, steps, stepsAllowed);
	}
	return documentation === undefined ? undefined : buildJudgementV5Prompt(finding, documentation, steps, stepsAllowed);
}
