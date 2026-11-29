// How long control scans take: the average over the last minute (kept in one-second blocks) and the longest since startup.
export function scanTimes() {
  const blocks: { at: number; ms: number; n: number }[] = [];
  let max = 0, avg = 0;
  return {
    add(tookMs: number, now: number) {
      max = Math.max(max, tookMs);
      let block = blocks.at(-1);
      if (!block || now - block.at >= 1000) {
        while (blocks.length && now - blocks[0].at > 60_000) blocks.shift();
        const n = blocks.reduce((s, b) => s + b.n, 0);
        if (n) avg = blocks.reduce((s, b) => s + b.ms, 0) / n; // the average moves once a second
        blocks.push(block = { at: now, ms: 0, n: 0 });
      }
      block.ms += tookMs; block.n++;
    },
    get: () => ({ avgMs: Math.round(avg * 100) / 100, maxMs: Math.round(max * 100) / 100 }),
  };
}
