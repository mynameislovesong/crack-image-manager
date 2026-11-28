import type { Character, Project } from '../types';
import { extensionFor, filenameFor, normalizePath, projectBaseUrl } from './utils';

const includedCharacters = (project: Project, selectedCharacterIds?: Set<string>) =>
  project.characters.filter((character) => !selectedCharacterIds || selectedCharacterIds.has(character.id));

const hasIncludedImage = (project: Project, character: Character, number: number) => {
  const slot = character.slots.find((item) => item.number === number);
  return Boolean(slot && (!project.onlyUploaded || slot.status === 'synced'));
};

export function generateCodeRules(project: Project, selectedCharacterIds?: Set<string>) {
  const characters = includedCharacters(project, selectedCharacterIds);
  const characterLines = characters.map((character) => `${character.code}= ${character.name}`).join('\n');
  if (project.codeMode === 'shared') {
    const situations = Object.entries(project.sharedSituations)
      .filter(([number]) => characters.some((character) => hasIncludedImage(project, character, Number(number))))
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([number, situation]) => `${number}= ${situation}`)
      .join('\n');
    return [characterLines, situations].filter(Boolean).join('\n\n');
  }
  const characterRules = characters.map((character) => {
    const situations = character.slots
      .filter((slot) => !project.onlyUploaded || slot.status === 'synced')
      .sort((a, b) => a.number - b.number)
      .map((slot) => `${slot.number}= ${slot.situation}`)
      .join('\n');
    return `## ${character.code}\n${situations}`;
  });
  return [characterLines, characterRules.join('\n\n')].filter(Boolean).join('\n\n');
}

export function fullImageUrlTemplate(project: Project) {
  const filenameTemplate = normalizePath(project.filenameRule)
    .replaceAll('{char}', '{담당코드}')
    .replaceAll('{number}', '{표정/상황번호}')
    .replaceAll('{ext}', extensionFor(project.conversion.format));
  const baseUrl = projectBaseUrl(project).replace(/\/+$/, '');
  return [baseUrl, filenameTemplate].filter(Boolean).join('/');
}

export function generateUrlTemplatePrompt(project: Project, selectedCharacterIds?: Set<string>) {
  const characters = includedCharacters(project, selectedCharacterIds);
  const characterCodes = characters.map((character) => `${character.code}=${character.name}`).join('/');
  const lines = [
    '# 이미지 출력',
    '-내부 이미지 사용 금지',
    '-캐릭터 대사 위에 외부 이미지 반드시 1개 출력',
    '-지정된 코드 외 임의의 코드 사용 금지',
    '',
    '-치환방법(표정/상황이미지)',
    `└${fullImageUrlTemplate(project)}`,
    '-담당코드',
    `└${characterCodes}`,
    '-표정/상황번호',
  ];
  if (project.codeMode === 'shared') {
    const situations = Object.entries(project.sharedSituations)
      .filter(([number]) => characters.some((character) => hasIncludedImage(project, character, Number(number))))
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([number, situation]) => `${number}=${situation}`)
      .join('/');
    lines.push(`└${situations}`);
  } else {
    for (const character of characters) {
      const situations = character.slots
        .filter((slot) => !project.onlyUploaded || slot.status === 'synced')
        .sort((a, b) => a.number - b.number)
        .map((slot) => `${slot.number}=${slot.situation}`)
        .join('/');
      lines.push(`└${character.code}:${situations}`);
    }
  }
  return lines.join('\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function validatePromptAssets(project: Project) {
  const errors: string[] = [];
  if (!projectBaseUrl(project)) errors.push('이미지 기본 URL이 설정되지 않았습니다.');
  for (const variable of ['{char}', '{number}', '{ext}']) {
    if (!project.filenameRule.includes(variable)) errors.push(`파일명 규칙에 ${variable} 변수가 필요합니다.`);
  }
  const expectedFormat = project.conversion.format;
  for (const character of project.characters) {
    for (const slot of character.slots) {
      if (slot.convertedBlobId && slot.convertedFormat && slot.convertedFormat !== expectedFormat) {
        errors.push(`${character.name} ${slot.number}번 이미지를 ${extensionFor(expectedFormat).toUpperCase()} 형식으로 다시 변환해야 합니다.`);
      }
      if (slot.status === 'synced' && slot.remotePath) {
        const expectedPath = normalizePath([project.repository.path, filenameFor(project, character, slot.number)].filter(Boolean).join('/'));
        if (normalizePath(slot.remotePath) !== expectedPath) errors.push(`${character.name} ${slot.number}번의 업로드 경로가 현재 파일명 규칙과 다릅니다.`);
      }
    }
  }
  const template = fullImageUrlTemplate(project);
  if (/\{(?:char|number|ext)\}/.test(template)) errors.push('내부 변수명이 URL 템플릿에 남아 있습니다.');
  return errors;
}

