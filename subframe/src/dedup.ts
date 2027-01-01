export const RUN = 3;
export const FINE = 12;

export function difference(a: Uint8Array, b: Uint8Array, width: number, height: number) {
  let total = 0;
  for (let y = 0; y < height; y += 4) {
    for (let i = y * width, end = i + width; i < end; i++) total += Math.abs(a[i] - b[i]);
  }
  return total / (width * Math.ceil(height / 4));
}

function gap(differences: number[]) {
  const logs = differences.map((d) => Math.log(d + 0.01)).sort((a, b) => a - b);
  const total = logs.reduce((sum, v) => sum + v, 0);
  let below = 0, spread = 0, middle = 0, low = 0;
  for (let i = 1; i < logs.length; i++) {
    below += logs[i - 1];
    const left = below / i, share = i / logs.length;
    const next = share * (1 - share) * (left - (total - below) / (logs.length - i)) ** 2;
    if (next > spread) { spread = next; middle = (logs[i - 1] + logs[i]) / 2; low = left; }
  }
  return Math.exp(low) - 0.01 < 0.1 ? Math.exp(middle) - 0.01 : 0;
}

export function repeatLimit(differences: number[], percent: number) {
  const limit = gap(differences);
  const repeats = differences.filter((d) => d < limit).sort((a, b) => a - b);
  const count = Math.round((percent / 100) * repeats.length);
  return { share: repeats.length / Math.max(1, differences.length),
    limit: count === 0 ? 0 : count >= repeats.length ? limit : repeats[count - 1] + 1e-6 };
}

export async function retime(position: number, frames: number, repeat: (k: number) => Promise<boolean>) {
  const n = Math.floor(position + 1e-9);
  let start = n, end = n + 1;
  while (start > n - RUN && await repeat(start)) start--;
  while (end < n + 1 + RUN && await repeat(end)) end++;
  if (end - start < 2 || end >= frames || await repeat(start) || await repeat(end)) return position;
  return end - 1 + (position - start) / (end - start);
}
