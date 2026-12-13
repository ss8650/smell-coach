// Read provider settings and the hosted API key for each request so changes take effect without a restart.
import type { Judge, ModelProfile } from '../pipeline';
import { createOpenAICompatibleJudge, type OpenAICompatibleConfig } from '../providers/openaiCompatible';

export type ProviderPreset = 'local' | 'hosted';

// What the user configures. An empty base URL or model means the preset's.
export interface ModelSettings {
	readonly provider: ProviderPreset;
	readonly baseUrl: string;
	readonly model: string;
}

export const LOCAL_BASE_URL = 'http://127.0.0.1:11434/v1';
export const LOCAL_MODEL = 'qwen2.5-coder:3b';
export const HOSTED_BASE_URL = 'https://api.openai.com/v1';
export const HOSTED_MODEL = 'gpt-6-luna';

export const PRESETS: Readonly<Record<ProviderPreset, { readonly baseUrl: string; readonly model: string }>> = {
	local: { baseUrl: LOCAL_BASE_URL, model: LOCAL_MODEL },
	hosted: { baseUrl: HOSTED_BASE_URL, model: HOSTED_MODEL },
};

type RequestOptions = Pick<
	OpenAICompatibleConfig,
	'temperature' | 'seed' | 'maxTokens' | 'maxTokensField' | 'timeoutMs' | 'toolRequestBody'
>;

// Ollama’s /v1 endpoint uses the server’s context limit (8192 for the demo).
const LOCAL_OPTIONS: RequestOptions = {
	temperature: 0,
	seed: 7,
	maxTokens: 1_024,
	maxTokensField: 'max_tokens',
	timeoutMs: 120_000,
};
const CHAT_OPTIONS: RequestOptions = {
	temperature: 0,
	seed: 7,
	maxTokens: 800,
	maxTokensField: 'max_tokens',
	timeoutMs: 60_000,
};
// Reasoning models use a shared budget for hidden reasoning and visible output.
const REASONING_OPTIONS: RequestOptions = {
	maxTokens: 16_000,
	maxTokensField: 'max_completion_tokens',
	timeoutMs: 180_000,
	// Disable reasoning only for requests that offer tools.
	toolRequestBody: { reasoning_effort: 'none' },
};

export interface ResolvedProvider {
	readonly preset: ProviderPreset;
	readonly baseUrl: string;
	readonly model: string;
	readonly profile: ModelProfile;
	// Only the hosted preset sends a key; a local server never gets it.
	readonly needsKey: boolean;
	readonly options: RequestOptions;
}

function isReasoningModel(model: string): boolean {
	return /^(gpt-([5-9]|\d{2,})|o\d)/i.test(model);
}

export function resolveProvider(settings: ModelSettings): ResolvedProvider {
	const preset: ProviderPreset = settings.provider === 'hosted' ? 'hosted' : 'local';
	const baseUrl = (settings.baseUrl.trim() || PRESETS[preset].baseUrl).replace(/\/+$/, '');
	const model = settings.model.trim() || PRESETS[preset].model;
	const options = preset === 'local' ? LOCAL_OPTIONS : isReasoningModel(model) ? REASONING_OPTIONS : CHAT_OPTIONS;
	return {
		preset,
		baseUrl,
		model,
		// The endpoint distinguishes identical model names served by different providers.
		profile: { id: `${preset === 'local' ? 'ollama' : 'openai'}:${model}@${endpointOf(baseUrl)}` },
		needsKey: preset === 'hosted',
		options,
	};
}

export function describeProvider(provider: ResolvedProvider): string {
	return `${provider.preset === 'local' ? 'Local (Ollama)' : 'Hosted'} model ${provider.model} at ${endpointOf(provider.baseUrl)}`;
}

// Drop credentials and query parameters from the endpoint used in logs and provenance.
export function endpointOf(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
	} catch {
		return baseUrl.replace(/\/+$/, '');
	}
}

export type ApiKeyLookup = () => Promise<string | undefined>;

