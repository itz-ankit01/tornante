/**
 * URL of the engine worklet script.
 *
 * `?worker&url` makes Vite treat ./worklet.ts as a worker entry: in development it is served as a
 * module, in a build it is bundled with its imports into one script next to the other assets.
 * This is the only bundler-specific line in the audio domain; if the script cannot be loaded for
 * any reason the oscillator engine takes over (see ../audio.ts).
 */
import workletUrl from './worklet?worker&url';

export const ENGINE_WORKLET_URL: string = workletUrl;
