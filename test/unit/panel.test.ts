// The documentation panel's view, Markdown and HTML, outside VS Code, on
// recorded `ruff rule` output (Ruff 0.17.6) and the fake store's findings.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Finding, SmellDocumentation } from '../../src/domain';
import { sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import { contentSecurityPolicy, panelHtml, serializeForWebview } from '../../src/panel/html';
import { renderMarkdown } from '../../src/panel/markdown';
import { parseWebviewMessage } from '../../src/panel/messages';
import {
	documentationLabel,
	loadingDocumentation,
	panelView,
	readyDocumentation,
	unavailableDocumentation,
} from '../../src/panel/view';

// From out/test/unit back to the repository's test/fixtures/panel.
const RECORDED = path.resolve(__dirname, '../../../test/fixtures/panel');
const recorded = (code: string): string => readFileSync(path.join(RECORDED, `ruff-rule-${code}.md`), 'utf8');

const folder = path.resolve('/work/project');
const [printFinding, , noSelfUse, complexity, canFix] = sampleFindings(folder) as [
	Finding,
	Finding,
	Finding,
	Finding,
	Finding,
];

const docs = (smellType: string, markdown: string): SmellDocumentation => ({
	analyzer: 'ruff',
	analyzerName: 'Ruff',
	analyzerVersion: '0.17.6',
	smellType,
	markdown,
});

suite('panel view', () => {
	test('header: smell type name and code, file:line and fixability', () => {
		const view = panelView(printFinding, false, loadingDocumentation(printFinding));
		assert.equal(view.title, 'print (T201)');
		assert.equal(view.smellTypeName, 'print');
		assert.equal(view.smellTypeCode, 'T201');
		assert.equal(view.location, 'print_usage.py:5');
		assert.equal(view.messageHtml, '<code>print</code> found');
		assert.equal(view.fixability, 'needsJudgement');
		assert.equal(view.fixabilityLabel, "Ruff can't safely fix this, so it needs your judgement.");
	});

	test('fixability wording follows the finding', () => {
		assert.equal(
			panelView(canFix, false, loadingDocumentation(canFix)).fixabilityLabel,
			'Ruff can fix this automatically.',
		);
		const unknown = sampleFindings(folder)[1];
		assert.equal(
			panelView(unknown, false, loadingDocumentation(unknown)).fixabilityLabel,
			'Ruff can sometimes fix this automatically.',
		);
	});

	test('carries the outdated flag', () => {
		assert.equal(panelView(complexity, true, loadingDocumentation(complexity)).outdated, true);
		assert.equal(panelView(complexity, false, loadingDocumentation(complexity)).outdated, false);
	});

	test('the panel shows no analysis note', () => {
		assert.equal('analysisNote' in panelView(printFinding, false, loadingDocumentation(printFinding)), false);
	});

	test('documentation is labelled with the installed analyzer version', () => {
		const documentation = docs('C901', recorded('C901'));
		assert.equal(documentationLabel(documentation), 'Ruff 0.17.6 documentation');
		const ready = readyDocumentation(documentation);
		assert.equal(ready.state, 'ready');
		assert.equal(ready.label, 'Ruff 0.17.6 documentation');
	});

	test('loading and unavailable documentation say so, with the reason', () => {
		assert.deepEqual(loadingDocumentation(noSelfUse), { state: 'loading', message: 'Loading Ruff documentation…' });
		assert.deepEqual(unavailableDocumentation(noSelfUse, new Error('Ruff 0.17.6 has no rule PLR6301.')), {
			state: 'unavailable',
			message: "Ruff documentation for PLR6301 isn't available.",
			detail: 'Ruff 0.17.6 has no rule PLR6301.',
		});
	});
});

suite('panel markdown', () => {
	test('renders recorded Ruff documentation with highlighted Python', () => {
		const html = renderMarkdown(recorded('T201'));
		assert.match(html, /<pre><code class="language-python"><span class="hljs-/);
	});

	test('the shallowest heading becomes h3, below the panel title and documentation label', () => {
		// The text form starts with "# print (T201)"; JSON's explanation starts at "##".
		assert.match(renderMarkdown(recorded('T201')), /^<h3>print \(T201\)<\/h3>/);
		assert.match(
			renderMarkdown('## What it does\n\nText.\n\n### Detail'),
			/^<h3>What it does<\/h3>[\s\S]*<h4>Detail<\/h4>/,
		);
		assert.doesNotMatch(renderMarkdown(recorded('C901')), /<h[12][ >]/);
	});

	test('raw HTML is escaped, never rendered', () => {
		const html = renderMarkdown('Hi <script>alert(1)</script> <img src=x onerror=alert(1)>');
		assert.doesNotMatch(html, /<script|<img/);
		assert.match(html, /&lt;script&gt;/);
	});

	test('keeps web links and drops relative and script links to their text', () => {
		const html = renderMarkdown(recorded('PLR6301'));
		assert.match(html, /<a href="https:\/\/docs\.python\.org\/3\/library\/typing\.html#typing\.override"/);
		assert.equal(renderMarkdown('[settings](../settings.md#x)').trim(), '<p>settings</p>');
		assert.equal(renderMarkdown('[run](javascript:alert(1))').trim(), '<p>[run](javascript:alert(1))</p>');
		assert.equal(
			renderMarkdown('[a](https://a.example) and [b](b.md)').trim(),
			'<p><a href="https://a.example" title="https://a.example">a</a> and b</p>',
		);
	});

	test('images are not rendered', () => {
		assert.doesNotMatch(renderMarkdown('![x](https://example.com/x.png)'), /<img/);
	});

	test('code in other languages is escaped, not highlighted', () => {
		const html = renderMarkdown('```toml\n[tool.ruff]\nx = "<b>"\n```');
		assert.doesNotMatch(html, /hljs-/);
		assert.match(html, /&lt;b&gt;/);
	});
});

suite('panel html', () => {
	const resources = {
		cspSource: 'https://webview.example',
		scriptUri: 'https://webview.example/dist/webview/panel.js',
		styleUri: 'https://webview.example/media/panel.css',
		codiconsUri: 'https://webview.example/codicons/codicon.css',
	};
	const view = panelView(printFinding, true, readyDocumentation(docs('T201', recorded('T201'))));
	const html = panelHtml(resources, view, 'abc123');

	test('the CSP allows only extension styles and fonts and the nonce script', () => {
		const csp = contentSecurityPolicy(resources.cspSource, 'abc123');
		assert.equal(
			csp,
			"default-src 'none'; style-src https://webview.example; font-src https://webview.example; script-src 'nonce-abc123'",
		);
		assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
		assert.ok(html.includes(`content="${csp.replace(/'/g, '&#39;')}"`));
	});

	test('the only executable script is the external, nonce’d one', () => {
		const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
		assert.equal(scripts.length, 2);
		const [data, code] = scripts as [RegExpExecArray, RegExpExecArray];
		assert.match(data[1], /type="application\/json"/);
		assert.match(code[1], /nonce="abc123" src="https:\/\/webview\.example\/dist\/webview\/panel\.js"/);
		assert.equal(code[2], '');
		assert.doesNotMatch(html, /\son[a-z]+=|<style|style="/i);
	});

	test('the initial data block holds the view and cannot close its element', () => {
		const block = /<script id="initial-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)?.[1];
		assert.ok(block);
		assert.doesNotMatch(block, /</);
		assert.deepEqual(JSON.parse(block), view);
	});

	test('serialisation escapes "<" and line separators', () => {
		const serialised = serializeForWebview({ text: '</script><b>\u2028\u2029' });
		assert.equal(serialised, '{"text":"\\u003c/script>\\u003cb>\\u2028\\u2029"}');
		assert.deepEqual(JSON.parse(serialised), { text: '</script><b>\u2028\u2029' });
	});
});

suite('panel messages', () => {
	test('accepts the protocol', () => {
		assert.deepEqual(parseWebviewMessage({ type: 'ready' }), { type: 'ready' });
		assert.deepEqual(parseWebviewMessage({ type: 'action', action: 'revealLocation', view: 2 }), {
			type: 'action',
			action: 'revealLocation',
			view: 2,
		});
		// Every action names the page it was drawn in.
		assert.equal(parseWebviewMessage({ type: 'action', action: 'revealLocation' }), undefined);
		const summary = {
			heading: 'print T201',
			location: 'print_usage.py:5',
			fixability: "Ruff can't safely fix this, so it needs your judgement.",
			outdatedNotice: null,
			documentationLabel: 'Ruff 0.17.6 documentation',
			documentationState: 'ready',
			documentationOpen: true,
			explanation: null,
			suggestion: null,
			actions: ['revealLocation'],
			evidence: [],
			checks: [],
			notices: [],
			announcement: '',
			focused: null,
		};
		assert.deepEqual(parseWebviewMessage({ type: 'rendered', summary }), { type: 'rendered', summary });
	});

	test('ignores malformed or unknown messages', () => {
		for (const message of [
			null,
			'ready',
			{},
			{ type: 'explain' },
			{ type: 'action', action: 'apply' },
			{ type: 'action' },
			{ type: 'rendered', summary: { heading: 1 } },
		]) {
			assert.equal(parseWebviewMessage(message), undefined, JSON.stringify(message));
		}
	});
});
