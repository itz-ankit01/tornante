/**
 * The dev server of the look harness (capture.mjs --dev): the project's own configuration with
 * hot reload and the file watcher off. Other agents edit this working tree while a capture
 * runs, and a watched server would reload the page under it in the middle of a view.
 * Start a new server to pick up changes (the harness does, on every run).
 */
import { mergeConfig } from 'vite';
import base from '../../vite.config';

export default mergeConfig(base, { server: { hmr: false, watch: null } });
