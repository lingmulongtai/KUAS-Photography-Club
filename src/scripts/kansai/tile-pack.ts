type ReadSlot = (slot: number) => Uint8Array<ArrayBuffer>;

/** Packed vector tiles start with a little-endian offset table, followed by gzip members in row order. */
export async function openTilePack(url: string, span: number) {
  const tableBytes = (span * span + 1) * 4;
  const prefixSize = Math.max(65536, tableBytes);

  function offsets(bytes: Uint8Array, total: number) {
    if (bytes.length < tableBytes) throw new Error('Incomplete tile table in ' + url);
    const table = new DataView(bytes.buffer, bytes.byteOffset, tableBytes);
    const at = (slot: number) => table.getUint32(slot * 4, true);
    if (at(0) !== tableBytes || at(span * span) !== total) throw new Error('Invalid tile pack size in ' + url);
    for (let i = 0; i < span * span; i++) {
      if (at(i) > at(i + 1)) throw new Error('Unordered tile offsets in ' + url);
    }
    return at;
  }

  async function wholePack(response: Response) {
    if (response.status !== 200) throw new Error(url + ' ' + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const at = offsets(bytes, bytes.length);
    return (slot: number) => bytes.subarray(at(slot), at(slot + 1));
  }

  const first = await fetch(url, { headers: { Range: `bytes=0-${prefixSize - 1}` } });
  if (first.status === 200) return wholePack(first);
  if (first.status === 416) return wholePack(await fetch(url));
  if (first.status !== 206) throw new Error(url + ' ' + first.status);
  const prefix = new Uint8Array(await first.arrayBuffer());
  const total = Number(first.headers.get('Content-Range')?.split('/')[1]);
  const range = (start: number, end: number) => `bytes ${start}-${end - 1}/${total}`;
  if (first.headers.get('Content-Range') !== range(0, prefix.length) || prefix.length !== Math.min(total, prefixSize)) {
    return wholePack(await fetch(url));
  }
  const at = offsets(prefix, total);
  const etag = first.headers.get('ETag');
  const rows = new Map<number, Promise<ReadSlot>>();
  let whole: Promise<ReadSlot> | undefined;
  function useWhole(response?: Response) {
    if (whole) {
      if (response) void response.body?.cancel();
      return whole;
    }
    whole = (response ? wholePack(response) : fetch(url).then(wholePack)).catch(error => {
      whole = undefined;
      throw error;
    });
    return whole;
  }

  // Cache adjacent tiles together as visitors move. If the deployment changes, use the new
  // pack's own offsets for every subsequent read, including the request that observed it.
  async function readRow(row: number, validator: string): Promise<ReadSlot> {
    const start = at(row * span), end = at((row + 1) * span);
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}`, 'If-Range': validator } });
    if (res.status === 206 && res.headers.get('Content-Range') === range(start, end) && res.headers.get('ETag') === validator) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === end - start) return slot => bytes.subarray(at(slot) - start, at(slot + 1) - start);
    } else if (!res.ok && res.status !== 416) {
      throw new Error(url + ' ' + res.status);
    }
    if (res.status !== 200 && !res.bodyUsed) await res.body?.cancel();
    return useWhole(res.status === 200 ? res : undefined);
  }

  return async (slot: number) => {
    if (whole) return (await whole)(slot);
    const start = at(slot), end = at(slot + 1);
    if (start === end || end <= prefix.length) return prefix.subarray(start, end);
    // Only join partial responses when the host supplies a strong validator.
    if (!etag?.startsWith('"')) return (await useWhole())(slot);
    const row = Math.floor(slot / span);
    let pending = rows.get(row);
    if (!pending) {
      pending = readRow(row, etag).catch(error => { rows.delete(row); throw error; });
      rows.set(row, pending);
    }
    return pending.then(async read => whole ? (await whole)(slot) : read(slot));
  };
}
