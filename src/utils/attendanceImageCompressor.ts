import {
  type AllowedAttendanceImageMime,
  ALLOWED_ATTENDANCE_IMAGE_MIMES,
  MAX_ATTENDANCE_EVIDENCE_BYTES,
} from '../types/attendanceEvidences';
import { isCanvasFrameSolidBlack } from './cameraFrameGuard';

/**
 * Límite máximo de entrada cruda antes de redimensionar/comprimir en cliente (40 MB).
 * Cubre fotografías de alta resolución de iPhone (12 MP, 24 MP, 48 MP HEIC/ProRAW/JPEG/HDR)
 * mientras protege contra archivos abusivos (DoS) y garantiza que la salida final
 * enviada al servidor nunca supere `5 MB` (`MAX_ATTENDANCE_EVIDENCE_BYTES`).
 */
export const MAX_RAW_MOBILE_IMAGE_BYTES = 40 * 1024 * 1024;

/**
 * Umbral a partir del cual cualquier foto móvil (iOS o Android) se optimiza automáticamente
 * para subir rápido en redes 3G/4G y evitar rechazos por peso o resolución excesiva.
 */
export const AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES = Math.round(1.8 * 1024 * 1024);

export interface CompressedAttendanceImage {
  blob: Blob;
  mimeType: AllowedAttendanceImageMime;
  width: number;
  height: number;
  originalBytes: number;
  compressedBytes: number;
}

export interface PreparedMobilePhotoFile {
  file: File;
  mimeType: AllowedAttendanceImageMime;
  width: number | null;
  height: number | null;
  originalBytes: number;
  compressedBytes: number;
  wasOptimized: boolean;
}

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_ATTENDANCE_IMAGE_MIMES);
const DEFAULT_MAX_LONGEST_SIDE_PX = 1600;
const DEFAULT_QUALITY = 0.82;
const TARGET_FAST_MOBILE_UPLOAD_BYTES = Math.round(1.6 * 1024 * 1024);

const DANGEROUS_EXTENSIONS_REGEX =
  /\.(svgz?|html?|xhtml|xml|js|mjs|cjs|ts|php|phtml|exe|dll|msi|bat|cmd|sh|ps1|pdf|zip|rar|7z|tar|gz|apk|dmg)$/i;
const PHOTO_EXTENSIONS_REGEX =
  /\.(jpe?g|png|webp|heic|heif|hif|avif|dng|tiff?|jxl|jp2|j2k|gif|bmp)$/i;

const HEIC_ISOBMFF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'heif',
  'hevm',
  'hevs',
  'mif1',
  'mif2',
  'msf1',
  'msf2',
  'mihe',
  'miaf',
  '1pic',
  'tmap',
  'avif',
  'avis',
  'avci',
  'avcs',
  'jp2 ',
  'jpx ',
  'jxl ',
]);

/**
 * Detecta cabeceras reales ISO-BMFF de fotografías HEIC/HEIF/AVIF/HDR capturadas por iPhone (iOS),
 * inspeccionando tanto la marca principal (`major_brand`) como las marcas compatibles (`compatible_brands`)
 * dentro de la caja `ftyp`. Permite su transcodificación segura a JPEG/WebP en `<canvas>`.
 */
export function isHeicHeaderBytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < 12) return false;
  // Caja ISO-BMFF `ftyp` en bytes 4..7
  if (
    bytes[4] !== 0x66 || // f
    bytes[5] !== 0x74 || // t
    bytes[6] !== 0x79 || // y
    bytes[7] !== 0x70 // p
  ) {
    return false;
  }
  const majorBrand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
  if (HEIC_ISOBMFF_BRANDS.has(majorBrand)) return true;

  // Inspeccionar marcas compatibles a partir del byte 16 en bloques de 4 bytes
  const rawBoxSize =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  const boxSize = rawBoxSize >= 16 ? Math.min(bytes.length, rawBoxSize) : bytes.length;
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    const compat = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    ).toLowerCase();
    if (HEIC_ISOBMFF_BRANDS.has(compat)) return true;
  }
  return false;
}

