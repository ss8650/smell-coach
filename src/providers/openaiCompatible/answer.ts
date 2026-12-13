// Small local models sometimes add prose around otherwise valid JSON fences.
const FENCE = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```/;

// Use the first candidate even when it is malformed, so the repair turn addresses that reply.
export function decodeAnswer(text: string): unknown {
	const whole = parseObject(text.trim());
	if (whole !== undefined) {
		return whole;
	}
	const fenced = FENCE.exec(text);
	const body = fenced?.[1] ?? firstObject(text);
	return body === undefined ? text : (parseObject(body) ?? text);
}

function parseObject(text: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === 'object' && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

// Braces in JSON strings (including escaped quotes) do not affect nesting.
function firstObject(text: string): string | undefined {
	const start = text.indexOf('{');
	if (start < 0) {
		return undefined;
	}
	let depth = 0;
	let quoted = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const character = text[index];
		if (quoted) {
			if (escaped) {
				escaped = false;
			} else if (character === '\\') {
				escaped = true;
			} else if (character === '"') {
				quoted = false;
			}
		} else if (character === '"') {
			quoted = true;
		} else if (character === '{') {
			depth += 1;
		} else if (character === '}') {
			depth -= 1;
			if (depth === 0) {
				return text.slice(start, index + 1);
			}
		}
	}
	return undefined;
}
