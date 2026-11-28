import type { Character, Project } from '../types';
import { filenameFor, projectBaseUrl } from './utils';

export function generateCodeRules(project: Project, selectedCharacterIds?: Set<string>) {
  const characters = project.characters.filter((character) => !selectedCharacterIds || selectedCharacterIds.has(character.id));
  const characterLines = characters.map((character) => `${character.code}= ${character.name}`).join('\n');
  const hasImage = (character: Character, number: number) => {
    const slot = character.slots.find((item) => item.number === number);
    return Boolean(slot && (!project.onlyUploaded || slot.status === 'synced'));
  };
  if (project.codeMode === 'shared') {
    const situations = Object.entries(project.sharedSituations)
      .filter(([number]) => characters.some((character) => hasImage(character, Number(number))))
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

export function generatePrompt(project: Project, selectedCharacterIds?: Set<string>) {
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
  const baseUrl = text.match(/이미지 기본 경로\s*:\s*(\S+)/)?.[1];
  const filenameRuleRaw = text.match(/이미지 파일명 규칙\s*:\s*([^\n]+)/)?.[1]?.trim();
  const filenameRule = filenameRuleRaw
    ?.replace('{캐릭터 코드}', '{char}')
    .replace('{숫자}', '{number}');
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const characters: ParsedPrompt['characters'] = [];
  const sharedSituations: Record<number, string> = {};
  const individualSituations: Record<string, Record<number, string>> = {};
  let section = '';
  for (const line of lines) {
    const sectionMatch = line.match(/^##\s+([A-Za-z][A-Za-z0-9]*)$/);
    if (sectionMatch) {
      section = sectionMatch[1].toUpperCase();
      individualSituations[section] ??= {};
      continue;
    }
    const characterMatch = line.match(/^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.+)$/);
    if (characterMatch && !section) {
      characters.push({ code: characterMatch[1].toUpperCase(), name: characterMatch[2].trim() });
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