/**
 * Detecta otros formatos fotográficos legítimos que iOS/Android/WhatsApp pueden entregar
 * (Apple ProRAW `.DNG` / TIFF, iPhone 16+ JPEG XL, JPEG 2000, GIF, BMP) y que Safari/Chrome
 * decodifican de forma nativa para transcodificar a JPEG/WebP limpio en `<canvas>`.
 */
export function isTranscodableIosImageHeaderBytes(
  bytes: Uint8Array,
  mimeHint = '',
  fileNameHint = ''
): boolean {
  if (!bytes || bytes.length < 2) return false;
  if (isHeicHeaderBytes(bytes)) return true;

  // TIFF / Apple ProRAW (.DNG): `II*\0` (little-endian) o `MM\0*` (big-endian)
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return true;
  }

  // JPEG XL codestream (`FF 0A`) o contenedor ISO (`00 00 00 0C 4A 58 4C 20 0D 0A 87 0A`)
  if (bytes[0] === 0xff && bytes[1] === 0x0a) {
    return true;
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x0c &&
    bytes[4] === 0x4a &&
    bytes[5] === 0x58 &&
    bytes[6] === 0x4c &&
    bytes[7] === 0x20
  ) {
    return true;
  }

  // JPEG 2000 (`00 00 00 0C 6A 50 20 20`)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x0c &&
    bytes[4] === 0x6a &&
    bytes[5] === 0x50 &&
    bytes[6] === 0x20 &&
    bytes[7] === 0x20
  ) {
    return true;
  }

  // GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true;
  }

  // BMP (`BM`)
  if (bytes.length >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true;
  }

  // Cualquier caja ISO-BMFF `ftyp` cuando el SO declara explícitamente MIME `image/*` o extensión fotográfica
  const cleanMime = mimeHint.trim().toLowerCase();
  const cleanName = fileNameHint.trim().toLowerCase();
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    ((cleanMime.startsWith('image/') && !cleanMime.includes('svg')) ||
      PHOTO_EXTENSIONS_REGEX.test(cleanName))
  ) {
    return true;
  }

  return false;
}

