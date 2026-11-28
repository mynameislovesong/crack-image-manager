import { describe, expect, it } from 'vitest';
import type { Project } from '../types';
import { DEFAULT_PROMPT_TEMPLATE } from '../types';
import { fullImageUrlTemplate, generatePrompt, parseExistingPrompt, validatePromptAssets } from './prompt';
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
  promptFormat: 'url-template',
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
  it('전체 URL과 캐릭터·공통 상황 코드를 압축 형식으로 생성한다', () => {
    const result = generatePrompt(project);
    expect(result).toContain('└https://raw.githubusercontent.com/creator/images/refs/heads/main/cast/{담당코드}_{표정/상황번호}.webp');
    expect(result).toContain('└A=하나');
    expect(result).toContain('└1=기본/2=미소');
    expect(result).not.toMatch(/\{(?:char|number|ext)\}/);
  });

  it('업로드 완료 코드만 필터링한다', () => {
    const result = generatePrompt({ ...project, onlyUploaded: true });
    expect(result).toContain('1=기본');
    expect(result).not.toContain('2=미소');
  });

  it('JPEG·PNG 확장자와 파일명·폴더 구분자를 동적으로 반영한다', () => {
    expect(fullImageUrlTemplate({ ...project, conversion: { ...project.conversion, format: 'jpeg' } })).toContain('{담당코드}_{표정/상황번호}.jpeg');
    expect(fullImageUrlTemplate({ ...project, filenameRule: '{char}/{number}.{ext}', conversion: { ...project.conversion, format: 'png' } })).toContain('/{담당코드}/{표정/상황번호}.png');
  });

  it('캐릭터별 개별 코드 모드를 한 캐릭터당 한 줄로 출력한다', () => {
    const individual: Project = {
      ...project,
      codeMode: 'individual',
      characters: [
        project.characters[0],
        { id: 'c2', name: '둘', code: 'B', slots: [{ id: 'b1', number: 3, situation: '전투', status: 'local' }] },
      ],
    };
    const result = generatePrompt(individual);
    expect(result).toContain('└A=하나/B=둘');
    expect(result).toContain('└A:1=기본/2=미소');
    expect(result).toContain('└B:3=전투');
  });

  it('기존 경로·파일명 형식을 선택할 수 있다', () => {
    const result = generatePrompt({ ...project, promptFormat: 'legacy' });
    expect(result).toContain('이미지 기본 경로:');
    expect(result).toContain('이미지 파일명 규칙:');
  });

  it('변환 형식과 업로드 경로가 현재 설정과 다른 경우 감지한다', () => {
    const mismatched: Project = {
      ...project,
      characters: [{
        ...project.characters[0],
        slots: [{ ...project.characters[0].slots[0], convertedBlobId: 'blob', convertedFormat: 'jpeg', remotePath: 'old/A_1.jpeg', status: 'synced' }],
      }],
    };
    expect(validatePromptAssets(mismatched).join('\n')).toMatch(/다시 변환|업로드 경로/);
  });

  it('기존 개별 코드 프롬프트를 구조화한다', () => {
    const parsed = parseExistingPrompt(`이미지 기본 경로: https://cdn.example.com/img\n이미지 파일명 규칙: {캐릭터 코드}{숫자}.jpeg\n\nA= 하나\nB= 둘\n\n## A\n1= 기본\n2= 미소\n\n## B\n1= 전투`);
    expect(parsed.baseUrl).toBe('https://cdn.example.com/img');
    expect(parsed.filenameRule).toBe('{char}{number}.jpeg');
    expect(parsed.characters).toEqual([{ code: 'A', name: '하나' }, { code: 'B', name: '둘' }]);
    expect(parsed.individualSituations.A[2]).toBe('미소');
  });

  it('신규 전체 URL 압축형 프롬프트를 다시 구조화한다', () => {
    const parsed = parseExistingPrompt(generatePrompt(project));
    expect(parsed.baseUrl).toBe('https://raw.githubusercontent.com/creator/images/refs/heads/main/cast');
    expect(parsed.filenameRule).toBe('{char}_{number}.{ext}');
    expect(parsed.characters).toEqual([{ code: 'A', name: '하나' }]);
    expect(parsed.sharedSituations[2]).toBe('미소');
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

