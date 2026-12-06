/**
 * Build public/kyoto/stars.bin from the public-domain Yale Bright Star Catalogue (BSC5, 5th Revised Ed.).
 * Source: Harvard SAO Telescope Data Center mirror (http://tdc-www.harvard.edu/catalogs/bsc5.dat.gz).
 * Usage: node tools/kyoto-data/build-stars.mjs
 */
import { writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BSC5_URL = 'http://tdc-www.harvard.edu/catalogs/bsc5.dat.gz';
const MAX_VMAG = 6.2;
const SPECTRAL_ORDER = 'OBAFGKM';

function sliceFloat(line, start1Based, end1Based) {
  const s = line.slice(start1Based - 1, end1Based).trim();
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function spectralClass(spRaw) {
  const s = spRaw.trim().toUpperCase();
  const m = s.match(/[OBAFGKM]/);
  return m ? SPECTRAL_ORDER.indexOf(m[0]) : 7;
}

async function main() {
  const res = await fetch(BSC5_URL);
  if (!res.ok) throw new Error(`Failed to fetch BSC5 catalog: ${res.status} ${res.statusText}`);
  const gz = Buffer.from(await res.arrayBuffer());
  const ascii = gunzipSync(gz).toString('ascii');
  const lines = ascii.split(/\r?\n/).filter(Boolean);

  const stars = [];
  for (const line of lines) {
    // 1-based byte columns per Harvard TDC / ADC V/50 bsc5.readme:
    // RAh 76-77, RAm 78-79, RAs 80-83, DE- 84, DEd 85-86, DEm 87-88, DEs 89-90
    // Vmag 103-107, B-V 110-114, SpType 128-147
    const rah = sliceFloat(line, 76, 77);
    const ram = sliceFloat(line, 78, 79);
    const ras = sliceFloat(line, 80, 83);
    const deSign = line.slice(83, 84);
    const ded = sliceFloat(line, 85, 86);
    const dem = sliceFloat(line, 87, 88);
    const des = sliceFloat(line, 89, 90);
    const vmag = sliceFloat(line, 103, 107);
    if (!Number.isFinite(rah) || !Number.isFinite(ram) || !Number.isFinite(ras) ||
        !Number.isFinite(ded) || !Number.isFinite(dem) || !Number.isFinite(des) ||
        !Number.isFinite(vmag) || vmag > MAX_VMAG) {
      continue;
    }
    const bv = sliceFloat(line, 110, 114);
    const sp = spectralClass(line.slice(127, 147));

    const raRad = ((rah + ram / 60 + ras / 3600) * 15 * Math.PI) / 180;
    const decDeg = (deSign === '-' ? -1 : 1) * (ded + dem / 60 + des / 3600);
    const decRad = (decDeg * Math.PI) / 180;

    const cosDec = Math.cos(decRad);
    const x = cosDec * Math.cos(raRad);
    const y = cosDec * Math.sin(raRad);
    const z = Math.sin(decRad);

    stars.push({
      hr: line.slice(0, 4).trim(),
      name: line.slice(4, 14).trim(),
      x,
      y,
      z,
      vmag,
      bv,
      sp,
    });
  }

  stars.sort((a, b) => a.vmag - b.vmag);
  if (stars.length === 0 || stars.length > 65535) {
    throw new Error(`Unexpected star count: ${stars.length}`);
  }

  const out = Buffer.alloc(8 + stars.length * 12);
  out.write('STAR', 0, 4, 'ascii');
  out.writeUInt16LE(1, 4);
  out.writeUInt16LE(stars.length, 6);

  let off = 8;
  for (const s of stars) {
    const q = (v) => Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
    out.writeInt16LE(q(s.x), off);
    out.writeInt16LE(q(s.y), off + 2);
    out.writeInt16LE(q(s.z), off + 4);
    out.writeInt16LE(Math.round(s.vmag * 100), off + 6);
    out.writeInt16LE(Number.isFinite(s.bv) ? Math.round(Math.max(-0.5, Math.min(3.0, s.bv)) * 100) : 9999, off + 8);
    out.writeUInt16LE(s.sp, off + 10);
    off += 12;
  }

  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dest = join(root, 'public', 'kyoto', 'stars.bin');
  writeFileSync(dest, out);
  console.log(`Wrote ${stars.length} BSC5 stars (Vmag <= ${MAX_VMAG}) -> ${dest} (${out.byteLength} bytes)`);
  console.log('Top 5:', stars.slice(0, 5).map((s) => `${s.name || 'HR' + s.hr} V=${s.vmag}`).join(', '));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
