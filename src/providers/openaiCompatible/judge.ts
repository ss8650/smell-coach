// Create a judge per investigation. It keeps the previous reply for format repair,
// while the pipeline supplies fresh evidence in each prompt.
import * as z from 'zod';
import type { Judge, JudgementRequest, JudgeReply, ModelProfile } from '../../pipeline';
import { decodeAnswer } from './answer';
import { parseToolCall, STEP_TOOLS } from './tools';

export interface OpenAICompatibleConfig {
	// Up to and including /v1, e.g. "http://localhost:11434/v1".
	readonly baseUrl: string;
	readonly model: string;
	readonly profile: ModelProfile;
	// Header values are redacted from HTTP response errors.
	readonly headers?: Readonly<Record<string, string>>;
	// Some reasoning models only accept their default temperature and reject seed.
	readonly temperature?: number;
	readonly seed?: number;
	readonly maxTokens?: number;
	// Reasoning models use max_completion_tokens to budget both reasoning and visible output.
	readonly maxTokensField?: 'max_tokens' | 'max_completion_tokens';
	// The pipeline also enforces an overall deadline.
	readonly timeoutMs: number;
	// Standard request fields override these extras.
	readonly extraBody?: Readonly<Record<string, unknown>>;
	// Applied only when tools are offered, e.g. to turn off reasoning for function calls.
	readonly toolRequestBody?: Readonly<Record<string, unknown>>;
	readonly fetch?: typeof globalThis.fetch;
	readonly onUsage?: (usage: TokenUsage) => void;
}

export interface TokenUsage {
	readonly promptTokens: number;
	// Includes any reasoning tokens: they are billed as output.
	readonly completionTokens: number;
	readonly reasoningTokens?: number;
}

// Lenient, so a malformed call reaches format repair; loose, so format repair sends the call back with any provider-specific fields.
const wireToolCall = z.looseObject({
	id: z.string().optional().catch(undefined),
	function: z
		.looseObject({ name: z.string().catch(''), arguments: z.unknown().optional() })
		.optional()
		.catch(undefined),
});
type WireToolCall = z.infer<typeof wireToolCall>;

const tokens = z.int();
const wireUsage = z.object({
	prompt_tokens: tokens,
	completion_tokens: tokens,
	completion_tokens_details: z
		.object({ reasoning_tokens: tokens.optional().catch(undefined) })
		.optional()
		.catch(undefined),
});

const wireResponse = z.object({
	// Usage is only reported, so a malformed one never fails the answer.
	usage: wireUsage.optional().catch(undefined),
	choices: z
		.array(
			z.object({
				message: z.object({ content: z.string().catch(''), tool_calls: z.array(wireToolCall).nullish() }),
			}),
		)
		// Keeps the usage of a response without a usable message.
		.catch([]),
});

type WireMessage =
	| { readonly role: 'system' | 'user'; readonly content: string }
	| { readonly role: 'assistant'; readonly content: string | null; readonly tool_calls?: readonly WireToolCall[] }
	| { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string };

type LastTurn =
	| { readonly kind: 'text'; readonly content: string }
	| { readonly kind: 'toolCall'; readonly call: WireToolCall & { readonly id: string }; readonly outcome: string };

export function createOpenAICompatibleJudge(config: OpenAICompatibleConfig): Judge {
	const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
	const send = config.fetch ?? globalThis.fetch;
	let last: LastTurn | undefined;
	let calls = 0;

	const messagesFor = (request: JudgementRequest): WireMessage[] => {
		const messages: WireMessage[] = [
			{ role: 'system', content: request.prompt.system },
			{ role: 'user', content: request.prompt.user },
		];
		if (request.repair === undefined) {
			return messages;
		}
		if (last?.kind === 'text') {
			messages.push({ role: 'assistant', content: last.content });
		} else if (last?.kind === 'toolCall') {
			messages.push(
				{ role: 'assistant', content: null, tool_calls: [last.call] },
				{ role: 'tool', tool_call_id: last.call.id, content: last.outcome },
			);
		}
		messages.push({ role: 'user', content: `Your last reply was not accepted: ${request.repair}` });
		return messages;
	};

	return {
		model: config.profile,
		async judge(request, signal) {
			const body = {
				...config.extraBody,
				model: config.model,
				messages: messagesFor(request),
				...(config.temperature === undefined ? {} : { temperature: config.temperature }),
				...(config.seed === undefined ? {} : { seed: config.seed }),
				...(config.maxTokens === undefined ? {} : { [config.maxTokensField ?? 'max_tokens']: config.maxTokens }),
				stream: false,
				...(request.stepsAllowed > 0 ? { ...config.toolRequestBody, tools: STEP_TOOLS } : {}),
			};
			last = undefined;
			const response = await send(url, {
				method: 'POST',
				headers: { ...config.headers, 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]),
			});
			const text = await response.text();
			if (!response.ok) {
				// Redacted before the cut, so a secret crossing it can't leave its prefix.
				throw new Error(`HTTP ${response.status} from ${url}: ${redact(text, config.headers).slice(0, 300)}`);
			}
			let json: unknown;
			try {
				json = JSON.parse(text);
			} catch {
				throw new Error(`The response from ${url} is not JSON.`);
			}
			const wire = wireResponse.safeParse(json).data;
			if (wire?.usage !== undefined) {
				config.onUsage?.(tokenUsage(wire.usage));
			}
			const message = wire?.choices.at(0)?.message;
			if (message === undefined) {
				throw new Error(`The response from ${url} has no message.`);
			}

			// The pipeline allows only one step per judgement, even if the provider sends multiple calls.
			const toolCall = message.tool_calls?.[0];
			if (toolCall !== undefined) {
				calls += 1;
				const call = { ...toolCall, id: toolCall.id ?? `call_${calls}` };
				const parsed = parseToolCall(toolCall.function?.name ?? '', toolCall.function?.arguments);
				if (parsed.ok) {
					last = { kind: 'toolCall', call, outcome: 'Not run.' };
					return { kind: 'step', request: parsed.request } satisfies JudgeReply;
				}
				// Pass the rejected call into format repair with its schema error.
				last = { kind: 'toolCall', call, outcome: `Not run: ${parsed.problem}` };
				return { kind: 'answer', answer: `Invalid tool call: ${parsed.problem}` };
			}
			const { content } = message;
			last = { kind: 'text', content };
			const answer = request.prompt.answerFormat === 'markdown' ? content : decodeAnswer(content);
			return { kind: 'answer', answer };
		},
	};
}

function tokenUsage(usage: z.infer<typeof wireUsage>): TokenUsage {
	const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
	return {
		promptTokens: usage.prompt_tokens,
		completionTokens: usage.completion_tokens,
		...(reasoningTokens === undefined ? {} : { reasoningTokens }),
	};
}

function redact(text: string, headers: Readonly<Record<string, string>> | undefined): string {
	let out = text;
	for (const value of Object.values(headers ?? {})) {
		for (const secret of [value, value.replace(/^Bearer\s+/i, '')]) {
			if (secret.length >= 4) {
				out = out.split(secret).join('[redacted]');
			}
		}
	}
	return out;
}
