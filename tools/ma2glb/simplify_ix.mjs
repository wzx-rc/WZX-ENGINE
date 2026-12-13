// Simplification meshoptimizer d'un maillage déjà séparé aux coutures d'UV : lit pos (f32 xyz), uv (f32 uv), idx (u32),
// écrit les nouveaux indices (u32, qui pointent toujours dans les sommets d'entrée : les sommets gardés sont un
// sous-ensemble, ce qui conserve la correspondance CLASSIC <-> BRUTE).
//   node simplify_ix.mjs <dir> <nom> <triangles visés> [erreur max]
import { MeshoptSimplifier } from 'meshoptimizer';
import fs from 'fs';
const [, , dir, name, trisArg, errArg] = process.argv;
const rd = (ext, T) => { const b = fs.readFileSync(`${dir}/${name}.${ext}`); return new T(b.buffer, b.byteOffset, b.byteLength / T.BYTES_PER_ELEMENT); };
const pos = rd('pos', Float32Array), uv = rd('uv', Float32Array), idx = rd('idx', Uint32Array);
await MeshoptSimplifier.ready;
MeshoptSimplifier.useExperimentalFeatures = true;
const target = Math.min(idx.length, Math.floor(+trisArg) * 3);
const [res, err] = MeshoptSimplifier.simplifyWithAttributes(idx, pos, 3, uv, 2, [0.4, 0.4], null, target, +(errArg || 0.02), []);
fs.writeFileSync(`${dir}/${name}.out`, Buffer.from(res.buffer, res.byteOffset, res.byteLength));
console.log(JSON.stringify({ name, tris_in: idx.length / 3, tris_out: res.length / 3, error: err }));
