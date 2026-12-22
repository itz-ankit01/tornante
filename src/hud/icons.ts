/**
 * The HUD's icon set: thin-stroke line icons drawn on a 24 × 24 grid, built as SVG nodes
 * (never markup strings). All are original shapes.
 */
import { svg } from './dom';

export type IconName = 'sound' | 'muted' | 'pause' | 'up' | 'down' | 'left' | 'right' | 'resume' | 'restart';

const PATHS: Readonly<Record<IconName, readonly string[]>> = {
  // speaker body, then two wave arcs
  sound: ['M4.5 9.6h2.9l4.1-3.4v11.6l-4.1-3.4H4.5z', 'M15 9.4a3.7 3.7 0 0 1 0 5.2', 'M17.5 6.9a7.2 7.2 0 0 1 0 10.2'],
  muted: ['M4.5 9.6h2.9l4.1-3.4v11.6l-4.1-3.4H4.5z', 'M15.4 9.6l4.8 4.8', 'M20.2 9.6l-4.8 4.8'],
  pause: ['M9.2 6.5v11', 'M14.8 6.5v11'],
  up: ['M7.5 13.8L12 9.2l4.5 4.6'],
  down: ['M7.5 10.2L12 14.8l4.5-4.6'],
  left: ['M13.8 7.5L9.2 12l4.6 4.5'],
  right: ['M10.2 7.5l4.6 4.5-4.6 4.5'],
  resume: ['M8.5 6.2v11.6l9.3-5.8z'],
  restart: ['M18.6 12a6.6 6.6 0 1 1-2.2-4.9', 'M18.8 4.6v3.6h-3.6'],
};

export function icon(doc: Document, name: IconName, className = 'hud2-icon'): SVGSVGElement {
  const root = svg(doc, 'svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  root.setAttribute('class', className);
  for (const d of PATHS[name]) root.appendChild(svg(doc, 'path', { d }));
  return root;
}
