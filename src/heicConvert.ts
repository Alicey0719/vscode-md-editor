// Convert HEIC/HEIF images (iPhone photos) to JPEG.
//
// Chromium cannot decode HEVC, and bundling a decoder would pull LGPL'd,
// patent-encumbered code into the extension, so we shell out to a converter the
// OS ships (macOS `sips`) or the user has installed (libheif, pillow-heif,
// ImageMagick). Whatever produced it, the JPEG is stripped of Exif (GPS,
// camera, time) before it is saved.
//
// Orientation: HEIF rotates with its own irot/imir boxes and says to ignore
// the Exif orientation (Samsung phones, for one, write 6 next to upright
// pixels). libheif-based tools apply irot/imir to the pixels, so their Exif
// orientation must go too, or browsers rotate the photo a second time.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripJpegMetadata } from './jpegMetadata';

const TIMEOUT_MS = 60_000;
const QUALITY = '90';

// pillow-heif bundles a current libheif, which reads recent iPhone photos
// that distro builds reject (Ubuntu 22.04 ships libheif 1.12: "Metadata not
// correctly assigned to image"). It applies irot/imir like every libheif
// tool; the JPEG is saved without Exif and with the ICC profile.
const PILLOW_SCRIPT = [
  'import sys',
  'try:',
  '    import pillow_heif',
  '    from PIL import Image',
  'except ImportError:',
  "    sys.exit('pillow-heif not installed')",
  'pillow_heif.register_heif_opener()',
  'with Image.open(sys.argv[1]) as im:',
  "    out = im.convert('RGB')",
  "    out.save(sys.argv[2], 'JPEG', quality=int(sys.argv[3]), icc_profile=im.info.get('icc_profile'))",
].join('\n');

interface Converter {
  cmd: string;
  args: (input: string, output: string) => string[];
  // Leaves pixels unrotated and relies on the Exif orientation it writes.
  keepsOrientation?: boolean;
}

function converters(): Converter[] {
  const python = (cmd: string, ...pre: string[]): Converter => ({
    cmd,
    args: (i, o) => [...pre, '-c', PILLOW_SCRIPT, i, o, QUALITY],
  });
  // No -auto-orient: libheif has already applied irot/imir (see above).
  // `+profile "!icc,*"`: drop every embedded profile (Exif, XMP, IPTC) but ICC.
  const imageMagick = (cmd: string): Converter => ({
    cmd,
    args: (i, o) => [`${i}[0]`, '+profile', '!icc,*', '-quality', QUALITY, o],
  });
  // On Windows `convert` is the built-in filesystem converter, never ImageMagick.
  if (process.platform === 'win32') return [python('py', '-3'), python('python'), imageMagick('magick')];
  const portable: Converter[] = [
    { cmd: 'heif-dec', args: (i, o) => ['-q', QUALITY, i, o] },
    python('python3'),
    { cmd: 'heif-convert', args: (i, o) => ['-q', QUALITY, i, o] },
    imageMagick('magick'),
    imageMagick('convert'),
  ];
  if (process.platform === 'darwin') {
    const sips: Converter = {
      cmd: 'sips',
      args: (i, o) => ['-s', 'format', 'jpeg', '-s', 'formatOptions', QUALITY, i, '--out', o],
      keepsOrientation: true,
    };
    return [sips, ...portable];
  }
  return portable;
}

// Runs inside our own temp directory, so Python cannot pick up modules from
// the workspace through its implicit current-directory import path.
function run(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: TIMEOUT_MS, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        reject(new Error(code === 'ENOENT' ? 'not installed' : (stderr || err.message).trim().split('\n').pop() ?? ''));
      } else {
        resolve();
      }
    });
  });
}

// libheif writes `out-1.jpg`, `out-2.jpg`, ... for multi-image files, plus
// depth / auxiliary images (`out-1-depth.jpg`). The photo is the largest.
async function findOutput(dir: string, expected: string): Promise<string | null> {
  try {
    await fs.access(expected);
    return expected;
  } catch { /* fall through */ }
  let best: { file: string; size: number } | null = null;
  for (const name of await fs.readdir(dir)) {
    if (!name.endsWith('.jpg')) continue;
    const file = path.join(dir, name);
    const { size } = await fs.stat(file);
    if (!best || size > best.size) best = { file, size };
  }
  return best?.file ?? null;
}

export async function heicToJpeg(input: Uint8Array): Promise<Uint8Array> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdeditor-heic-'));
  try {
    const src = path.join(dir, 'in.heic');
    const dst = path.join(dir, 'out.jpg');
    await fs.writeFile(src, input);
    const failures: string[] = [];
    for (const c of converters()) {
      try {
        // A converter that failed half-way may have left a truncated JPEG.
        for (const name of await fs.readdir(dir)) {
          if (name.endsWith('.jpg')) await fs.rm(path.join(dir, name), { force: true });
        }
        await run(c.cmd, c.args(src, dst), dir);
        const out = await findOutput(dir, dst);
        if (!out) throw new Error('no output produced');
        return stripJpegMetadata(new Uint8Array(await fs.readFile(out)), { keepOrientation: c.keepsOrientation });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        failures.push(`${c.cmd}: ${reason.length > 80 ? `${reason.slice(0, 80)}…` : reason}`);
      }
    }
    const hint =
      process.platform === 'win32'
        ? '`pip install pillow-heif` か ImageMagick (magick) を入れてください。'
        : '古い libheif（Ubuntu 22.04 の 1.12 など）は最近の iPhone の HEIC を読めません。`pip install pillow-heif` か、libheif 1.17 以上（heif-dec）を入れてください。';
    throw new Error(`HEIC を JPEG に変換できませんでした。${hint} [${failures.join('; ')}]`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