// Only development and test hosts supply the environment fallback.
export const API_KEY_SECRET = 'smellCoach.provider.apiKey';
// Fallback for development and test hosts only, e.g. from a launch
// configuration. The packaged extension reads SecretStorage alone.
export const API_KEY_ENV = 'SMELL_COACH_API_KEY';

export interface SecretLookup {
	get(key: string): PromiseLike<string | undefined>;
}

export function apiKeyFrom(
	secrets: SecretLookup,
	env: Readonly<Record<string, string | undefined>> = {},
): ApiKeyLookup {
	const present = (key: string | undefined) => (key === undefined || key === '' ? undefined : key);
	return async () => present(await secrets.get(API_KEY_SECRET)) ?? present(env[API_KEY_ENV]);
}

export const SET_API_KEY_TITLE = 'SmellCoach: Set API Key';

export function missingKeyMessage(provider: ResolvedProvider): string {
	return `No API key is set for the hosted model ${provider.model}. Run “${SET_API_KEY_TITLE}” from the Command Palette, or set smellCoach.model.provider to local.`;
}

export function providerJudges(
	settings: () => ResolvedProvider,
	apiKey: ApiKeyLookup,
	fetch?: typeof globalThis.fetch,
): (signal: AbortSignal) => Promise<Judge> {
	return async () => {
		const provider = settings();
		let headers: Record<string, string> | undefined;
		if (provider.needsKey) {
			const key = await apiKey();
			if (key === undefined || key.trim() === '') throw new Error(missingKeyMessage(provider));
			headers = { Authorization: `Bearer ${key.trim()}` };
		}
		const judge = createOpenAICompatibleJudge({
			baseUrl: provider.baseUrl,
			model: provider.model,
			profile: provider.profile,
			...provider.options,
			...(headers === undefined ? {} : { headers }),
			...(fetch === undefined ? {} : { fetch }),
		});
		return {
			model: judge.model,
			judge: async (request, signal) => {
				try {
					return await judge.judge(request, signal);
				} catch (error) {
					throw signal.aborted ? error : new Error(providerProblem(error, provider));
				}
			},
		};
	};
}

export function providerProblem(error: unknown, provider: ResolvedProvider): string {
	const message = error instanceof Error ? error.message : String(error);
	const name = typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';
	const local = provider.preset === 'local';
	const pull = `ollama pull ${provider.model}`;
	const status = /^HTTP (\d{3}) /.exec(message)?.[1];
	if (name === 'TimeoutError' || name === 'AbortError') {
		return local
			? `${provider.model} didn't answer within ${provider.options.timeoutMs / 1000} s. The first request after Ollama starts can be slow while it loads the model; try again.`
			: `${provider.model} at ${endpointOf(provider.baseUrl)} didn't answer within ${provider.options.timeoutMs / 1000} s. Try again.`;
	}
	if (status === undefined && (error instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message))) {
		return local
			? `Ollama isn't reachable at ${endpointOf(provider.baseUrl)}. Start Ollama, then run \`${pull}\`. (Change smellCoach.model.baseUrl if Ollama runs elsewhere.)`
			: `The model provider at ${endpointOf(provider.baseUrl)} isn't reachable. Check the network connection and smellCoach.model.baseUrl.`;
	}
	if (status === '404' && (local || /model/i.test(message))) {
		return local
			? `Ollama at ${endpointOf(provider.baseUrl)} doesn't have ${provider.model}. Run \`${pull}\`, or change smellCoach.model.name.`
			: `The provider at ${endpointOf(provider.baseUrl)} doesn't know the model ${provider.model}. Check smellCoach.model.name.`;
	}
	if (status === '401' || status === '403') {
		return `The provider at ${endpointOf(provider.baseUrl)} refused the API key (HTTP ${status}). Run “${SET_API_KEY_TITLE}” with a valid key.`;
	}
	if (status === '429') {
		return `The provider at ${endpointOf(provider.baseUrl)} is rate-limiting requests or the account is out of credit (HTTP 429). Wait and try again.`;
	}
	return message;
}
