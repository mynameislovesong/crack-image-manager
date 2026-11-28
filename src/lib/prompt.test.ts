import { describe, expect, it } from 'vitest';
import type { Project } from '../types';
import { DEFAULT_PROMPT_TEMPLATE } from '../types';
import { generatePrompt, parseExistingPrompt } from './prompt';
import { filenameFor, projectBaseUrl, validateProject } from './utils';

const project: Project = {
  id: 'p1',
  name: '테스트',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  repository: { owner: 'creator', repo: 'images', branch: 'main', path: 'cast' },
  urlMode: 'raw',
  customBaseUrl: '',
  filenameRule: '{char}_{number}.{ext}',
  conversion: { format: 'webp', quality: 0.8, maxWidth: 1000, maxHeight: 1000, keepOriginalSize: false },
  codeMode: 'shared',
  sharedSituations: { 1: '기본', 2: '미소' },
  characters: [
    {
      id: 'c1',
      name: '하나',
      code: 'A',
      slots: [
        { id: 's1', number: 1, situation: '기본', status: 'synced' },
        { id: 's2', number: 2, situation: '미소', status: 'local' },
      ],
    },
  ],
  promptTemplate: DEFAULT_PROMPT_TEMPLATE,
  compactPrompt: true,
  onlyUploaded: false,
};

describe('파일명과 URL 생성', () => {
  it('설정된 규칙과 실제 출력 확장자를 적용한다', () => {
    expect(filenameFor(project, project.characters[0], 2)).toBe('A_2.webp');
  });

  it('GitHub Raw 경로를 중복 슬래시 없이 생성한다', () => {
    expect(projectBaseUrl(project)).toBe('https://raw.githubusercontent.com/creator/images/refs/heads/main/cast');
  });
});

describe('프롬프트 생성과 파싱', () => {
  it('캐릭터와 공통 상황 코드를 생성한다', () => {
    const result = generatePrompt(project);
    expect(result).toContain('A= 하나');
    expect(result).toContain('2= 미소');
    expect(result).toContain('{캐릭터 코드}_{number}.{ext}');
  });

  it('업로드 완료 코드만 필터링한다', () => {
    const result = generatePrompt({ ...project, onlyUploaded: true });
    expect(result).toContain('1= 기본');
    expect(result).not.toContain('2= 미소');
  });

  it('기존 개별 코드 프롬프트를 구조화한다', () => {
    const parsed = parseExistingPrompt(`이미지 기본 경로: https://cdn.example.com/img\n이미지 파일명 규칙: {캐릭터 코드}{숫자}.jpeg\n\nA= 하나\nB= 둘\n\n## A\n1= 기본\n2= 미소\n\n## B\n1= 전투`);
    expect(parsed.baseUrl).toBe('https://cdn.example.com/img');
    expect(parsed.filenameRule).toBe('{char}{number}.jpeg');
    expect(parsed.characters).toEqual([{ code: 'A', name: '하나' }, { code: 'B', name: '둘' }]);
    expect(parsed.individualSituations.A[2]).toBe('미소');
  });
});

describe('충돌 검증', () => {
  it('중복 숫자 코드를 감지한다', () => {
    const duplicated: Project = {
      ...project,
      characters: [{ ...project.characters[0], slots: [...project.characters[0].slots, { id: 's3', number: 2, situation: '화남', status: 'local' }] }],
    };
    expect(validateProject(duplicated).some((message) => message.includes('숫자 코드 2'))).toBe(true);
  });
});

