// Incomplete tool results go into the prompt so the model can account for missing evidence.
import type {
	InvestigationStep,
	InvestigationStepKind,
	InvestigationStepStatus,
	CompletedStep,
	EvidenceSpan,
	FailureReason,
	InvestigationInput,
	InvestigationOutcome,
	JudgeReply,
	StepOrigin,
	StepRequest,
	ToolResult,
} from '../domain';
import { ABORTED, abortable } from './cancellation';
import { parseMarkdownAnswer } from './markdownAnswer';
import { buildJudgementPrompt, explanationUsesDocumentation, promptVersionFor } from './prompt';
import { provenanceOf } from './strategy';
import { checkAnswer } from './validate';

const MAX_FORMAT_REPAIRS = 1;

export async function runInvestigation(input: InvestigationInput): Promise<InvestigationOutcome> {
	const { finding, documentation, strategy, tools, judge, budget } = input;
	const deadline = AbortSignal.timeout(budget.deadlineMs);
	const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
	const provenance = provenanceOf(strategy, judge.model, promptVersionFor(finding));

	const completed: CompletedStep[] = [];
	const records: InvestigationStep[] = [];
	let evidenceChars = 0;
	let toolCalls = 0;
	let modelStepsUsed = 0;
	let formatRepairs = 0;

	const base = () => ({ finding, steps: [...records], provenance, formatRepairs });
	const stopped = (): InvestigationOutcome | undefined => {
		if (input.signal?.aborted) {
			return { ...base(), kind: 'cancelled' };
		}
		return deadline.aborted ? failed('deadline', `No answer within ${budget.deadlineMs} ms.`) : undefined;
	};
	const failed = (reason: FailureReason, detail: string): InvestigationOutcome => ({
		...base(),
		kind: 'failed',
		reason,
		detail,
	});

	const runStep = async (origin: StepOrigin, request: StepRequest): Promise<void> => {
		toolCalls += 1;
		const chosen = origin === 'model' ? { chosenBy: 'model' as const } : {};
		const step = { ...describe(request), ...chosen };
		const index = records.push({ ...step, summary: 'Running…', status: 'running' }) - 1;
		input.onStep?.([...records]);
		const callSignal = AbortSignal.any([signal, AbortSignal.timeout(budget.toolTimeoutMs)]);
		const raw = await settle(tools.run(request, callSignal), callSignal, () =>
			input.signal?.aborted ? 'cancelled' : 'timeout',
		);
		const result = keepWithin(raw, budget.maxEvidenceChars - evidenceChars);
		for (const span of result.evidence) {
			evidenceChars += span.text.length;
		}
		completed.push({ origin, request, result });
		records[index] = { ...step, summary: result.summary, status: stepStatus(result) };
		input.onStep?.([...records]);
	};

	const noDocumentation = () =>
		failed('judgeError', `No ${finding.smellType.analyzerName} documentation to explain the finding with.`);
	if (documentation === undefined && explanationUsesDocumentation(finding)) {
		return noDocumentation();
	}

	for (;;) {
		const stop = stopped();
		if (stop) {
			return stop;
		}
		if (toolCalls >= budget.maxToolCalls) {
			break;
		}
		const request = strategy.recipe.next(finding, completed);
		if (request === undefined) {
			break;
		}
		await runStep('recipe', request);
	}

	let repair: string | undefined;
	for (;;) {
		const stop = stopped();
		if (stop) {
			return stop;
		}
		const stepsAllowed = Math.max(0, Math.min(strategy.modelSteps - modelStepsUsed, budget.maxToolCalls - toolCalls));
		const evidence = completed.flatMap(({ result }) => result.evidence);
		if (evidence.length === 0 && stepsAllowed === 0) {
			return failed('noEvidence', 'No investigation step returned any evidence.');
		}
		const prompt = buildJudgementPrompt(finding, documentation, completed, stepsAllowed);
		if (prompt === undefined) {
			return noDocumentation();
		}
		let reply: JudgeReply | typeof ABORTED;
		try {
			reply = await abortable(
				judge.judge({ prompt, stepsAllowed, ...(repair === undefined ? {} : { repair }) }, signal),
				signal,
			);
		} catch (error) {
			return stopped() ?? failed('judgeError', error instanceof Error ? error.message : String(error));
		}
		if (reply === ABORTED) {
			return stopped() ?? failed('deadline', 'The judgement was interrupted.');
		}

		let problem: string;
		if (reply.kind === 'step') {
			if (stepsAllowed > 0) {
				modelStepsUsed += 1;
				repair = undefined;
				await runStep('model', reply.request);
				continue;
			}
			problem = 'No more investigation steps are allowed. Answer now with the evidence shown.';
		} else {
			const read = typeof reply.answer === 'string' ? parseMarkdownAnswer(reply.answer) : undefined;
			if (read?.ok === false) {
				problem = read.problem;
			} else {
				const check = checkAnswer(read?.answer ?? reply.answer, finding, evidence, provenance);
				if (check.ok) {
					return { ...base(), kind: 'explained', explanation: check.explanation, evidence };
				}
				problem = check.problem;
			}
		}
		if (formatRepairs >= MAX_FORMAT_REPAIRS) {
			return failed('invalidAnswer', problem);
		}
		formatRepairs += 1;
		repair = problem;
	}
}

function describe(request: StepRequest): { kind: InvestigationStepKind; target: string } {
	switch (request.kind) {
		case 'readRange':
			return { kind: 'readRange', target: `${request.file}:${request.startLine}-${request.endLine}` };
		case 'enclosingScope':
			return {
				kind: 'readRange',
				target: `${request.scope === 'class' ? 'class' : 'scope'} around ${request.file}:${request.line}`,
			};
		case 'search':
			return { kind: 'search', target: request.query };
		case 'definition':
			return { kind: 'definition', target: `${request.symbol} (${request.file}:${request.line})` };
		case 'references':
			return { kind: 'references', target: `${request.symbol} (${request.file}:${request.line})` };
		case 'listFiles':
			return { kind: 'listFiles', target: request.glob };
	}
}

function stepStatus(result: ToolResult): InvestigationStepStatus {
	switch (result.status) {
		case 'ok':
		case 'empty':
			return 'succeeded';
		case 'cancelled':
			return 'cancelled';
		default:
			return 'failed';
	}
}

// Keep evidence spans whole so the model can cite any included line.
function keepWithin(result: ToolResult, remainingChars: number): ToolResult {
	const kept: EvidenceSpan[] = [];
	let used = 0;
	for (const span of result.evidence) {
		if (used + span.text.length > remainingChars) {
			return { ...result, evidence: kept, truncated: true, completeness: 'partial' };
		}
		kept.push(span);
		used += span.text.length;
	}
	return result;
}

// Treat tool rejections as incomplete investigation steps.
async function settle(
	work: Promise<ToolResult>,
	signal: AbortSignal,
	abortStatus: () => 'cancelled' | 'timeout',
): Promise<ToolResult> {
	try {
		const result = await abortable(work, signal);
		return result === ABORTED ? emptyResult(abortStatus(), 'Stopped before it finished.') : result;
	} catch (error) {
		return emptyResult('error', error instanceof Error ? error.message : String(error));
	}
}

function emptyResult(status: ToolResult['status'], summary: string): ToolResult {
	return { status, completeness: 'unknown', truncated: false, summary, evidence: [] };
}
