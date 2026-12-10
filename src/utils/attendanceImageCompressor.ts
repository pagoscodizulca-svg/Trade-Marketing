import {
  type AllowedAttendanceImageMime,
  ALLOWED_ATTENDANCE_IMAGE_MIMES,
  MAX_ATTENDANCE_EVIDENCE_BYTES,
} from '../types/attendanceEvidences';
import { isCanvasFrameSolidBlack } from './cameraFrameGuard';

/**
 * Límite máximo de entrada cruda antes de redimensionar/comprimir en cliente (40 MB).
 * Cubre fotografías de alta resolución de iPhone (12 MP, 24 MP, 48 MP HEIC/JPEG/HDR)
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

const HEIC_ISOBMFF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'heif',
  'mif1',
  'msf1',
  'mihe',
  'avif',
  'avis',
]);

/**
 * Detecta cabeceras reales ISO-BMFF de fotografías HEIC/HEIF/AVIF capturadas por iPhone (iOS),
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
  const boxSize = Math.min(
    bytes.length,
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0 || bytes.length
  );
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
 * Valida en el navegador los primeros bytes reales del archivo seleccionado antes de
 * decodificarlo en `<canvas>` o enviarlo por red, bloqueando de inmediato archivos
 * `.svg`, `.html`, `.exe` o extensiones falsificadas.
 * Admite fotos HEIC/HEIF nativas de iPhone (iOS) de hasta 40 MB crudos para transcodificarlas
 * y comprimirlas de forma segura por debajo de 5 MB.
 */
export async function validateClientImageHeaderBytes(
  file: Blob,
  maxRawBytes: number = MAX_RAW_MOBILE_IMAGE_BYTES
): Promise<AllowedAttendanceImageMime> {
  if (!file || file.size === 0) {
    throw new Error('El archivo seleccionado está vacío.');
  }
  if (file.size > maxRawBytes) {
    const maxMb = Math.round(maxRawBytes / (1024 * 1024));
    throw new Error(
      `La fotografía original supera el máximo procesable de ${maxMb} MB. Intenta capturar la foto nuevamente.`
    );
  }

  const headBuf = await file.slice(0, 64).arrayBuffer();
  const bytes = new Uint8Array(headBuf);

  if (bytes.length < 12) {
    throw new Error(
      'Archivo inválido. Seleccione una fotografía válida en formato JPEG, PNG, WebP o HEIC (iPhone).'
    );
  }

  // Bloqueo temprano de SVG / HTML / XML / Ejecutables
  const asciiPrefix = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes)
    .trimStart()
    .toLowerCase();

  if (
    (bytes[0] === 0x4d && bytes[1] === 0x5a) ||
    (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) ||
    asciiPrefix.startsWith('%pdf-') ||
    asciiPrefix.startsWith('<svg') ||
    asciiPrefix.startsWith('<?xml') ||
    asciiPrefix.startsWith('<!doctype') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<script')
  ) {
    throw new Error(
      'Formato bloqueado por seguridad: no se permiten archivos SVG, HTML, PDF ni ejecutables.'
    );
  }

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  if (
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

  if (isHeicHeaderBytes(bytes)) {
    return 'image/jpeg';
  }

  throw new Error(
    'Formato no admitido. Suba únicamente fotografías reales en formato JPEG, PNG, WebP o HEIC (iPhone).'
  );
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

function loadHtmlImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('No se pudo decodificar la imagen seleccionada.'));
    };
    img.src = objectUrl;
  });
}

