import type { ImageSlot, SlotPreset } from '../types';

export function normalizeSlotPreset(preset: Omit<SlotPreset, 'order'> & { order?: number[] }): SlotPreset {
  const valid = new Set(Object.keys(preset.situations).map(Number));
  const ordered = (preset.order ?? []).filter((number, index, values) => valid.has(number) && values.indexOf(number) === index);
  for (const number of valid) if (!ordered.includes(number)) ordered.push(number);
  return { ...preset, order: ordered };
}

export function moveArrayItem<T>(items: T[], index: number, direction: -1 | 1) {
  const target = index + direction;
  if (index < 0 || target < 0 || target >= items.length) return items;
  const next = [...items];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function sortSlotsByLabels(slots: ImageSlot[], labels: string[], situationFor: (slot: ImageSlot) => string) {
  return [...slots].sort((a, b) => {
    const ai = labels.indexOf(situationFor(a));
    const bi = labels.indexOf(situationFor(b));
    return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
  });
}