function detectStandardRasterMime(bytes: Uint8Array): AllowedAttendanceImageMime | null {
  if (!bytes || bytes.length < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function readBlobViaFileReader(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('FileReader no disponible.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error('Lectura binaria inválida.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer el archivo.'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Lee los primeros `maxBytes` de un `File`/`Blob` de forma resiliente ante el bug de
 * iOS Safari WebKit donde `file.slice().arrayBuffer()` en archivos `PHAsset`/iCloud
 * puede fallar o devolver un buffer vacío/en ceros.
 */
async function readHeaderBytesSafely(file: Blob, maxBytes = 128): Promise<Uint8Array> {
  const sliceLen = Math.min(file.size, maxBytes);
  const headSlice = file.slice(0, sliceLen);

  let bytes = new Uint8Array(0);
  try {
    const ab = await headSlice.arrayBuffer();
    bytes = new Uint8Array(ab);
  } catch {
    // Fallback a FileReader en iOS Safari / WebView antiguo
  }

  if (bytes.length === 0 && typeof FileReader !== 'undefined') {
    try {
      bytes = new Uint8Array(await readBlobViaFileReader(headSlice));
    } catch {
      // Ignorar y continuar con verificación
    }
  }

  // Si todos los bytes de la cabecera son 0x00 en un archivo real (típico bug de slice() lazy en iOS),
  // intentar lectura con FileReader del archivo cuando no es gigante.
  const allZero = bytes.length > 0 && bytes.every((b) => b === 0);
  if (allZero && typeof FileReader !== 'undefined' && file.size <= 16 * 1024 * 1024) {
    try {
      const fullBuf = await readBlobViaFileReader(file);
      bytes = new Uint8Array(fullBuf, 0, Math.min(fullBuf.byteLength, maxBytes));
    } catch {
      // Conservar bytes actuales para fallback de decodificación en navegador
    }
  }

  return bytes;
}

function assertNotDangerousBinaryOrMime(
  bytes: Uint8Array,
  rawMime: string,
  fileName: string
): void {
  const cleanMime = rawMime.trim().toLowerCase();
  const cleanName = fileName.trim().toLowerCase();

  if (cleanMime.startsWith('video/') || cleanMime.startsWith('audio/')) {
    throw new Error('Selecciona una fotografía, no un archivo de video ni audio.');
  }

  if (
    cleanMime === 'image/svg+xml' ||
    cleanMime === 'application/pdf' ||
    cleanMime === 'text/html' ||
    cleanMime === 'application/javascript' ||
    cleanMime === 'text/javascript' ||
    cleanMime === 'application/x-msdownload' ||
    DANGEROUS_EXTENSIONS_REGEX.test(cleanName)
  ) {
    throw new Error(
      'Formato bloqueado por seguridad: no se permiten archivos SVG, HTML, PDF ni ejecutables.'
    );
  }

  const asciiPrefix = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes)
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();

  if (
    (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) || // PE/EXE MZ
    (bytes.length >= 4 &&
      bytes[0] === 0x7f &&
      bytes[1] === 0x45 &&
      bytes[2] === 0x4c &&
      bytes[3] === 0x46) || // ELF
    (bytes.length >= 4 &&
      ((bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf)) ||
        (bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe))) || // Mach-O
    (bytes.length >= 4 &&
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      bytes[2] === 0x03 &&
      bytes[3] === 0x04) || // ZIP / Office / JAR
    asciiPrefix.startsWith('#!') ||
    asciiPrefix.startsWith('%pdf-') ||
    asciiPrefix.startsWith('<svg') ||
    asciiPrefix.startsWith('<?xml') ||
    asciiPrefix.startsWith('<!doctype') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<script') ||
    asciiPrefix.includes('<svg ')
  ) {
    throw new Error(
      'Formato bloqueado por seguridad: no se permiten archivos SVG, HTML, PDF ni ejecutables.'
    );
  }
}

interface InspectedClientImageHeader {
  detectedMime: AllowedAttendanceImageMime;
  needsCanvasTranscode: boolean;
  preferHtmlImageDecoder: boolean;
}

async function inspectClientImageHeader(
  file: Blob,
  maxRawBytes: number,
  options?: { allowBrowserDecodeFallback?: boolean }
): Promise<InspectedClientImageHeader> {
  if (!file || file.size === 0) {
    throw new Error('El archivo seleccionado está vacío.');
  }
  if (file.size > maxRawBytes) {
    const maxMb = Math.round(maxRawBytes / (1024 * 1024));
    throw new Error(
      `La fotografía original supera el máximo procesable de ${maxMb} MB. Intenta capturar la foto nuevamente.`
    );
  }

  const rawMime = String(file.type || '').trim().toLowerCase();
  const fileName =
    typeof File !== 'undefined' && file instanceof File ? String(file.name || '').trim() : '';

  const bytes = await readHeaderBytesSafely(file, 128);
  assertNotDangerousBinaryOrMime(bytes, rawMime, fileName);

  const standardMime = detectStandardRasterMime(bytes);
  if (standardMime) {
    return {
      detectedMime: standardMime,
      needsCanvasTranscode: false,
      preferHtmlImageDecoder: false,
    };
  }

  if (isTranscodableIosImageHeaderBytes(bytes, rawMime, fileName)) {
    return {
      detectedMime: 'image/jpeg',
      needsCanvasTranscode: true,
      preferHtmlImageDecoder: true,
    };
  }

  // En navegador real (especialmente Safari iOS con fotos iCloud/PHPicker o formatos nuevos de Apple),
  // si pasó toda la capa de seguridad (cero SVG/HTML/PDF/EXE/ZIP/video), delegamos la validación real
  // al decodificador gráfico nativo + re-codificación verificada en `<canvas>`.
  const canTryBrowserDecode =
    Boolean(options?.allowBrowserDecodeFallback) &&
    typeof document !== 'undefined' &&
    (rawMime === '' ||
      (rawMime.startsWith('image/') && !rawMime.includes('svg')) ||
      rawMime === 'application/octet-stream' ||
      PHOTO_EXTENSIONS_REGEX.test(fileName));

  if (canTryBrowserDecode) {
    return {
      detectedMime: 'image/jpeg',
      needsCanvasTranscode: true,
      preferHtmlImageDecoder: true,
    };
  }

  if (bytes.length < 12) {
    throw new Error(
      'Archivo inválido. Seleccione una fotografía válida en formato JPEG, PNG, WebP o HEIC (iPhone).'
    );
  }

  throw new Error(
    'Formato no admitido. Suba únicamente fotografías reales en formato JPEG, PNG, WebP o HEIC (iPhone).'
  );
}

/**
 * Valida en el navegador los primeros bytes reales del archivo seleccionado antes de
 * decodificarlo en `<canvas>` o enviarlo por red, bloqueando de inmediato archivos
 * `.svg`, `.html`, `.pdf`, `.zip` o ejecutables.
 * Admite fotos nativas de iPhone (HEIC/HEIF/ProRAW DNG/JPEG XL/TIFF/AVIF/GIF/BMP) de hasta 40 MB crudos
 * para transcodificarlas y comprimirlas de forma segura por debajo de 5 MB.
 */
export async function validateClientImageHeaderBytes(
  file: Blob,
  maxRawBytes: number = MAX_RAW_MOBILE_IMAGE_BYTES
): Promise<AllowedAttendanceImageMime> {
  const inspected = await inspectClientImageHeader(file, maxRawBytes, {
    allowBrowserDecodeFallback: false,
  });
  return inspected.detectedMime;
}

export function computeMobilePhotoTargetDimensions(
  srcWidth: number,
  srcHeight: number,
  maxLongestSide: number
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(srcWidth));
  const safeH = Math.max(1, Math.round(srcHeight));
  const longest = Math.max(safeW, safeH);

  if (longest <= maxLongestSide) {
    return { width: safeW, height: safeH };
  }

  const scale = maxLongestSide / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function canvasToBlobPromise(
  canvas: HTMLCanvasElement,
  mimeType: AllowedAttendanceImageMime,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

function releaseCanvasMemory(canvas: HTMLCanvasElement): void {
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // Ignorar en entornos restringidos
  }
}

interface LoadedHtmlImageHandle {
  img: HTMLImageElement;
  revoke: () => void;
}

/**
 * Decodifica una foto mediante `HTMLImageElement` + `URL.createObjectURL` manteniendo el ObjectURL
 * vivo hasta que el llamador ejecute `revoke()` en `finally` (evita pérdida de píxeles en iOS Safari).
 */
async function loadHtmlImageFromBlob(blob: Blob): Promise<LoadedHtmlImageHandle> {
  const objectUrl = URL.createObjectURL(blob);
  const revoke = () => {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignorar si ya fue revocado
    }
  };

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(
          new Error(
            'No se pudo procesar esta imagen en el navegador. Intenta tomar la foto directamente con la cámara o elegir otra fotografía.'
          )
        );
      el.src = objectUrl;
    });
    if (typeof img.decode === 'function') {
      await img.decode().catch(() => undefined);
    }
    if ((img.naturalWidth || img.width) <= 0 || (img.naturalHeight || img.height) <= 0) {
      throw new Error('La fotografía seleccionada no contiene píxeles válidos.');
    }
    return { img, revoke };
  } catch (err) {
    revoke();
    throw err;
  }
}

