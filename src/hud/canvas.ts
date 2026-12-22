/**
 * Keeps a canvas's backing store matched to its on-screen size at the device pixel ratio, so the
 * route card and the rev arc stay crisp from 1280 × 720 to 2560 × 1600 and across display changes.
 *
 * The size comes from a ResizeObserver (device-pixel content box where available), never from
 * reading layout during a frame.
 */

export interface CanvasBox {
  /** size in CSS pixels */
  cssW: number;
  cssH: number;
  /** size of the backing store in device pixels */
  pxW: number;
  pxH: number;
}

export interface CanvasSizer {
  readonly box: Readonly<CanvasBox>;
  /**
   * Applies a pending size to the canvas (which clears it). Returns true when the size changed
   * since the last call, so the caller knows to rebuild gradients and redraw.
   */
  apply(): boolean;
  /** True while a size change is waiting to be applied. */
  readonly dirty: boolean;
  dispose(): void;
}

const MAX_PIXEL_RATIO = 3;

export function watchCanvasSize(canvas: HTMLCanvasElement, onChange?: () => void): CanvasSizer {
  const win = canvas.ownerDocument.defaultView;
  const box: CanvasBox = { cssW: 0, cssH: 0, pxW: 0, pxH: 0 };
  let dirty = true;
  let notify = false; // off during construction: the caller is not ready to redraw yet

  const ratio = (): number => Math.min(MAX_PIXEL_RATIO, Math.max(1, win?.devicePixelRatio ?? 1));

  const set = (cssW: number, cssH: number, pxW: number, pxH: number): void => {
    if (cssW === box.cssW && cssH === box.cssH && pxW === box.pxW && pxH === box.pxH) return;
    box.cssW = cssW;
    box.cssH = cssH;
    box.pxW = pxW;
    box.pxH = pxH;
    dirty = true;
    if (notify) onChange?.();
  };

  const measure = (): void => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const dpr = ratio();
    set(w, h, Math.round(w * dpr), Math.round(h * dpr));
  };

  let observer: ResizeObserver | null = null;
  // true once the observer has reported exact device pixels (it then also notices pixel-ratio changes)
  let exact = false;
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry === undefined) return;
      const w = entry.contentRect.width;
      const h = entry.contentRect.height;
      const dpr = ratio();
      const device = entry.devicePixelContentBoxSize?.[0];
      exact = device !== undefined;
      const wantW = Math.round(w * dpr);
      const wantH = Math.round(h * dpr);
      // the device-pixel box is exact, but only usable below the pixel-ratio cap
      if (device !== undefined && (win?.devicePixelRatio ?? 1) <= MAX_PIXEL_RATIO) {
        // Under an emulated pixel ratio (browser device mode, automated captures) this box is
        // still reported in the real display's pixels, which would leave the canvas soft: when it
        // disagrees with the page's own ratio by more than rounding, take the larger of the two.
        const off = Math.abs(device.inlineSize - wantW) > 1 || Math.abs(device.blockSize - wantH) > 1;
        if (off) set(w, h, Math.max(device.inlineSize, wantW), Math.max(device.blockSize, wantH));
        else set(w, h, device.inlineSize, device.blockSize);
      } else {
        set(w, h, wantW, wantH);
      }
    });
    try {
      observer.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      // Safari has no device-pixel box: observe the content box and multiply by the pixel ratio
      observer.observe(canvas);
    }
  } else {
    measure();
  }
  // a browser zoom or a move to another display changes the pixel ratio without resizing the box
  const onWindowResize = (): void => {
    if (!exact) measure();
  };
  win?.addEventListener('resize', onWindowResize);
  notify = true;

  return {
    box,
    get dirty(): boolean {
      return dirty;
    },
    apply(): boolean {
      if (!dirty) return false;
      dirty = false;
      if (box.pxW >= 1 && box.pxH >= 1) {
        if (canvas.width !== box.pxW) canvas.width = box.pxW;
        if (canvas.height !== box.pxH) canvas.height = box.pxH;
      }
      return true;
    },
    dispose(): void {
      observer?.disconnect();
      win?.removeEventListener('resize', onWindowResize);
    },
  };
}
