/**
 * TSL functions of three r188 that @types/three 0.187 does not declare (or declares more
 * narrowly than they are used here), looked up on the module at run time and given types.
 */
import * as TSL from 'three/tsl';

/**
 * A TSL node whose value type the TypeScript compiler does not track. The typings of three 0.187
 * tie every operator to a value type; code written against r188 additions (or handed nodes by
 * them) has none to offer, and the shader compiler checks the types anyway.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LooseNode = any;

type Fn1 = (a: LooseNode) => LooseNode;
type Fn2 = (a: LooseNode, b: LooseNode) => LooseNode;

interface R188Tsl {
  packNormalToOctahedral: Fn1;
  unpackOctahedralToNormal: Fn1;
  getScreenPositionAndDepth: Fn2;
  isDepthInFront: Fn2;
  safeHalfFloat: Fn1;
  OnBeforeRenderPipeline?: (callback: () => void) => void;
}

const tsl = TSL as unknown as Partial<R188Tsl>;

function need<K extends keyof R188Tsl>(name: K): NonNullable<R188Tsl[K]> {
  const fn = tsl[name];
  if (fn === undefined) throw new Error(`three/tsl has no ${name}: three r188 is required`);
  return fn as NonNullable<R188Tsl[K]>;
}

/** vec3 direction → vec2 signed octahedral coordinates */
export const packNormalToOctahedral = need('packNormalToOctahedral');
/** vec2 signed octahedral coordinates → vec3 unit direction */
export const unpackOctahedralToNormal = need('unpackOctahedralToNormal');
/** (view position, projection matrix) → vec3(uv, depth) */
export const getScreenPositionAndDepth = need('getScreenPositionAndDepth');
/** (depth, reference depth) → bool: closer to the camera */
export const isDepthInFront = need('isDepthInFront');
/** vec4 → vec4 without NaN, negative or infinite values */
export const safeHalfFloat = need('safeHalfFloat');