/**
 * Redimensiona y comprime fotografías de alta resolución (incluyendo iPhone 12–48 MP HEIC/ProRAW/JPEG XL):
 * - Acepta entradas crudas de hasta `40 MB` y las escala de forma segura por debajo del límite
 *   de memoria Canvas de Safari iOS (16.7 MP).
 * - Para formatos nativos de Apple (HEIC/HEIF/ProRAW/JXL/HDR) prioriza el decodificador nativo
 *   `HTMLImageElement` (Apple ImageIO) para evitar fotogramas negros o fallos de `createImageBitmap`.
 * - Escalera progresiva de compresión WebP/JPEG garantizando salida real verificada por magic bytes
 *   y estrictamente `<= 5 MB` (habitualmente 180–550 KB para redes 3G/4G).
 */
export async function compressAttendancePhotoForMobileUpload(
  file: File | Blob,
  options?: {
    maxLongestSidePx?: number;
    quality?: number;
    maxOutputBytes?: number;
  }
): Promise<CompressedAttendanceImage> {
  const maxOutputBytes = Math.min(
    MAX_ATTENDANCE_EVIDENCE_BYTES,
    Math.max(128 * 1024, options?.maxOutputBytes ?? MAX_ATTENDANCE_EVIDENCE_BYTES)
  );
  const hasDom = typeof document !== 'undefined';
  const inspected = await inspectClientImageHeader(file, MAX_RAW_MOBILE_IMAGE_BYTES, {
    allowBrowserDecodeFallback: hasDom,
  });
  const initialMaxSide = options?.maxLongestSidePx ?? DEFAULT_MAX_LONGEST_SIDE_PX;
  const initialQuality = options?.quality ?? DEFAULT_QUALITY;

  // Entorno Node/pruebas sin DOM Canvas: validar tamaño de salida y devolver blob verificado
  if (!hasDom) {
    if (file.size > maxOutputBytes) {
      throw new Error('La fotografía supera el límite máximo permitido de 5 MB.');
    }
    return {
      blob: file,
      mimeType: inspected.detectedMime,
      width: initialMaxSide,
      height: initialMaxSide,
      originalBytes: file.size,
      compressedBytes: file.size,
    };
  }

  let drawSource: CanvasImageSource;
  let naturalWidth = 0;
  let naturalHeight = 0;
  let bitmapToClose: ImageBitmap | null = null;
  let loadedImgHandle: LoadedHtmlImageHandle | null = null;

  const decodeViaBitmap = async (): Promise<boolean> => {
    if (typeof createImageBitmap !== 'function') return false;
    try {
      bitmapToClose = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      try {
        bitmapToClose = await createImageBitmap(file);
      } catch {
        return false;
      }
    }
    if (bitmapToClose.width > 0 && bitmapToClose.height > 0) {
      drawSource = bitmapToClose;
      naturalWidth = bitmapToClose.width;
      naturalHeight = bitmapToClose.height;
      return true;
    }
    bitmapToClose.close();
    bitmapToClose = null;
    return false;
  };

  const decodeViaHtmlImg = async (): Promise<void> => {
    loadedImgHandle = await loadHtmlImageFromBlob(file);
    drawSource = loadedImgHandle.img;
    naturalWidth = loadedImgHandle.img.naturalWidth || loadedImgHandle.img.width;
    naturalHeight = loadedImgHandle.img.naturalHeight || loadedImgHandle.img.height;
  };

  try {
    if (inspected.preferHtmlImageDecoder) {
      try {
        await decodeViaHtmlImg();
      } catch (imgErr) {
        const okBitmap = await decodeViaBitmap();
        if (!okBitmap) throw imgErr;
      }
    } else {
      const okBitmap = await decodeViaBitmap();
      if (!okBitmap) {
        await decodeViaHtmlImg();
      }
    }

    const compressionLadder: ReadonlyArray<{ maxSide: number; quality: number }> = [
      { maxSide: initialMaxSide, quality: initialQuality },
      { maxSide: Math.min(initialMaxSide, 1400), quality: Math.min(initialQuality, 0.72) },
      { maxSide: Math.min(initialMaxSide, 1200), quality: 0.64 },
      { maxSide: Math.min(initialMaxSide, 960), quality: 0.56 },
    ];

    const desiredTargetBytes = Math.min(maxOutputBytes, TARGET_FAST_MOBILE_UPLOAD_BYTES);

    let bestBlob: Blob | null = null;
    let bestMime: AllowedAttendanceImageMime = 'image/jpeg';
    let bestWidth = naturalWidth;
    let bestHeight = naturalHeight;
    let testedFallbackHtmlImage = false;

    for (const step of compressionLadder) {
      const { width, height } = computeMobilePhotoTargetDimensions(
        naturalWidth,
        naturalHeight,
        step.maxSide
      );
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;

      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          throw new Error('No se pudo inicializar el motor gráfico de compresión en el navegador.');
        }

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(drawSource!, 0, 0, width, height);

        // Protección contra fallo GPU/iOS Safari donde createImageBitmap pinta un lienzo en negro
        if (
          bitmapToClose &&
          !loadedImgHandle &&
          !testedFallbackHtmlImage &&
          isCanvasFrameSolidBlack(ctx, width, height)
        ) {
          testedFallbackHtmlImage = true;
          await decodeViaHtmlImg();
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(drawSource!, 0, 0, width, height);
        }

        // Si aún así el canvas quedara corrupto/en negro pero el archivo original es JPEG/PNG/WebP seguro <= maxOutputBytes, preservar el original
        if (
          !inspected.needsCanvasTranscode &&
          isCanvasFrameSolidBlack(ctx, width, height) &&
          file.size <= maxOutputBytes
        ) {
          return {
            blob: file,
            mimeType: inspected.detectedMime,
            width: naturalWidth || width,
            height: naturalHeight || height,
            originalBytes: file.size,
            compressedBytes: file.size,
          };
        }

        // Intentar WebP primero (óptimo para 3G/4G); iOS Safari antiguo cae automáticamente a JPEG
        let outputMime: AllowedAttendanceImageMime = 'image/webp';
        let encodedBlob = await canvasToBlobPromise(canvas, 'image/webp', step.quality);

        if (!encodedBlob || encodedBlob.type !== 'image/webp') {
          outputMime = 'image/jpeg';
          encodedBlob = await canvasToBlobPromise(canvas, 'image/jpeg', step.quality);
        }

        if (encodedBlob && ALLOWED_MIME_SET.has(outputMime)) {
          if (!bestBlob || encodedBlob.size < bestBlob.size) {
            bestBlob = encodedBlob;
            bestMime = outputMime;
            bestWidth = width;
            bestHeight = height;
          }
          if (encodedBlob.size <= desiredTargetBytes) {
            break;
          }
          if (
            encodedBlob.size <= maxOutputBytes &&
            step === compressionLadder[compressionLadder.length - 1]
          ) {
            break;
          }
        }
      } finally {
        releaseCanvasMemory(canvas);
      }
    }

    if (!bestBlob || !ALLOWED_MIME_SET.has(bestMime)) {
      throw new Error('No se pudo comprimir la fotografía en un formato seguro.');
    }

    // Verificación final de magic bytes sobre la salida re-codificada por Canvas (Zero Trust)
    const outHead = await readHeaderBytesSafely(bestBlob, 16);
    const verifiedOutMime = detectStandardRasterMime(outHead);
    if (!verifiedOutMime) {
      throw new Error('La fotografía procesada no generó una imagen JPEG/WebP válida.');
    }

    if (bestBlob.size > maxOutputBytes) {
      throw new Error(
        'La fotografía comprimida aún supera el límite máximo de 5 MB. Intente tomar una foto con menor resolución.'
      );
    }

    return {
      blob: bestBlob,
      mimeType: verifiedOutMime,
      width: bestWidth,
      height: bestHeight,
      originalBytes: file.size,
      compressedBytes: bestBlob.size,
    };
  } finally {
    if (loadedImgHandle) {
      (loadedImgHandle as LoadedHtmlImageHandle).revoke();
    }
    const activeBitmap = bitmapToClose as ImageBitmap | null;
    if (activeBitmap && typeof activeBitmap.close === 'function') {
      activeBitmap.close();
    }
  }
}

