import pkg from '../package.json' with { type: 'json' };

/** The app's name, as logs and the API give it. */
export const APP_NAME = 'utube';

/** The app's version, from package.json. */
export const VERSION: string = pkg.version;
