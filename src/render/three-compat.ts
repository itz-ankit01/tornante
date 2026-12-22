/**
 * three r188 runtime features that @types/three 0.187 does not declare yet, accessed through
 * narrow local types so the rest of the render lane stays strictly typed.
 */
import * as THREE from 'three/webgpu';
import type { WebGPURenderer } from 'three/webgpu';
import type { GpuTimerLike } from './timing';

/** Renderer members added in r188 (frame control) or kept private. */
export interface R188RendererExtras {
  /** r188: when false the app calls updateFrame() once per frame */
  frameAutoUpdate: boolean;
  /** r188: finishes the current frame (resets info, resolves timestamps, advances the node frame) */
  updateFrame(deltaTime?: number): void;
}

export type R188Renderer = WebGPURenderer & R188RendererExtras;

export function asR188(renderer: WebGPURenderer): R188Renderer {
  return renderer as R188Renderer;
}

/** Whether this three build has r188 frame control (frameAutoUpdate + updateFrame). */
export function hasFrameControl(renderer: WebGPURenderer): boolean {
  const r = renderer as Partial<R188RendererExtras>;
  return typeof r.updateFrame === 'function' && typeof r.frameAutoUpdate === 'boolean';
}

interface GPUTimerConstructor {
  new (renderer: WebGPURenderer): GpuTimerLike;
}

/** r188 GPUTimer, only when the renderer exposes the `timestamp-query` feature. */
export function createGpuTimer(renderer: WebGPURenderer): GpuTimerLike | null {
  const ctor = (THREE as unknown as { GPUTimer?: GPUTimerConstructor }).GPUTimer;
  if (ctor === undefined) return null;
  let supported = false;
  try {
    supported = renderer.hasFeature('timestamp-query');
  } catch {
    supported = false;
  }
  return supported ? new ctor(renderer) : null;
}

/** Backend facts reported by the HUD and the lane report. */
export interface BackendInfo {
  readonly isWebGPUBackend: boolean;
  /** WebGPU compatibility mode (no core-features-and-limits); null on WebGL2 */
  readonly compatibilityMode: boolean | null;
  readonly timestampQuery: boolean;
}

export function backendInfo(renderer: WebGPURenderer): BackendInfo {
  const backend = renderer.backend as unknown as { isWebGPUBackend?: boolean; compatibilityMode?: boolean | null };
  const isWebGPUBackend = backend.isWebGPUBackend === true;
  let timestampQuery = false;
  try {
    timestampQuery = renderer.hasFeature('timestamp-query');
  } catch {
    timestampQuery = false;
  }
  return {
    isWebGPUBackend,
    compatibilityMode: isWebGPUBackend ? backend.compatibilityMode === true : null,
    timestampQuery,
  };
}
