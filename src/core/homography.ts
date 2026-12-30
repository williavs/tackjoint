// Projective map between two planes from 4 point pairs (photo pixels -> board mm). 3x3 row-major, h[8] = 1.
type P = [number, number];

export function solveHomography(src: P[], dst: P[]): number[] {
  if (src.length !== 4 || dst.length !== 4) throw new Error(`homography: need exactly 4 point pairs, got ${src.length} and ${dst.length}`);
  // unknowns h0..h7; each pair gives: x h0 + y h1 + h2 - X x h6 - X y h7 = X ; x h3 + y h4 + h5 - Y x h6 - Y y h7 = Y
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -X * x, -X * y, X], [0, 0, 0, x, y, 1, -Y * x, -Y * y, Y]);
  }
  const scale = Math.max(...A.flatMap(r => r.slice(0, 8).map(Math.abs)), 1);
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12 * scale) throw new Error("homography: degenerate point set (three points are collinear or two coincide)");
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = c + 1; r < 8; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  const h = new Array<number>(8).fill(0);
  for (let r = 7; r >= 0; r--) {
    let s = A[r][8];
    for (let k = r + 1; k < 8; k++) s -= A[r][k] * h[k];
    h[r] = s / A[r][r];
  }
  return [...h, 1];
}

export function applyHomography(h: number[], p: P): P {
  const w = h[6] * p[0] + h[7] * p[1] + h[8];
  return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w];
}

export function invertHomography(h: number[]): number[] {
  const [a, b, c, d, e, f, g, i, j] = h;
  const A = e * j - f * i, B = -(d * j - f * g), C = d * i - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-300) throw new Error("homography: matrix is singular");
  const inv = [A, -(b * j - c * i), b * f - c * e, B, a * j - c * g, -(a * f - c * d), C, -(a * i - b * g), a * e - b * d];
  if (Math.abs(inv[8]) < 1e-300) throw new Error("homography: inverse cannot be normalised (last element is 0)");
  return inv.map(v => v / inv[8]);
}