/**
 * Prepara de forma unificada cualquier fotografía móvil (iOS HEIC/ProRAW/JXL/48 MP o Android HD)
 * antes de previsualizarla, analizarla con IA o subirla al servidor:
 * - Si proviene de iPhone (HEIC/HEIF/ProRAW/HDR/JXL), tiene MIME vacío/desconocido o supera ~1.8 MB
 *   (o PNG > 1.2 MB), la decodifica nativamente y la convierte a WebP/JPEG optimizado (`<= 5 MB`, < 600 KB).
 * - Si ya es una fotografía JPEG/PNG/WebP ligera válida, únicamente verifica sus magic bytes sin costo adicional.
 */
export async function prepareMobilePhotoFile(
  rawFile: File | Blob,
  options?: {
    maxLongestSidePx?: number;
    quality?: number;
    maxOutputBytes?: number;
    fallbackName?: string;
  }
): Promise<PreparedMobilePhotoFile> {
  const maxOutputBytes = Math.min(
    MAX_ATTENDANCE_EVIDENCE_BYTES,
    options?.maxOutputBytes ?? MAX_ATTENDANCE_EVIDENCE_BYTES
  );
  const hasDom = typeof document !== 'undefined';
  const inspected = await inspectClientImageHeader(rawFile, MAX_RAW_MOBILE_IMAGE_BYTES, {
    allowBrowserDecodeFallback: hasDom,
  });
  const rawMime = String(rawFile.type || '').trim().toLowerCase();
  const rawName =
    typeof File !== 'undefined' && rawFile instanceof File && rawFile.name
      ? rawFile.name
      : `${options?.fallbackName || 'evidencia'}.jpg`;

  const needsOptimization =
    inspected.needsCanvasTranscode ||
    !ALLOWED_MIME_SET.has(rawMime) ||
    rawFile.size > AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES ||
    rawFile.size > maxOutputBytes ||
    (inspected.detectedMime === 'image/png' && rawFile.size > 1.2 * 1024 * 1024);

  if (needsOptimization && hasDom) {
    const compressed = await compressAttendancePhotoForMobileUpload(rawFile, {
      maxLongestSidePx: options?.maxLongestSidePx ?? DEFAULT_MAX_LONGEST_SIDE_PX,
      quality: options?.quality ?? DEFAULT_QUALITY,
      maxOutputBytes,
    });
    const ext =
      compressed.mimeType === 'image/webp'
        ? 'webp'
        : compressed.mimeType === 'image/png'
          ? 'png'
          : 'jpg';
    const baseName = rawName.replace(/\.[^.]+$/, '') || options?.fallbackName || 'evidencia';
    const normalizedFile =
      typeof File !== 'undefined'
        ? new File([compressed.blob], `${baseName}.${ext}`, {
            type: compressed.mimeType,
            lastModified: Date.now(),
          })
        : (compressed.blob as File);
    return {
      file: normalizedFile,
      mimeType: compressed.mimeType,
      width: compressed.width,
      height: compressed.height,
      originalBytes: rawFile.size,
      compressedBytes: compressed.compressedBytes,
      wasOptimized: true,
    };
  }

  if (rawFile.size > maxOutputBytes) {
    throw new Error('La fotografía supera el límite máximo permitido de 5 MB.');
  }

  const ext =
    inspected.detectedMime === 'image/png'
      ? 'png'
      : inspected.detectedMime === 'image/webp'
        ? 'webp'
        : 'jpg';
  const baseName = rawName.replace(/\.[^.]+$/, '') || options?.fallbackName || 'evidencia';
  const ensuredFile =
    typeof File !== 'undefined' && rawFile instanceof File && rawMime === inspected.detectedMime
      ? rawFile
      : typeof File !== 'undefined'
        ? new File([rawFile], `${baseName}.${ext}`, {
            type: inspected.detectedMime,
            lastModified: Date.now(),
          })
        : (rawFile as File);

  return {
    file: ensuredFile,
    mimeType: inspected.detectedMime,
    width: null,
    height: null,
    originalBytes: rawFile.size,
    compressedBytes: rawFile.size,
    wasOptimized: false,
  };
}
