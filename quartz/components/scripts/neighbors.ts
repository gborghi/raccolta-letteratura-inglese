// Cosine neighbours over the precomputed int8 matrix (vec.bin). Each row is
// round(127 * unit vector), so dot / (127*127) is the cosine. No model load.

export function topNeighborRows(
  vec: Int8Array,
  dim: number,
  source: number,
  k: number,
  skip?: (row: number) => boolean,
): { row: number; score: number }[] {
  if (dim <= 0 || k <= 0) return []
  const n = Math.floor(vec.length / dim)
  if (source < 0 || source >= n) return []
  const src = source * dim
  const scored: { row: number; score: number }[] = []
  for (let r = 0; r < n; r++) {
    if (r === source || skip?.(r)) continue
    let dot = 0
    const o = r * dim
    for (let i = 0; i < dim; i++) dot += vec[o + i] * vec[src + i]
    scored.push({ row: r, score: dot / (127 * 127) })
  }
  scored.sort((a, b) => b.score - a.score || a.row - b.row)
  return scored.slice(0, k)
}
