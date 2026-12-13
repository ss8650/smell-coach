// Filenames travel in the summary. Evidence is reserved for source text.
import type { ToolResult } from '../domain';

// e.g. "2 files match **/README*: README.md, docs/README.md".
export function listFilesSummary(glob: string, names: readonly string[], truncated: boolean, limit: number): string {
	if (names.length === 0) {
		return `No files match ${glob}`;
	}
	const head = truncated ? `More than ${limit}` : `${names.length} ${names.length === 1 ? 'file' : 'files'}`;
	return `${head} match ${glob}: ${names.join(', ')}`;
}

export function listedFiles(glob: string, result: ToolResult): string[] {
	const marker = ` match ${glob}: `;
	const at = result.summary.indexOf(marker);
	if (result.status !== 'ok' || at < 0) {
		return [];
	}
	return result.summary
		.slice(at + marker.length)
		.split(', ')
		.filter((name) => name !== '');
}
