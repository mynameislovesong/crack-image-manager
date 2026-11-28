import { describe, expect, it } from 'vitest';
import data from '../data/default-keyword-library.json';

describe('기본 키워드 라이브러리', () => {
  it('모든 카테고리 ID와 이름이 고유하다', () => {
    expect(new Set(data.categories.map((category) => category.id)).size).toBe(data.categories.length);
    expect(new Set(data.categories.map((category) => category.name)).size).toBe(data.categories.length);
  });

  it('빈 키워드와 중복 키워드가 없다', () => {
    const keywords = data.categories.flatMap((category) => category.keywords.map((keyword) => keyword.trim()));
    expect(keywords.every(Boolean)).toBe(true);
    expect(new Set(keywords).size).toBe(keywords.length);
  });

  it('요청된 전체 카테고리와 충분한 기본 키워드를 포함한다', () => {
    expect(data.categories).toHaveLength(20);
    expect(data.categories.flatMap((category) => category.keywords).length).toBeGreaterThan(400);
  });
});

