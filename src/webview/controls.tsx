import { createContext, type ComponentChildren } from 'preact';
import { useContext } from 'preact/hooks';
import type { ActionMessage } from '../panel/messages';
import type { NoticeView } from '../panel/reviewView';

type Unaddressed<T> = T extends unknown ? Omit<T, 'type' | 'view'> : never;
// What a control asks for; the page adds the view revision.
export type Intention = Unaddressed<ActionMessage>;

export const Send = createContext<(intention: Intention) => void>(() => undefined);

export const Icon = ({ name }: { name: string }) => <span class={`codicon codicon-${name}`} aria-hidden="true" />;

export const Spinner = () => <Icon name="loading codicon-modifier-spin" />;

export const Label = ({ children }: { children: ComponentChildren }) => <h3 class="label">{children}</h3>;

// Only HTML escaped by the host's Markdown renderer is inserted as HTML.
export const Markdown = ({ html }: { html: string }) => (
	<div class="markdown-body result-text" dangerouslySetInnerHTML={{ __html: html }} />
);

const TONE_ICONS: Readonly<Record<NoticeView['tone'], string>> = {
	info: 'info',
	success: 'pass',
	warning: 'warning',
	error: 'error',
	progress: 'loading codicon-modifier-spin',
};

interface NoticeProps {
	readonly tone: NoticeView['tone'];
	readonly text: string;
	readonly icon?: string;
	readonly id?: string;
	readonly detail?: string | undefined;
	readonly children?: ComponentChildren;
}

export const Notice = ({ tone, text, icon = TONE_ICONS[tone], id, detail, children }: NoticeProps) => (
	<div class={`notice notice-${tone}`} id={id}>
		<Icon name={icon} />
		<span class="notice-text">
			{text}
			{detail && <span class="notice-detail block">{detail}</span>}
			{children}
		</span>
	</div>
);

interface ButtonProps {
	readonly intention: Intention;
	// Identifies the control when focus is restored after an update.
	readonly focusKey: string;
	readonly enabled?: boolean;
	readonly primary?: boolean;
	readonly describedBy?: string | undefined;
	readonly children: ComponentChildren;
}

// Unavailable controls stay focusable (aria-disabled), so focus never drops
// to the page when state changes.
export function Button({ intention, focusKey, enabled = true, primary = false, describedBy, children }: ButtonProps) {
	const send = useContext(Send);
	return (
		<button
			type="button"
			class={primary ? 'button' : 'button secondary'}
			data-action={intention.action}
			data-key={focusKey}
			aria-disabled={enabled ? undefined : 'true'}
			aria-describedby={describedBy}
			onClick={() => {
				if (enabled) {
					send(intention);
				}
			}}
		>
			{children}
		</button>
	);
}

interface LinkProps {
	readonly intention: Intention;
	readonly focusKey: string;
	readonly class: string;
	readonly icon: string;
	readonly title: string;
	readonly ariaLabel?: string;
	readonly text: string;
}

export function Link({ intention, focusKey, class: className, icon, title, ariaLabel, text }: LinkProps) {
	const send = useContext(Send);
	return (
		<button
			type="button"
			class={`link ${className}`}
			title={title}
			aria-label={ariaLabel}
			data-action={intention.action}
			data-key={focusKey}
			onClick={() => {
				send(intention);
			}}
		>
			<Icon name={icon} />
			<span class="path">{text}</span>
		</button>
	);
}
