import type { InvestigationBudget } from '../domain';

// The agreed screening limits: six tool calls,
// 8K context, 120 s hard limit. 8K tokens is roughly 24K characters of code;
// the rest of the context holds the prompt and documentation.
export const SCREENING_BUDGET: InvestigationBudget = {
	maxToolCalls: 6,
	maxEvidenceChars: 16_000,
	deadlineMs: 120_000,
	toolTimeoutMs: 5_000,
};
