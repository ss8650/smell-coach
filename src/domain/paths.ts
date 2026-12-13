import * as path from 'node:path';

// Lexical containment: the folder itself or anything below it. A name such as
// "..cache" is an ordinary child, so a bare ".." prefix is not enough to exclude.
export function isWithin(folder: string, file: string): boolean {
	const relative = path.relative(folder, file);
	return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// The same, excluding the folder itself.
export const isStrictlyWithin = (folder: string, file: string): boolean =>
	isWithin(folder, file) && path.relative(folder, file) !== '';

export function relativePath(workspaceFolder: string, file: string): string {
	// A file outside the folder keeps its absolute path rather than "../..".
	const shown = isStrictlyWithin(workspaceFolder, file) ? path.relative(workspaceFolder, file) : file;
	return shown.split(path.sep).join('/');
}

export const locationLabel = (workspaceFolder: string, file: string, line: number): string =>
	`${relativePath(workspaceFolder, file)}:${line}`;
