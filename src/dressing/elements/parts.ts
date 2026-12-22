/**
 * Where the element builders put their triangles: one set of mesh builders per road chunk and
 * material ("bucket"), so the kit ends up as a handful of merged meshes per chunk that the
 * handle shows and hides by distance.
 */
import { MeshBuilder, type ColliderBox } from '../mesh-builder';

/**
 * Buckets. `…Near` / `…Far` pairs are the two levels of detail of one thing; everything else is
 * drawn at one detail and simply hidden beyond its range.
 */
export const BUCKETS = [
  'steelNear', 'steelFar', 'sheet',
  'rockNear', 'rockFar',
  'drystone', 'retaining', 'ashlar', 'concrete',
  'gravel', 'litter', 'foliage', 'wood', 'glow',
] as const;
export type BucketName = (typeof BUCKETS)[number];

export type Parts = Record<BucketName, MeshBuilder> & {
  colliders: ColliderBox[];
  /** triangles added per element kind (finest level of detail), for the stats */
  kinds: Record<string, number>;
};

export function createParts(): Parts {
  const p = { colliders: [] as ColliderBox[], kinds: {} as Record<string, number> } as Parts;
  for (const b of BUCKETS) p[b] = new MeshBuilder(256, 768);
  return p;
}

/** Runs `fn` and books the triangles it added to `bucket` under `kind`. */
export function tally(parts: Parts, bucket: BucketName, kind: string, fn: () => void): void {
  const before = parts[bucket].triangleCount;
  fn();
  parts.kinds[kind] = (parts.kinds[kind] ?? 0) + parts[bucket].triangleCount - before;
}

/** The road cut into chunks of about `chunkLength` metres; structures get chunks of their own. */
export class ChunkSet {
  readonly count: number;
  readonly size: number;
  readonly chunks: Parts[] = [];
  private readonly extras: { name: string; parts: Parts }[] = [];

  constructor(readonly length: number, readonly closed: boolean, chunkLength: number) {
    this.count = Math.max(1, Math.round(length / chunkLength));
    this.size = length / this.count;
    for (let i = 0; i < this.count; i++) this.chunks.push(createParts());
  }

  index(distance: number): number {
    let d = distance;
    if (this.closed) d = ((d % this.length) + this.length) % this.length;
    return Math.min(this.count - 1, Math.max(0, Math.floor(d / this.size)));
  }

  at(distance: number): Parts {
    return this.chunks[this.index(distance)]!;
  }

  /** A chunk outside the regular grid (a viaduct, a tunnel): culled and counted on its own. */
  extra(name: string): Parts {
    const parts = createParts();
    this.extras.push({ name, parts });
    return parts;
  }

  all(): { name: string; parts: Parts }[] {
    return [...this.chunks.map((parts, i) => ({ name: `chunk-${i}`, parts })), ...this.extras];
  }
}
