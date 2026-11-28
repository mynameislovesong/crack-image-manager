import type { ConversionSettings } from '../types';

export interface ConvertedImage {
  blob: Blob;
  width: number;
  height: number;
}

export async function convertImage(file: Blob, settings: ConversionSettings): Promise<ConvertedImage> {
  const bitmap = await createImageBitmap(file);
  let width = bitmap.width;
  let height = bitmap.height;
  if (!settings.keepOriginalSize) {
    const scale = Math.min(1, settings.maxWidth / width, settings.maxHeight / height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('브라우저에서 이미지 변환 캔버스를 만들 수 없습니다.');
  if (settings.format === 'jpeg') {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const mime = `image/${settings.format}`;
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('이미지 변환에 실패했습니다.'))),
      mime,
      settings.quality,
    );
  });
  return { blob, width, height };
}

export function isSupportedImage(file: File) {
  return ['image/png', 'image/jpeg', 'image/webp'].includes(file.type);
}