export function generatePrompt(project: Project, selectedCharacterIds?: Set<string>) {
  if (project.promptFormat !== 'legacy') return generateUrlTemplatePrompt(project, selectedCharacterIds);
  const prompt = project.promptTemplate
    .replaceAll('{{baseUrl}}', projectBaseUrl(project))
    .replaceAll('{{filenameRule}}', project.filenameRule.replace('{char}', '{캐릭터 코드}'))
    .replaceAll('{{codeRules}}', generateCodeRules(project, selectedCharacterIds));
  return project.compactPrompt ? prompt.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim() : prompt;
}

export interface ParsedPrompt {
  baseUrl?: string;
  filenameRule?: string;
  characters: Array<{ code: string; name: string }>;
  sharedSituations: Record<number, string>;
  individualSituations: Record<string, Record<number, string>>;
}

export function parseExistingPrompt(text: string): ParsedPrompt {
  const compactTemplate = text.match(/-치환방법\(표정\/상황이미지\)\s*\r?\n└([^\r\n]+)/)?.[1]?.trim();
  const placeholderIndex = compactTemplate
    ? Math.min(...['{담당코드}', '{표정/상황번호}'].map((value) => compactTemplate.indexOf(value)).filter((value) => value >= 0))
    : -1;
  const templateBoundary = compactTemplate && placeholderIndex >= 0 ? compactTemplate.lastIndexOf('/', placeholderIndex) : -1;
  const baseUrl = text.match(/이미지 기본 경로\s*:\s*(\S+)/)?.[1]
    ?? (compactTemplate && templateBoundary >= 0 ? compactTemplate.slice(0, templateBoundary) : undefined);
  const filenameRuleRaw = text.match(/이미지 파일명 규칙\s*:\s*([^\n]+)/)?.[1]?.trim();
  const compactFilenameRule = compactTemplate && templateBoundary >= 0 ? compactTemplate.slice(templateBoundary + 1) : undefined;
  let filenameRule = (filenameRuleRaw ?? compactFilenameRule)
    ?.replaceAll('{캐릭터 코드}', '{char}')
    .replaceAll('{담당코드}', '{char}')
    .replaceAll('{숫자}', '{number}')
    .replaceAll('{표정/상황번호}', '{number}');
  if (!filenameRuleRaw) filenameRule = filenameRule?.replace(/\.(?:jpe?g|png|webp)$/i, '.{ext}');
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const characters: ParsedPrompt['characters'] = [];
  const sharedSituations: Record<number, string> = {};
  const individualSituations: Record<string, Record<number, string>> = {};
  let section = '';
  const compactCharacters = text.match(/-담당코드\s*\r?\n└([^\r\n]+)/)?.[1];
  for (const item of compactCharacters?.split('/') ?? []) {
    const match = item.match(/^([A-Za-z][A-Za-z0-9]*)=(.+)$/);
    if (match) characters.push({ code: match[1].toUpperCase(), name: match[2].trim() });
  }
  const compactSituationBlock = text.split(/-표정\/상황번호\s*\r?\n/)[1];
  for (const compactLine of compactSituationBlock?.split(/\r?\n/).filter((line) => line.startsWith('└')) ?? []) {
    const content = compactLine.slice(1);
    const individual = content.match(/^([A-Za-z][A-Za-z0-9]*):(.*)$/);
    const target = individual ? (individualSituations[individual[1].toUpperCase()] ??= {}) : sharedSituations;
    for (const item of (individual?.[2] ?? content).split('/')) {
      const match = item.match(/^(\d+)=(.+)$/);
      if (match) target[Number(match[1])] = match[2].trim();
    }
  }
  for (const line of lines) {
    const sectionMatch = line.match(/^##\s+([A-Za-z][A-Za-z0-9]*)$/);
    if (sectionMatch) {
      section = sectionMatch[1].toUpperCase();
      individualSituations[section] ??= {};
      continue;
    }
    const characterMatch = line.match(/^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.+)$/);
    if (characterMatch && !section) {
      if (!characters.some((character) => character.code === characterMatch[1].toUpperCase())) characters.push({ code: characterMatch[1].toUpperCase(), name: characterMatch[2].trim() });
      continue;
    }
    const situationMatch = line.match(/^(\d+)\s*=\s*(.+)$/);
    if (situationMatch) {
      const target = section ? individualSituations[section] : sharedSituations;
      target[Number(situationMatch[1])] = situationMatch[2].trim();
    }
  }
  return { baseUrl, filenameRule, characters, sharedSituations, individualSituations };
}

export function imageMarkdown(project: Project, character: Character, number: number) {
  return `![](${projectBaseUrl(project)}/${filenameFor(project, character, number)})`;
}

