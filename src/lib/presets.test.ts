import { describe, expect, it } from 'vitest';
import { moveArrayItem, normalizeSlotPreset, sortSlotsByLabels } from './presets';

describe('프리셋 순서 관리', () => {
  it('기존 프리셋에 누락된 순서를 보완하고 잘못된 번호를 제거한다', () => {
    expect(normalizeSlotPreset({ id: 'p', name: '감정', situations: { 1: '기본', 3: '화남' }, order: [3, 99, 3] }).order).toEqual([3, 1]);
  });

  it('프리셋 표시 순서 이동은 숫자 코드를 바꾸지 않는다', () => {
    const moved = moveArrayItem([3, 1, 7], 2, -1);
    expect(moved).toEqual([3, 7, 1]);
    expect(new Set(moved)).toEqual(new Set([1, 3, 7]));
  });

  it('프리셋 라벨 순서대로 슬롯을 정렬하되 슬롯 번호는 보존한다', () => {
    const slots = [
      { id: 'a', number: 8, situation: '슬픔', status: 'local' as const },
      { id: 'b', number: 2, situation: '기쁨', status: 'local' as const },
    ];
    expect(sortSlotsByLabels(slots, ['기쁨', '슬픔'], (slot) => slot.situation).map((slot) => slot.number)).toEqual([2, 8]);
  });
});

