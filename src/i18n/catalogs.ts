// The web app's translations, built into the binary and served at /i18n/<code>.json. A language listed in
// languages.ts without a file here falls back to English in the browser.
import ar     from '../../web/app/i18n/ar.json';
import de     from '../../web/app/i18n/de.json';
import en     from '../../web/app/i18n/en.json';
import es     from '../../web/app/i18n/es.json';
import fr     from '../../web/app/i18n/fr.json';
import it     from '../../web/app/i18n/it.json';
import ja     from '../../web/app/i18n/ja.json';
import ko     from '../../web/app/i18n/ko.json';
import pt     from '../../web/app/i18n/pt.json';
import ru     from '../../web/app/i18n/ru.json';
import vi     from '../../web/app/i18n/vi.json';
import zhHans from '../../web/app/i18n/zh-Hans.json';
import zhHant from '../../web/app/i18n/zh-Hant.json';

/** Each language's messages, by language code. */
export const MESSAGES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    ar,
    de,
    en,
    es,
    fr,
    it,
    ja,
    ko,
    pt,
    ru,
    vi,
    'zh-Hans': zhHans,
    'zh-Hant': zhHant,
};

/** Each language's messages as JSON text, by language code. */
export const CATALOGS: ReadonlyMap<string, string> = new Map(
    Object.entries(MESSAGES).map(([code, messages]) => [code, JSON.stringify(messages)]),
);
