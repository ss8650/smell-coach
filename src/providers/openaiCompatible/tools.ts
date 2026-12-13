// Tool schemas are flat and require every listed property. One Zod schema per
// tool both describes it to the model and checks the model's call.
import * as z from 'zod';
import type { StepRequest } from '../../pipeline';

type Name = StepRequest['kind'] | 'enclosingClass';

interface ToolSpec {
	readonly description: string;
	readonly params: z.ZodObject;
}

// Messages complete '"tool" needs "argument" as ...' for the format repair.
const text = (description: string) => z.string('a non-empty string').min(1, 'a non-empty string').meta({ description });
const line = (description: string) => z.int('a positive integer').min(1, 'a positive integer').meta({ description });

const FILE = text('File path exactly as shown in the evidence.');
const LINE = line('1-based line number.');
const SYMBOL = text('The identifier at that line.');

const SPECS: Readonly<Record<Name, ToolSpec>> = {
	readRange: {
		description: 'Read lines startLine to endLine (inclusive) of a file.',
		params: z.strictObject({
			file: FILE,
			startLine: line('First line, 1-based.'),
			endLine: line('Last line, inclusive.'),
		}),
	},
	enclosingScope: {
		description: 'Read the function or class enclosing a line, or the whole file at top level.',
		params: z.strictObject({ file: FILE, line: LINE }),
	},
	enclosingClass: {
		description: 'Read the class enclosing a line, such as the class of a method. Empty when no class encloses it.',
		params: z.strictObject({ file: FILE, line: LINE }),
	},
	search: {
		description: 'Search the workspace folder for a literal text.',
		params: z.strictObject({ query: text('Literal text to find; not a regular expression.') }),
	},
	definition: {
		description: 'Find where a symbol used at a line is defined.',
		params: z.strictObject({ file: FILE, line: LINE, symbol: SYMBOL }),
	},
	references: {
		description: 'Find references to a symbol defined or used at a line. An empty result may be incomplete.',
		params: z.strictObject({ file: FILE, line: LINE, symbol: SYMBOL }),
	},
	listFiles: {
		description: 'List workspace files matching a glob.',
		params: z.strictObject({ glob: text('A glob such as "lib/**/*.rb".') }),
	},
};

export interface ChatTool {
	readonly type: 'function';
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: {
			readonly type: 'object';
			readonly properties: Readonly<Record<string, unknown>>;
			readonly required: readonly string[];
			readonly additionalProperties: false;
		};
	};
}

// Send only types and descriptions: providers differ in which other JSON
// Schema keywords they accept, and parseToolCall checks the limits anyway.
function parametersOf(params: z.ZodObject): ChatTool['function']['parameters'] {
	const { properties = {}, required = [] } = z.toJSONSchema(params, {
		override: ({ jsonSchema }) => {
			delete jsonSchema.minimum;
			delete jsonSchema.maximum;
			delete jsonSchema.minLength;
		},
	});
	return { type: 'object', properties, required, additionalProperties: false };
}

export const STEP_TOOLS: readonly ChatTool[] = Object.entries(SPECS).map(([name, { description, params }]) => ({
	type: 'function',
	function: { name, description, parameters: parametersOf(params) },
}));

export type ToolCallParse =
	{ readonly ok: true; readonly request: StepRequest } | { readonly ok: false; readonly problem: string };

// Some providers return an arguments object instead of a JSON string.
export function parseToolCall(name: string, rawArguments: unknown): ToolCallParse {
	if (!Object.hasOwn(SPECS, name)) {
		return { ok: false, problem: `Unknown tool "${name}".` };
	}
	const spec = SPECS[name as Name];
	let args: unknown = rawArguments;
	if (typeof rawArguments === 'string') {
		try {
			args = JSON.parse(rawArguments);
		} catch {
			return { ok: false, problem: `The arguments of "${name}" are not valid JSON.` };
		}
	}
	const parsed = spec.params.safeParse(args);
	if (!parsed.success) {
		const { issues } = parsed.error;
		// An argument the tool doesn't have explains more than the one it leaves missing.
		const issue = issues.find(({ code }) => code === 'unrecognized_keys') ?? issues[0];
		if (issue.code === 'unrecognized_keys') {
			return { ok: false, problem: `"${name}" has no argument "${issue.keys[0]}".` };
		}
		return {
			ok: false,
			problem:
				issue.path.length === 0
					? `The arguments of "${name}" must be a JSON object.`
					: `"${name}" needs "${String(issue.path[0])}" as ${issue.message}.`,
		};
	}
	const values = parsed.data;
	const request =
		name === 'enclosingClass' ? { kind: 'enclosingScope', ...values, scope: 'class' } : { kind: name, ...values };
	return { ok: true, request: request as unknown as StepRequest };
}
