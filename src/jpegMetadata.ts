// Strip personal metadata (Exif with GPS / camera / time, XMP, IPTC,
// comments) from a JPEG before it lands in a blog's img/ folder.
//
// Kept: what decoding and colour need — JFIF (APP0), the ICC profile
// (APP2 "ICC_PROFILE"), Adobe (APP14) and every non-APP segment. With
// `keepOrientation`, the Exif orientation survives as a minimal Exif block,
// for converters that leave the pixels unrotated and rely on it (macOS sips).

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const ICC_HEADER = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]; // "ICC_PROFILE\0"

const startsWith = (bytes: Uint8Array, offset: number, prefix: number[]) =>
  prefix.every((b, i) => bytes[offset + i] === b);

// Returns the input unchanged when it is not a JPEG we can walk.
export function stripJpegMetadata(jpeg: Uint8Array, { keepOrientation = false } = {}): Uint8Array {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;
  const kept: Uint8Array[] = [];
  let orientation = 1;
  let pos = 2;
  for (;;) {
    if (pos + 2 > jpeg.length || jpeg[pos] !== 0xff) return jpeg;
    const marker = jpeg[pos + 1];
    if (marker === 0xff) {
      pos++; // fill byte
      continue;
    }
    if (marker === 0xda) {
      // Start of scan: the entropy-coded data and everything after it stay as is.
      kept.push(jpeg.subarray(pos));
      break;
    }
    if (marker === 0xd9) return jpeg; // EOI before any scan
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      kept.push(jpeg.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }
    if (pos + 4 > jpeg.length) return jpeg;
    const end = pos + 2 + ((jpeg[pos + 2] << 8) | jpeg[pos + 3]);
    if (end < pos + 4 || end > jpeg.length) return jpeg;
    const segment = jpeg.subarray(pos, end);
    pos = end;

    if (marker === 0xe1 && startsWith(segment, 4, EXIF_HEADER)) {
      orientation = readOrientation(segment.subarray(4 + EXIF_HEADER.length)) ?? orientation;
      continue;
    }
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keepApp = marker === 0xe0 || marker === 0xee || (marker === 0xe2 && startsWith(segment, 4, ICC_HEADER));
    if ((isApp && !keepApp) || marker === 0xfe) continue;
    kept.push(segment);
  }

  // JFIF wants APP0 right after SOI; the Exif block goes after it.
  const at = kept.length > 0 && kept[0][1] === 0xe0 ? 1 : 0;
  if (keepOrientation && orientation !== 1) kept.splice(at, 0, orientationExif(orientation));
  const out = new Uint8Array(2 + kept.reduce((n, s) => n + s.length, 0));
  out.set([0xff, 0xd8]);
  let offset = 2;
  for (const s of kept) {
    out.set(s, offset);
    offset += s.length;
  }
  return out;
}

// Orientation (tag 0x0112) from IFD0 of an Exif TIFF block, if valid.
function readOrientation(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  const u16 = (o: number) => (little ? tiff[o] | (tiff[o + 1] << 8) : (tiff[o] << 8) | tiff[o + 1]);
  const u32 = (o: number) => (little ? u16(o) + u16(o + 2) * 0x10000 : u16(o) * 0x10000 + u16(o + 2));
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return null;
    if (u16(entry) === 0x0112 && u16(entry + 2) === 3) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

// APP1 holding a big-endian TIFF with a single IFD0 entry: Orientation.
function orientationExif(orientation: number): Uint8Array {
  const tiff = [
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // "MM", 42, IFD0 at 8
    0x00, 0x01, // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // 0x0112 SHORT x1
    0x00, 0x00, 0x00, 0x00, // no next IFD
  ];
  const length = 2 + EXIF_HEADER.length + tiff.length;
  return Uint8Array.from([0xff, 0xe1, length >> 8, length & 0xff, ...EXIF_HEADER, ...tiff]);
}
