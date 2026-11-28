import type { Character, Project } from '../types';

export const uid = () => crypto.randomUUID();

export function nextCharacterCode(characters: Character[]) {
  const used = new Set(characters.map((character) => character.code.toUpperCase()));
  for (let index = 0; index < 26; index += 1) {
    const code = String.fromCharCode(65 + index);
    if (!used.has(code)) return code;
  }
  return `C${characters.length + 1}`;
}

export function normalizePath(path: string) {
  return path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
}

export function joinUrl(...parts: string[]) {
  const [first = '', ...rest] = parts;
  return `${first.replace(/\/+$/g, '')}/${rest
    .filter(Boolean)
    .map((part) => part.replace(/^\/+|\/+$/g, '').split('/').map(encodeURIComponent).join('/'))
    .join('/')}`.replace(/\/$/, '');
}

export function extensionFor(format: Project['conversion']['format']) {
  return format === 'jpeg' ? 'jpeg' : format;
}

export function filenameFor(project: Project, character: Character, number: number) {
  return project.filenameRule
    .replaceAll('{char}', character.code)
    .replaceAll('{number}', String(number))
    .replaceAll('{ext}', extensionFor(project.conversion.format));
}

export function projectBaseUrl(project: Project) {
  if (project.urlMode === 'custom') return project.customBaseUrl.replace(/\/+$/, '');
  const { owner, repo, branch, path } = project.repository;
  if (!owner || !repo) return project.customBaseUrl.replace(/\/+$/, '');
  if (project.urlMode === 'pages') return joinUrl(`https://${owner}.github.io`, repo, path);
  return joinUrl('https://raw.githubusercontent.com', owner, repo, 'refs/heads', branch || 'main', path);
}

export function formatBytes(value?: number) {
  if (!value && value !== 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 500);
}

export function validateProject(project: Project) {
  const errors: string[] = [];
  const codes = new Set<string>();
  const filenames = new Set<string>();
  for (const character of project.characters) {
    const normalizedCode = character.code.trim().toUpperCase();
    if (!normalizedCode) errors.push(`${character.name}: 캐릭터 코드가 비어 있습니다.`);
    if (codes.has(normalizedCode)) errors.push(`캐릭터 코드 ${normalizedCode}가 중복됩니다.`);
    codes.add(normalizedCode);
    const numbers = new Set<number>();
    for (const slot of character.slots) {
      if (numbers.has(slot.number)) errors.push(`${character.name}: 숫자 코드 ${slot.number}가 중복됩니다.`);
      numbers.add(slot.number);
      const filename = filenameFor(project, character, slot.number);
      if (filenames.has(filename)) errors.push(`파일명 ${filename}이 중복됩니다.`);
      filenames.add(filename);
    }
  }
  return errors;
}

