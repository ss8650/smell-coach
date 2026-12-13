// Render untrusted Markdown for the webview without raw HTML, images or non-HTTP(S) links.
import hljs from 'highlight.js/lib/core';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import MarkdownIt from 'markdown-it';

hljs.registerLanguage('python', python);
hljs.registerLanguage('ruby', ruby);
const FENCE_LANGUAGES: ReadonlyMap<string, string> = new Map([
	['python', 'python'],
	['py', 'python'],
	['python3', 'python'],
	['ruby', 'ruby'],
	['rb', 'ruby'],
]);

const markdown: MarkdownIt = new MarkdownIt({
	html: false,
	linkify: false,
	highlight: (code, fence) => {
		const language = FENCE_LANGUAGES.get(fence.trim().toLowerCase());
		// '' tells markdown-it to escape the code itself.
		return language === undefined ? '' : hljs.highlight(code, { language, ignoreIllegals: true }).value;
	},
});
markdown.disable(['image']);

const isWebLink = (href: string | null): boolean => href !== null && /^https?:\/\//i.test(href);

// Relative links resolve inside the webview, so render only their text.
interface RenderEnv {
	headingOffset: number;
	openLinks: boolean[];
}

markdown.renderer.rules.link_open = (tokens, index, options, env: RenderEnv, self) => {
	const token = tokens[index];
	const href = token.attrGet('href');
	const keep = isWebLink(href);
	env.openLinks.push(keep);
	if (!keep) {
		return '';
	}
	token.attrSet('title', href ?? '');
	return self.renderToken(tokens, index, options);
};
markdown.renderer.rules.link_close = (tokens, index, options, env: RenderEnv, self) =>
	env.openLinks.pop() === true ? self.renderToken(tokens, index, options) : '';

// The panel's title is the page's <h1> and the documentation label its <h2>,
// so the documentation's shallowest heading becomes <h3> and the rest keep
// their relative levels (capped at <h6>).
const FIRST_DOCUMENTATION_LEVEL = 3;

const headingLevel = (tag: string): number => Number(tag.slice(1));

for (const rule of ['heading_open', 'heading_close'] as const) {
	markdown.renderer.rules[rule] = (tokens, index, options, env: RenderEnv, self) => {
		const token = tokens[index];
		token.tag = `h${Math.min(headingLevel(token.tag) + env.headingOffset, 6)}`;
		return self.renderToken(tokens, index, options);
	};
}

export function renderMarkdown(source: string): string {
	const env: RenderEnv = { headingOffset: 0, openLinks: [] };
	const tokens = markdown.parse(source, env);
	const levels = tokens.filter((t) => t.type === 'heading_open').map((t) => headingLevel(t.tag));
	env.headingOffset = levels.length === 0 ? 0 : Math.max(0, FIRST_DOCUMENTATION_LEVEL - Math.min(...levels));
	return markdown.renderer.render(tokens, markdown.options, env);
}

export function renderInlineMarkdown(source: string): string {
	const env: RenderEnv = { headingOffset: 0, openLinks: [] };
	return markdown.renderInline(source, env);
}
