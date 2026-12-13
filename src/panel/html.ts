import { randomBytes } from 'node:crypto';
import type { PanelView } from './view';

export interface PanelResources {
	readonly cspSource: string;
	readonly scriptUri: string;
	readonly styleUri: string;
	readonly codiconsUri: string;
}

export const newNonce = (): string => randomBytes(16).toString('base64');

export function contentSecurityPolicy(cspSource: string, nonce: string): string {
	return ["default-src 'none'", `style-src ${cspSource}`, `font-src ${cspSource}`, `script-src 'nonce-${nonce}'`].join(
		'; ',
	);
}

// Escape characters that could break the embedded JSON script block.
export function serializeForWebview(value: unknown): string {
	return JSON.stringify(value ?? null).replace(/[<\u2028\u2029]/g, (c) =>
		c === '<' ? '\\u003c' : c === '\u2028' ? '\\u2028' : '\\u2029',
	);
}

const escapeAttribute = (value: string): string =>
	value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

export function panelHtml(resources: PanelResources, view: PanelView, nonce: string = newNonce()): string {
	const { cspSource, scriptUri, styleUri, codiconsUri } = resources;
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(contentSecurityPolicy(cspSource, nonce))}">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link rel="stylesheet" href="${escapeAttribute(codiconsUri)}">
	<link rel="stylesheet" href="${escapeAttribute(styleUri)}">
	<title>${escapeAttribute(view.title)}</title>
</head>
<body>
	<main id="root"></main>
	<div id="status" class="visually-hidden" role="status" aria-live="polite" aria-atomic="true"></div>
	<script id="initial-data" type="application/json">${serializeForWebview(view)}</script>
	<script nonce="${escapeAttribute(nonce)}" src="${escapeAttribute(scriptUri)}"></script>
</body>
</html>`;
}
