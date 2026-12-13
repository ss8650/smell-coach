// The finding panel's page. The host validates actions against the view
// revision (src/panel/messages.ts).
import { render } from 'preact';
import type { UpdateMessage, WebviewMessage } from '../panel/messages';
import type { PanelView } from '../panel/view';
import { Send, type Intention } from './controls';
import { OUTDATED, Panel } from './panel';
import { keyOf, summarize } from './report';

declare function acquireVsCodeApi(): { postMessage(message: WebviewMessage): void };

function byId(id: string): HTMLElement {
	const node = document.getElementById(id);
	if (!node) {
		throw new Error(`SmellCoach: the panel page has no #${id}.`);
	}
	return node;
}

const vscode = acquireVsCodeApi();
const root = byId('root');
const status = byId('status');
let shown: PanelView | undefined;

const findingKey = (view: PanelView): string => `${view.title}\0${view.location}`;

const announcements = (view: PanelView): string[] => [
	view.outdated ? OUTDATED : '',
	view.investigation?.announcements.explanation ?? '',
	view.investigation?.announcements.suggestion ?? '',
];

// When the focused control is gone, focus its replacement or section heading.
function restoreFocus(key: string): void {
	const section = key === 'preview' ? 'suggestion' : key.split(':')[1];
	const find = (wanted: string) => root.querySelector<HTMLElement>(`[data-key="${CSS.escape(wanted)}"]`);
	(find(key) ?? (section ? find(`heading:${section}`) : null))?.focus({ preventScroll: true });
}

// Scroll to a section that changed phase, not on progress within one.
function reveal(previous: PanelView, view: PanelView): void {
	const changed = (['suggestion', 'explanation'] as const).find((section) => {
		const kind = view.investigation?.[section]?.kind;
		return kind !== undefined && kind !== previous.investigation?.[section]?.kind;
	});
	if (!changed) {
		return;
	}
	const target = byId(changed);
	const { top } = target.getBoundingClientRect();
	if (top < 0 || top > window.innerHeight * 0.6) {
		target.scrollIntoView({ block: 'start' });
	}
}

function announce(previous: PanelView, view: PanelView): void {
	const before = announcements(previous);
	const changed = announcements(view).filter((text, index) => text !== '' && text !== before[index]);
	if (changed.length > 0) {
		status.textContent = changed.join(' ');
	}
}

function show(view: PanelView): void {
	const send = (intention: Intention) => {
		vscode.postMessage({ type: 'action', view: view.revision, ...intention });
	};
	const focused = document.activeElement;
	const focusKey = keyOf(root, focused);
	document.title = view.title;
	// The key gives each finding fresh disclosures.
	render(
		<Send.Provider value={send}>
			<Panel key={findingKey(view)} view={view} />
		</Send.Provider>,
		root,
	);
	if (focusKey !== null && document.activeElement !== focused) {
		restoreFocus(focusKey);
	}
	if (shown && findingKey(shown) === findingKey(view)) {
		reveal(shown, view);
		announce(shown, view);
	}
	shown = view;
	vscode.postMessage({ type: 'rendered', summary: summarize(root, status, view) });
}

window.addEventListener('message', (event: MessageEvent<UpdateMessage | undefined>) => {
	if (event.data?.type === 'update') {
		show(event.data.view);
	}
});

try {
	const initial = JSON.parse(byId('initial-data').textContent) as PanelView | null;
	if (initial) {
		show(initial);
	}
} catch (error) {
	console.error('SmellCoach: could not read the initial panel data.', error);
}
vscode.postMessage({ type: 'ready' });
