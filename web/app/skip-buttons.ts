// The previous and next buttons in the player's own controls: beside play on a computer, and either side of the big
// play button on a phone. Shaka has places for them, but fills them only from its own queue, which μTube doesn't use.
import { effect, signal } from '@preact/signals';
import shaka              from 'shaka-player/dist/shaka-player.ui';
import { t }              from './i18n.ts';

/** Where the buttons lead: only somewhere in the playlist or the queue. Without it, there's nowhere to go. */
export const skips = signal<{ next?: () => void; previous?: () => void }>({});

type Way = keyof typeof skips.value;

const ICONS: Record<Way, string> = {
    next:     'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
    previous: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
};

/** One of the two buttons. */
class SkipButton extends shaka.ui.Element {
    private readonly button = document.createElement('button');
    private readonly stop: () => void;

    /**
     * Adds the button, and shows it while there's somewhere to go.
     *
     * @param {HTMLElement}       parent   Where it goes
     * @param {shaka.ui.Controls} controls The player's controls
     * @param {Way}               way      Which one it is
     * @param {boolean}           pair     Whether it keeps its place, greyed out, while only the other leads somewhere
     */
    constructor(
        parent: HTMLElement,
        controls: shaka.ui.Controls,
        private readonly way: Way,
        pair: boolean,
    ) {
        super(parent, controls);

        this.button.type      = 'button';
        this.button.className = `shaka-skip-${way}-button shaka-tooltip shaka-no-propagation`;
        this.button.innerHTML =
            `<svg class="shaka-ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[way]}"/></svg>`;
        this.updateLocalizedStrings();
        parent.append(this.button);

        // A tap while the controls are out of sight only brings them back.
        this.button.addEventListener('click', () => controls.isOpaque() && skips.value[way]?.());
        this.stop = effect(() => {
            const { next, previous } = skips.value;
            const there              = !!skips.value[way];

            this.button.disabled = !there;
            this.button.classList.toggle('shaka-hidden', !(there || (pair && (next || previous))));
        });
    }

    /**
     * Names it in the app's language.
     *
     * @return {void}
     */
    override updateLocalizedStrings(): void {
        this.button.ariaLabel = t(this.way === 'next' ? 'speakers.next' : 'speakers.previous');
    }

    /**
     * Frees it.
     *
     * @return {void}
     */
    override release(): void {
        this.stop();
        super.release();
    }
}

/**
 * Puts them in shaka's places, for every player made from now on.
 *
 * @return {void}
 */
export function installSkipButtons(): void {
    const { Controls } = shaka.ui;

    for (const way of ['next', 'previous'] as const) {
        const factory = (pair: boolean): shaka.extern.IUIElement.Factory => ({
            create: (parent, controls) => new SkipButton(parent, controls, way, pair),
        });

        Controls.registerElement(`skip_${way}`, factory(false));
        Controls.registerBigElement(`skip_${way}_always`, factory(true));
    }
}