/**
 * Redimensiona y comprime fotografías de alta resolución (incluyendo iPhone 12–48 MP HEIC/JPEG):
 * - Acepta entradas crudas de hasta `40 MB` y las escala de forma segura por debajo del límite
 *   de memoria Canvas de Safari iOS (16.7 MP).
 * - Lado mayor inicial: `1600px` preservando proporción exacta y orientación EXIF.
 * - Escalera progresiva de compresión WebP/JPEG para garantizar resultado siempre `<= 5 MB`
 *   (habitualmente 180–550 KB para carga rápida en redes móviles 3G/4G).
 * - Libera el buffer de `<canvas>` inmediatamente al terminar para evitar picos RAM en iOS.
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
  const headBytes = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const sourceIsHeic = isHeicHeaderBytes(headBytes);
  const detectedMime = await validateClientImageHeaderBytes(file, MAX_RAW_MOBILE_IMAGE_BYTES);
  const initialMaxSide = options?.maxLongestSidePx ?? DEFAULT_MAX_LONGEST_SIDE_PX;
  const initialQuality = options?.quality ?? DEFAULT_QUALITY;

  // Entorno Node/pruebas sin DOM Canvas: validar tamaño de salida y devolver blob verificado
  if (typeof document === 'undefined') {
    if (file.size > maxOutputBytes) {
      throw new Error('La fotografía supera el límite máximo permitido de 5 MB.');
    }
    return {
      blob: file,
      mimeType: detectedMime,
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

  if (typeof createImageBitmap === 'function') {
    try {
      bitmapToClose = await createImageBitmap(file, { imageOrientation: 'from-image' });
      drawSource = bitmapToClose;
      naturalWidth = bitmapToClose.width;
      naturalHeight = bitmapToClose.height;
    } catch {
      try {
        bitmapToClose = await createImageBitmap(file);
        drawSource = bitmapToClose;
        naturalWidth = bitmapToClose.width;
        naturalHeight = bitmapToClose.height;
      } catch {
        const imgEl = await loadHtmlImageFromBlob(file);
        if (typeof imgEl.decode === 'function') {
          await imgEl.decode().catch(() => undefined);
        }
        drawSource = imgEl;
        naturalWidth = imgEl.naturalWidth || imgEl.width;
        naturalHeight = imgEl.naturalHeight || imgEl.height;
      }
    }
  } else {
    const imgEl = await loadHtmlImageFromBlob(file);
    if (typeof imgEl.decode === 'function') {
      await imgEl.decode().catch(() => undefined);
    }
    drawSource = imgEl;
    naturalWidth = imgEl.naturalWidth || imgEl.width;
    naturalHeight = imgEl.naturalHeight || imgEl.height;
  }

  const compressionLadder: ReadonlyArray<{ maxSide: number; quality: number }> = [
    { maxSide: initialMaxSide, quality: initialQuality },
    { maxSide: Math.min(initialMaxSide, 1400), quality: Math.min(initialQuality, 0.72) },
    { maxSide: Math.min(initialMaxSide, 1200), quality: 0.64 },
    { maxSide: Math.min(initialMaxSide, 960), quality: 0.56 },
  ];

  const desiredTargetBytes = Math.min(maxOutputBytes, TARGET_FAST_MOBILE_UPLOAD_BYTES);

  try {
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
        ctx.drawImage(drawSource, 0, 0, width, height);

        // Protección contra fallo GPU/iOS Safari donde createImageBitmap pinta un lienzo en negro
        if (bitmapToClose && !testedFallbackHtmlImage && isCanvasFrameSolidBlack(ctx, width, height)) {
          testedFallbackHtmlImage = true;
          const imgEl = await loadHtmlImageFromBlob(file);
          if (typeof imgEl.decode === 'function') {
            await imgEl.decode().catch(() => undefined);
          }
          drawSource = imgEl;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(imgEl, 0, 0, width, height);
        }

        // Si aún así el canvas quedara corrupto/en negro pero el archivo original es seguro <= maxOutputBytes (y no HEIC crudo), preservar el original
        if (
          !sourceIsHeic &&
          isCanvasFrameSolidBlack(ctx, width, height) &&
          file.size <= maxOutputBytes
        ) {
          return {
            blob: file,
            mimeType: detectedMime,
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
          // Si ya cumple el máximo estricto en la última pasada no necesitamos seguir
          if (encodedBlob.size <= maxOutputBytes && step === compressionLadder[compressionLadder.length - 1]) {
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

    if (bestBlob.size > maxOutputBytes) {
      throw new Error(
        'La fotografía comprimida aún supera el límite máximo de 5 MB. Intente tomar una foto con menor resolución.'
      );
    }

    return {
      blob: bestBlob,
      mimeType: bestMime,
      width: bestWidth,
      height: bestHeight,
      originalBytes: file.size,
      compressedBytes: bestBlob.size,
    };
  } finally {
    if (bitmapToClose && typeof bitmapToClose.close === 'function') {
      bitmapToClose.close();
    }
  }
}

/**
 * Prepara de forma unificada cualquier fotografía móvil (iOS HEIC/48 MP o Android HD)
 * antes de previsualizarla, analizarla con IA o subirla al servidor:
 * - Si proviene de iPhone (HEIC/HEIF), tiene MIME vacío o supera ~1.8 MB (o PNG > 1.2 MB),
 *   la redimensiona y transcodifica automáticamente a WebP/JPEG optimizado (`<= 5 MB`, típicamente < 600 KB).
 * - Si ya es una fotografía ligera válida, únicamente verifica sus magic bytes sin costo adicional.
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
  const headBytes = new Uint8Array(await rawFile.slice(0, 64).arrayBuffer());
  const sourceIsHeic = isHeicHeaderBytes(headBytes);
  const detectedMime = await validateClientImageHeaderBytes(rawFile, MAX_RAW_MOBILE_IMAGE_BYTES);
  const rawMime = String(rawFile.type || '').trim().toLowerCase();
  const rawName =
    typeof File !== 'undefined' && rawFile instanceof File && rawFile.name
      ? rawFile.name
      : `${options?.fallbackName || 'evidencia'}.jpg`;

  const needsOptimization =
    sourceIsHeic ||
    !ALLOWED_MIME_SET.has(rawMime) ||
    rawFile.size > AUTO_OPTIMIZE_MOBILE_PHOTO_BYTES ||
    rawFile.size > maxOutputBytes ||
    (detectedMime === 'image/png' && rawFile.size > 1.2 * 1024 * 1024);

  if (needsOptimization && typeof document !== 'undefined') {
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

  const ext = detectedMime === 'image/png' ? 'png' : detectedMime === 'image/webp' ? 'webp' : 'jpg';
  const baseName = rawName.replace(/\.[^.]+$/, '') || options?.fallbackName || 'evidencia';
  const ensuredFile =
    typeof File !== 'undefined' && rawFile instanceof File && rawMime === detectedMime
      ? rawFile
      : typeof File !== 'undefined'
        ? new File([rawFile], `${baseName}.${ext}`, {
            type: detectedMime,
            lastModified: Date.now(),
          })
        : (rawFile as File);

  return {
    file: ensuredFile,
    mimeType: detectedMime,
    width: null,
    height: null,
    originalBytes: rawFile.size,
    compressedBytes: rawFile.size,
    wasOptimized: false,
  };
}
