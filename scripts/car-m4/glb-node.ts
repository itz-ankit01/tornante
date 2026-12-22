/**
 * Reading a glb in Node, where three's GLTFLoader cannot decode images (it needs the browser's URL and image
 * APIs and fails on the first embedded texture).
 *
 *   const { glb, json } = stripImages(readFileSync(path));   // json: the file's own glTF JSON, untouched
 *   const gltf = await new GLTFLoader().parseAsync(glb, '');  // geometry, nodes, material names and factors
 *
 * `glb` is the same file without its images, textures and samplers and without the material slots that point at
 * them; the binary chunk is passed through as it is (the image bytes are simply no longer referenced).
 */
export interface GltfJson {
  asset: { copyright?: string; generator?: string; version: string };
  scenes: { nodes: number[] }[];
  nodes: { name: string; mesh?: number; children?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  meshes: { name: string; primitives: { attributes: Record<string, number>; indices: number; material: number }[] }[];
  materials: Record<string, unknown>[];
  accessors: { count: number; componentType: number; type: string; bufferView: number; min?: number[]; max?: number[] }[];
  bufferViews: { byteLength: number; byteOffset?: number }[];
  images?: { name?: string; mimeType?: string; bufferView?: number; uri?: string }[];
  textures?: unknown[];
  samplers?: unknown[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
}

const TEXTURE_SLOTS = ['baseColorTexture', 'metallicRoughnessTexture', 'normalTexture', 'occlusionTexture', 'emissiveTexture'];

function dropTextureSlots(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) dropTextureSlots(item);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const child = record[key];
    const isSlot = TEXTURE_SLOTS.includes(key) || (/Texture$/.test(key) && typeof child === 'object' && child !== null && 'index' in (child as object));
    if (isSlot) delete record[key];
    else dropTextureSlots(child);
  }
}

export function stripImages(file: Uint8Array): { glb: ArrayBuffer; json: GltfJson } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('not a glb file');
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a) throw new Error('the first glb chunk is not JSON');
  const decoder = new TextDecoder();
  const jsonText = decoder.decode(file.subarray(20, 20 + jsonLength));
  const json = JSON.parse(jsonText) as GltfJson;
  const rest = file.subarray(20 + jsonLength); // the binary chunk with its own header

  const lean = JSON.parse(jsonText) as GltfJson;
  delete lean.images;
  delete lean.textures;
  delete lean.samplers;
  dropTextureSlots(lean.materials);
  if (lean.extensionsUsed) lean.extensionsUsed = lean.extensionsUsed.filter((name) => !/texture/i.test(name));
  if (lean.extensionsRequired) lean.extensionsRequired = lean.extensionsRequired.filter((name) => !/texture/i.test(name));

  let leanBytes = new TextEncoder().encode(JSON.stringify(lean));
  const padded = Math.ceil(leanBytes.length / 4) * 4;
  if (padded !== leanBytes.length) {
    const grown = new Uint8Array(padded).fill(0x20);
    grown.set(leanBytes);
    leanBytes = grown;
  }
  const out = new Uint8Array(20 + leanBytes.length + rest.length);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, 0x46546c67, true);
  outView.setUint32(4, 2, true);
  outView.setUint32(8, out.length, true);
  outView.setUint32(12, leanBytes.length, true);
  outView.setUint32(16, 0x4e4f534a, true);
  out.set(leanBytes, 20);
  out.set(rest, 20 + leanBytes.length);
  return { glb: out.buffer, json };
}
