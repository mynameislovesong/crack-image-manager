import { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import type { AppData, Character, GitHubRepository, GitHubUser, ImageSlot, KeywordLibrary, KeywordPreset, Project, SlotPreset, SyncStatus } from './types';
import { DEFAULT_SITUATIONS } from './types';
import defaultKeywordData from './data/default-keyword-library.json';
import { deleteBlob, getBlob, loadAppData, putBlob, saveAppData } from './lib/storage';
import { convertImage, isSupportedImage } from './lib/images';
import { GitHubClient, type RemoteImageFile } from './lib/github';
import { generateCodeRules, generatePrompt, imageMarkdown, parseExistingPrompt, validatePromptAssets } from './lib/prompt';
import { normalizeSlotPreset, sortSlotsByLabels } from './lib/presets';
import {
  downloadBlob,
  filenameFor,
  formatBytes,
  nextCharacterCode,
  normalizePath,
  projectBaseUrl,
  uid,
  validateProject,
} from './lib/utils';

const STATUS: Record<SyncStatus, { label: string; tone: string }> = {
  local: { label: '미업로드', tone: 'neutral' },
  synced: { label: '업로드 완료', tone: 'success' },
  modified: { label: '수정됨', tone: 'warning' },
  uploading: { label: '업로드 중', tone: 'info' },
  failed: { label: '업로드 실패', tone: 'danger' },
  'remote-changed': { label: '원격 변경', tone: 'danger' },
  'pending-delete': { label: '삭제 예정', tone: 'warning' },
};

function createCharacter(name = '새 캐릭터', code = 'A'): Character {
  return {
    id: uid(),
    name,
    code,
    slots: Object.entries(DEFAULT_SITUATIONS).map(([number, situation]) => ({
      id: uid(),
      number: Number(number),
      situation,
      status: 'local' as const,
    })),
  };
}

function createProject(name = '첫 프로젝트'): Project {
  const character = createCharacter();
  const now = new Date().toISOString();
  return {
    id: uid(),
    name,
    createdAt: now,
    updatedAt: now,
    repository: { owner: '', repo: '', branch: 'main', path: '' },
    urlMode: 'raw',
    customBaseUrl: '',
    filenameRule: '{char}{number}.{ext}',
    conversion: { format: 'jpeg', quality: 0.88, maxWidth: 2048, maxHeight: 2048, keepOriginalSize: false },
    codeMode: 'shared',
    characters: [character],
    sharedSituations: { ...DEFAULT_SITUATIONS },
    onlyUploaded: false,
  };
}

function createDefaultKeywordLibrary(): KeywordLibrary {
  return {
    version: 1,
    initialized: true,
    categories: defaultKeywordData.categories.map((category, order) => ({ id: category.id, name: category.name, order })),
    keywords: defaultKeywordData.categories.flatMap((category) =>
      category.keywords.map((label, index) => ({
        id: `default-${category.id}-${index + 1}`,
        categoryId: category.id,
        label,
        aliases: [],
        favorite: false,
        useCount: 0,
        isDefault: true,
      })),
    ),
    presets: [],
  };
}

function initialData(): AppData {
  const stored = loadAppData();
  if (stored?.projects.length) {
    return {
      ...stored,
      projects: stored.projects.map((project) => {
        const cleanProject = { ...project } as Project & Record<string, unknown>;
        delete cleanProject.promptTemplate;
        delete cleanProject.promptFormat;
        delete cleanProject.compactPrompt;
        return cleanProject;
      }),
      presets: stored.presets.map((preset) => normalizeSlotPreset({
        ...preset,
        situations: preset.name === '기본 감정 세트' ? { ...DEFAULT_SITUATIONS } : preset.situations,
      })),
      keywordLibrary: stored.keywordLibrary ?? createDefaultKeywordLibrary(),
    };
  }
  const project = createProject();
  return {
    version: 1,
    projects: [project],
    activeProjectId: project.id,
    activeCharacterId: project.characters[0].id,
    presets: [{ id: uid(), name: '기본 감정 세트', situations: { ...DEFAULT_SITUATIONS }, order: Object.keys(DEFAULT_SITUATIONS).map(Number) }],
    keywordLibrary: createDefaultKeywordLibrary(),
    theme: 'system',
  };
}

type DialogName = 'project' | 'settings' | 'github' | 'remote' | 'importPrompt' | 'backup' | 'preset' | null;

export default function App() {
  const [data, setData] = useState<AppData>(initialData);
  const [selectedSlotId, setSelectedSlotId] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [dropTargetSlotId, setDropTargetSlotId] = useState<string>('');
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [dialog, setDialog] = useState<DialogName>(null);
  const [notice, setNotice] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);
  const [search, setSearch] = useState('');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [thumbnailSize, setThumbnailSize] = useState(184);
  const [rightPanel, setRightPanel] = useState<'inspector' | 'prompt'>('inspector');
  const [rightOpen, setRightOpen] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [draggedSlotId, setDraggedSlotId] = useState('');
  const [token, setToken] = useState(() => sessionStorage.getItem('crack-image-manager:github-token') ?? '');
  const [githubUser, setGithubUser] = useState<GitHubUser | null>(null);
  const [repositories, setRepositories] = useState<GitHubRepository[]>([]);
  const [githubBusy, setGithubBusy] = useState(false);
  const [remoteFiles, setRemoteFiles] = useState<RemoteImageFile[]>([]);
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(new Set());
  const [promptImportText, setPromptImportText] = useState('');
  const [libraryOpen, setLibraryOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);
  const presetInputRef = useRef<HTMLInputElement>(null);

  const project = data.projects.find((item) => item.id === data.activeProjectId) ?? data.projects[0];
  const character = project?.characters.find((item) => item.id === data.activeCharacterId) ?? project?.characters[0];
  const selectedSlot = character?.slots.find((item) => item.id === selectedSlotId);
  const client = useMemo(() => (token ? new GitHubClient(token) : null), [token]);
  const prompt = useMemo(() => (project ? generatePrompt(project) : ''), [project]);

  useEffect(() => saveAppData(data), [data]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = data.theme;
  }, [data.theme]);

  useEffect(() => {
    let cancelled = false;
    const urls: string[] = [];
    async function hydrate() {
      if (!character) return;
      const entries: Array<[string, string]> = [];
      for (const slot of character.slots) {
        if (!slot.convertedBlobId) continue;
        const blob = await getBlob(slot.convertedBlobId);
        if (blob && !cancelled) {
          const url = URL.createObjectURL(blob);
          urls.push(url);
          entries.push([slot.id, url]);
        }
      }
      if (!cancelled) setPreviews(Object.fromEntries(entries));
    }
    setPreviews({});
    void hydrate();
    return () => {
      cancelled = true;
      urls.forEach(URL.revokeObjectURL);
    };
  }, [character?.id, character?.slots.map((slot) => slot.convertedBlobId).join('|')]);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if ((event.target as HTMLElement)?.matches('input, textarea, [contenteditable="true"]')) return;
      const files = Array.from(event.clipboardData?.files ?? []).filter(isSupportedImage);
      if (files.length) void importFiles(files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  function flash(message: string, tone: 'ok' | 'error' = 'ok') {
    setNotice({ message, tone });
    window.setTimeout(() => setNotice(null), 3600);
  }

  const cacheBustedUrl = (url: string | null | undefined, sha?: string) => url ? `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(sha ?? Date.now().toString())}` : undefined;

  function updateProject(updater: (current: Project) => Project) {
    setData((current) => ({
      ...current,
      projects: current.projects.map((item) =>
        item.id === current.activeProjectId ? { ...updater(item), updatedAt: new Date().toISOString() } : item,
      ),
    }));
  }

  function updateCharacter(updater: (current: Character) => Character) {
    updateProject((current) => ({
      ...current,
      characters: current.characters.map((item) => (item.id === data.activeCharacterId ? updater(item) : item)),
    }));
  }

  function updateKeywordLibrary(updater: (current: KeywordLibrary) => KeywordLibrary) {
    setData((current) => ({ ...current, keywordLibrary: updater(current.keywordLibrary) }));
  }

  function addKeywordSlots(keywordIds: string[], targetCharacterIds: string[]) {
    const keywords = keywordIds
      .map((id) => data.keywordLibrary.keywords.find((keyword) => keyword.id === id))
      .filter((keyword): keyword is NonNullable<typeof keyword> => Boolean(keyword));
    if (!keywords.length || !targetCharacterIds.length) return;
    const now = new Date().toISOString();
    updateProject((current) => {
      let sharedSituations = { ...current.sharedSituations };
      const characters = current.characters.map((entry) => ({ ...entry, slots: [...entry.slots] }));
      if (current.codeMode === 'shared') {
        const used = new Set(current.characters.flatMap((entry) => entry.slots.map((slot) => slot.number)));
        for (const keyword of keywords) {
          let number = 1;
          while (used.has(number)) number += 1;
          used.add(number);
          sharedSituations[number] = keyword.label;
          for (const entry of characters.filter((item) => targetCharacterIds.includes(item.id))) {
            entry.slots.push({ id: uid(), number, situation: keyword.label, status: 'local' });
          }
        }
      } else {
        for (const entry of characters.filter((item) => targetCharacterIds.includes(item.id))) {
          const used = new Set(entry.slots.map((slot) => slot.number));
          for (const keyword of keywords) {
            let number = 1;
            while (used.has(number)) number += 1;
            used.add(number);
            entry.slots.push({ id: uid(), number, situation: keyword.label, status: 'local' });
          }
        }
      }
      return { ...current, sharedSituations, characters };
    });
    const usedIds = new Set(keywordIds);
    updateKeywordLibrary((current) => ({
      ...current,
      keywords: current.keywords.map((keyword) => usedIds.has(keyword.id)
        ? { ...keyword, useCount: keyword.useCount + 1, lastUsedAt: now }
        : keyword),
    }));
    flash(`${keywords.length}개 키워드를 ${targetCharacterIds.length}명 캐릭터의 빈 이미지 슬롯으로 추가했습니다.`);
  }

  function updateSlot(id: string, patch: Partial<ImageSlot>) {
    updateCharacter((current) => ({
      ...current,
      slots: current.slots.map((slot) => (slot.id === id ? { ...slot, ...patch } : slot)),
    }));
  }

  async function processFile(file: File, slot: ImageSlot): Promise<ImageSlot> {
    if (!isSupportedImage(file)) throw new Error(`${file.name}: PNG, JPG, JPEG, WEBP만 지원합니다.`);
    const originalBlobId = uid();
    const convertedBlobId = uid();
    const converted = await convertImage(file, project.conversion);
    await Promise.all([putBlob(originalBlobId, file), putBlob(convertedBlobId, converted.blob)]);
    return {
      ...slot,
      originalName: file.name,
      originalBlobId,
      convertedBlobId,
      originalSize: file.size,
      convertedSize: converted.blob.size,
      convertedFormat: project.conversion.format,
      width: converted.width,
      height: converted.height,
      status: slot.status === 'synced' ? 'modified' : 'local',
    };
  }

  async function importFiles(files: File[]) {
    if (!character || processing) return;
    setProcessing(true);
    try {
      const slots = [...character.slots];
      const emptySlots = slots.filter((slot) => !slot.convertedBlobId);
      let nextNumber = Math.max(0, ...slots.map((slot) => slot.number)) + 1;
      for (let index = 0; index < files.length; index += 1) {
        const target = emptySlots[index] ?? {
          id: uid(),
          number: nextNumber++,
          situation: '',
          status: 'local' as const,
        };
        const processed = await processFile(files[index], target);
        const existingIndex = slots.findIndex((slot) => slot.id === target.id);
        if (existingIndex >= 0) slots[existingIndex] = processed;
        else slots.push(processed);
      }
      updateCharacter((current) => ({ ...current, slots }));
      flash(`${files.length}개 이미지를 변환하고 저장했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '이미지 처리 중 오류가 발생했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  async function replaceSlotFile(slot: ImageSlot, file: File, confirmReplace = false) {
    if (!isSupportedImage(file)) return flash('PNG, JPG/JPEG, WEBP 이미지만 사용할 수 있습니다.', 'error');
    if (confirmReplace && (slot.originalBlobId || slot.convertedBlobId || slot.status === 'synced')
      && !window.confirm(`“${slot.situation || `슬롯 ${slot.number}`}” 이미지를 교체할까요?\n\nGitHub에 업로드된 원격 파일은 다음 업로드 전까지 변경되지 않습니다.`)) return;
    setProcessing(true);
    try {
      const processed = await processFile(file, slot);
      await Promise.all([deleteBlob(slot.originalBlobId), deleteBlob(slot.convertedBlobId)]);
      updateSlot(slot.id, processed);
      setSelectedSlotId(slot.id);
      flash('이미지를 교체했습니다. 파일명과 URL은 유지됩니다.');
    } catch (error) {
      flash(error instanceof Error ? error.message : '이미지 교체에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  async function replaceSelected(file?: File) {
    if (!file || !selectedSlot) return;
    await replaceSlotFile(selectedSlot, file);
  }

  function addEmptySlot() {
    const number = Math.max(0, ...character.slots.map((slot) => slot.number)) + 1;
    const slot: ImageSlot = { id: uid(), number, situation: project.sharedSituations[number] ?? '', status: 'local' };
    updateCharacter((current) => ({ ...current, slots: [...current.slots, slot] }));
    setSelectedSlotId(slot.id);
  }

  async function removeSlots(ids: Set<string>, confirmation?: string) {
    if (!ids.size || !window.confirm(confirmation ?? `${ids.size}개 로컬 슬롯을 삭제할까요?`)) return;
    const targets = character.slots.filter((slot) => ids.has(slot.id));
    const remoteTargets = targets.filter((slot): slot is ImageSlot & { remotePath: string; remoteSha: string } => Boolean(slot.remotePath && slot.remoteSha));
    if (remoteTargets.length && client) {
      const deleteRemote = window.confirm(
        `${remoteTargets.length}개 슬롯은 GitHub에도 업로드되어 있습니다.\n\n[확인] 로컬 슬롯과 GitHub 원격 파일 모두 삭제\n[취소] 로컬 슬롯만 삭제\n\n원격 삭제 대상:\n${remoteTargets.map((slot) => slot.remotePath).join('\n')}`,
      );
      if (deleteRemote) {
        setProcessing(true);
        try {
          await client.deleteFilesAtomic(project.repository, remoteTargets.map((slot) => ({ path: slot.remotePath, sha: slot.remoteSha })), `Delete ${remoteTargets.length} ${project.name} images`);
          await refreshRemoteImages();
        } catch (error) {
          setProcessing(false);
          return flash(error instanceof Error ? error.message : '원격 이미지 삭제에 실패했습니다.', 'error');
        }
        setProcessing(false);
      }
    } else if (remoteTargets.length) {
      flash('GitHub가 연결되지 않아 로컬 슬롯만 삭제합니다.', 'error');
    }
    await Promise.all(targets.flatMap((slot) => [deleteBlob(slot.originalBlobId), deleteBlob(slot.convertedBlobId)]));
    updateCharacter((current) => ({ ...current, slots: current.slots.filter((slot) => !ids.has(slot.id)) }));
    setSelectedIds(new Set());
    if (ids.has(selectedSlotId)) setSelectedSlotId('');
    flash(`${ids.size}개 로컬 슬롯을 삭제했습니다.`);
  }

  async function removeAllCharacterSlots() {
    const ids = new Set(character.slots.map((slot) => slot.id));
    await removeSlots(ids, `“${character.name}” 캐릭터의 로컬 슬롯 ${ids.size}개를 모두 삭제할까요? 원격 파일 삭제 여부는 다음 단계에서 선택합니다.`);
  }

  async function reconvertSelected() {
    const ids = selectedIds.size ? selectedIds : new Set(selectedSlotId ? [selectedSlotId] : []);
    if (!ids.size) return;
    setProcessing(true);
    try {
      const changed = new Map<string, ImageSlot>();
      for (const slot of character.slots.filter((item) => ids.has(item.id))) {
        const original = await getBlob(slot.originalBlobId);
        if (!original) continue;
        const converted = await convertImage(original, project.conversion);
        const convertedBlobId = uid();
        await putBlob(convertedBlobId, converted.blob);
        await deleteBlob(slot.convertedBlobId);
        changed.set(slot.id, {
          ...slot,
          convertedBlobId,
          convertedSize: converted.blob.size,
          convertedFormat: project.conversion.format,
          width: converted.width,
          height: converted.height,
          status: slot.status === 'synced' ? 'modified' : 'local',
        });
      }
      updateCharacter((current) => ({
        ...current,
        slots: current.slots.map((slot) => changed.get(slot.id) ?? slot),
      }));
      flash(`${changed.size}개 이미지를 다시 변환했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '이미지 변환에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  async function swapSelectedSlotImages() {
    const slots = character.slots.filter((slot) => selectedIds.has(slot.id));
    if (slots.length !== 2) return flash('이미지를 교환할 슬롯 2개를 선택하세요.', 'error');
    const remote = slots.filter((slot) => slot.remotePath && slot.remoteSha) as Array<ImageSlot & { remotePath: string; remoteSha: string }>;
    if (remote.length === 1) return flash('원격 슬롯과 로컬 슬롯은 직접 교환할 수 없습니다. 먼저 두 슬롯을 동기화하세요.', 'error');
    const names = slots.map((slot) => filenameFor(project, character, slot.number));
    if (!window.confirm(`두 슬롯의 이미지만 교환할까요? 상황명·표시 순서·숫자 코드는 유지됩니다.\n\n${names[0]} ↔ ${names[1]}${remote.length ? '\n\nGitHub 원격 이미지도 함께 교환됩니다.' : ''}`)) return;
    setProcessing(true);
    try {
      if (remote.length === 2) {
        if (!client) throw new Error('원격 이미지를 교환하려면 GitHub에 연결하세요.');
        await client.swapFiles(project.repository, { path: remote[0].remotePath, sha: remote[0].remoteSha }, { path: remote[1].remotePath, sha: remote[1].remoteSha }, `Swap ${names[0]} and ${names[1]}`);
      }
      const imageKeys: Array<keyof ImageSlot> = ['originalName', 'originalBlobId', 'convertedBlobId', 'width', 'height', 'originalSize', 'convertedSize', 'convertedFormat'];
      updateCharacter((current) => ({
        ...current,
        slots: current.slots.map((slot) => {
          if (slot.id !== slots[0].id && slot.id !== slots[1].id) return slot;
          const other = slot.id === slots[0].id ? slots[1] : slots[0];
          const next = { ...slot };
          for (const key of imageKeys) (next as Record<string, unknown>)[key] = other[key];
          return next;
        }),
      }));
      if (remote.length) await refreshRemoteImages();
      setSelectedIds(new Set());
      flash('두 슬롯의 이미지를 교환했습니다. 숫자 코드와 파일명은 유지됩니다.');
    } catch (error) {
      flash(error instanceof Error ? error.message : '슬롯 이미지 교환에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  async function applySlotNumbers(changes: Array<{ slot: ImageSlot; nextNumber: number }>) {
    const changed = changes.filter(({ slot, nextNumber }) => slot.number !== nextNumber);
    if (!changed.length) return;
    const changingIds = new Set(changed.map(({ slot }) => slot.id));
    const occupied = new Set(character.slots.filter((slot) => !changingIds.has(slot.id)).map((slot) => slot.number));
    if (changed.some(({ nextNumber }) => nextNumber < 1 || occupied.has(nextNumber)) || new Set(changed.map((item) => item.nextNumber)).size !== changed.length) return flash('변경할 숫자 코드가 다른 슬롯과 충돌합니다.', 'error');
    const lines = changed.map(({ slot, nextNumber }) => {
      const situation = project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation;
      const nextFile = filenameFor(project, character, nextNumber);
      return `${filenameFor(project, character, slot.number)} → ${nextFile}\n프롬프트: ${slot.number}=${situation} → ${nextNumber}=${situation}`;
    });
    if (!window.confirm(`실제 숫자 코드를 변경할까요? 표시 순서가 아니라 파일명과 프롬프트가 바뀝니다.\n\n${lines.join('\n\n')}`)) return;
    const remoteChanges = changed.filter(({ slot }) => slot.remotePath && slot.remoteSha).map(({ slot, nextNumber }) => ({
      path: slot.remotePath!, sha: slot.remoteSha!, nextPath: normalizePath([project.repository.path, filenameFor(project, character, nextNumber)].filter(Boolean).join('/')),
    }));
    setProcessing(true);
    try {
      if (remoteChanges.length) {
        if (!client) throw new Error('업로드된 슬롯의 숫자 코드를 바꾸려면 GitHub에 연결하세요.');
        const latest = await client.listImages(project.repository);
        const sourcePaths = new Set(remoteChanges.map((item) => item.path));
        const collision = remoteChanges.find((item) => latest.some((file) => file.path === item.nextPath && !sourcePaths.has(file.path)));
        if (collision) throw new Error(`${collision.nextPath} 원격 파일이 이미 존재합니다.`);
        if (remoteChanges.some((item) => sourcePaths.has(item.nextPath))) throw new Error('서로의 기존 원격 파일명으로 동시에 변경할 수 없습니다. 빈 숫자 코드로 먼저 이동하세요.');
        await client.renameFiles(project.repository, remoteChanges, `Renumber ${changed.length} image slots`);
      }
      updateProject((current) => {
        const numberMap = new Map(changed.map(({ slot, nextNumber }) => [slot.number, nextNumber]));
        const sharedSituations = { ...current.sharedSituations };
        if (current.codeMode === 'shared') {
          for (const { slot } of changed) delete sharedSituations[slot.number];
          for (const { slot, nextNumber } of changed) sharedSituations[nextNumber] = current.sharedSituations[slot.number] ?? slot.situation;
        }
        return { ...current, sharedSituations, characters: current.characters.map((entry) => entry.id === character.id ? { ...entry, slots: entry.slots.map((slot) => numberMap.has(slot.number) ? { ...slot, number: numberMap.get(slot.number)!, status: slot.status === 'synced' ? 'modified' as const : slot.status, remotePath: undefined, remoteSha: undefined } : slot) } : entry) };
      });
      if (remoteChanges.length) await refreshRemoteImages();
      setSelectedIds(new Set());
      flash(`${changed.length}개 슬롯의 실제 숫자 코드와 파일명을 변경했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '숫자 코드 변경에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  async function renumberSelectedSlots() {
    const slots = character.slots.filter((slot) => selectedIds.has(slot.id));
    if (!slots.length) return flash('번호를 재정렬할 슬롯을 선택하세요.', 'error');
    const start = Number(window.prompt('첫 번째 숫자 코드를 입력하세요. 선택한 표시 순서대로 연속 번호가 배정됩니다.', '1'));
    if (!Number.isInteger(start) || start < 1) return;
    await applySlotNumbers(slots.map((slot, index) => ({ slot, nextNumber: start + index })));
  }

  function addProject() {
    const next = createProject(`프로젝트 ${data.projects.length + 1}`);
    setData((current) => ({
      ...current,
      projects: [...current.projects, next],
      activeProjectId: next.id,
      activeCharacterId: next.characters[0].id,
    }));
    setDialog('project');
  }

  function duplicateProject() {
    const clone: Project = JSON.parse(JSON.stringify(project));
    clone.id = uid();
    clone.name = `${project.name} 복사본`;
    clone.createdAt = new Date().toISOString();
    clone.updatedAt = clone.createdAt;
    clone.characters = clone.characters.map((item) => ({
      ...item,
      id: uid(),
      slots: item.slots.map((slot) => ({ ...slot, id: uid(), status: slot.convertedBlobId ? 'local' : slot.status })),
    }));
    setData((current) => ({
      ...current,
      projects: [...current.projects, clone],
      activeProjectId: clone.id,
      activeCharacterId: clone.characters[0].id,
    }));
    flash('프로젝트를 복제했습니다. 로컬 이미지 데이터는 공유하되 원격 상태는 초기화했습니다.');
  }

  function addCharacter() {
    const next = createCharacter(`캐릭터 ${project.characters.length + 1}`, nextCharacterCode(project.characters));
    updateProject((current) => ({ ...current, characters: [...current.characters, next] }));
    setData((current) => ({ ...current, activeCharacterId: next.id }));
  }

  function duplicateCharacter() {
    const next: Character = {
      ...character,
      id: uid(),
      name: `${character.name} 복사본`,
      code: nextCharacterCode(project.characters),
      slots: character.slots.map((slot) => ({ ...slot, id: uid(), status: slot.convertedBlobId ? 'local' : slot.status })),
    };
    updateProject((current) => ({ ...current, characters: [...current.characters, next] }));
    setData((current) => ({ ...current, activeCharacterId: next.id }));
  }

  async function deleteCurrentProject() {
    if (!window.confirm(`“${project.name}” 프로젝트와 로컬 이미지를 삭제할까요? 이 작업은 되돌릴 수 없습니다.`)) return;
    let remaining = data.projects.filter((item) => item.id !== project.id);
    if (!remaining.length) remaining = [createProject()];
    const referenced = new Set(remaining.flatMap((item) => item.characters.flatMap((entry) => entry.slots.flatMap((slot) => [slot.originalBlobId, slot.convertedBlobId].filter(Boolean) as string[]))));
    const removing = new Set(project.characters.flatMap((entry) => entry.slots.flatMap((slot) => [slot.originalBlobId, slot.convertedBlobId].filter(Boolean) as string[])));
    await Promise.all(Array.from(removing).filter((id) => !referenced.has(id)).map(deleteBlob));
    setData((current) => ({
      ...current,
      projects: remaining,
      activeProjectId: remaining[0].id,
      activeCharacterId: remaining[0].characters[0]?.id ?? '',
    }));
    setDialog(null);
    flash('프로젝트를 삭제했습니다.');
  }

  async function deleteCurrentCharacter() {
    if (project.characters.length <= 1) return flash('프로젝트에는 최소 한 명의 캐릭터가 필요합니다.', 'error');
    if (!window.confirm(`“${character.name}” 캐릭터와 슬롯, 로컬 이미지를 모두 삭제할까요?\n\nGitHub에 업로드된 파일은 자동 삭제하지 않습니다.`)) return;
    const otherProjects = data.projects.filter((item) => item.id !== project.id);
    const remainingCharacters = project.characters.filter((item) => item.id !== character.id);
    const referenced = new Set([
      ...otherProjects.flatMap((item) => item.characters.flatMap((entry) => entry.slots.flatMap((slot) => [slot.originalBlobId, slot.convertedBlobId].filter(Boolean) as string[]))),
      ...remainingCharacters.flatMap((entry) => entry.slots.flatMap((slot) => [slot.originalBlobId, slot.convertedBlobId].filter(Boolean) as string[])),
    ]);
    const removing = new Set(character.slots.flatMap((slot) => [slot.originalBlobId, slot.convertedBlobId].filter(Boolean) as string[]));
    await Promise.all(Array.from(removing).filter((id) => !referenced.has(id)).map(deleteBlob));
    updateProject((current) => ({ ...current, characters: current.characters.filter((item) => item.id !== character.id) }));
    setData((current) => ({ ...current, activeCharacterId: remainingCharacters[0].id }));
    setSelectedSlotId('');
    setSelectedIds(new Set());
    setDialog(null);
    flash('캐릭터를 삭제했습니다.');
  }

  function saveCurrentPreset() {
    const name = window.prompt('새 프리셋 이름을 입력하세요.', `${project.name} 상황`);
    if (!name?.trim()) return;
    const situations = Object.fromEntries(character.slots.map((slot) => [slot.number, project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation]));
    const order = character.slots.map((slot) => slot.number);
    setData((current) => ({ ...current, presets: [...current.presets, { id: uid(), name: name.trim(), situations, order }] }));
    flash('현재 상황 코드를 프리셋으로 저장했습니다.');
  }

  function overwritePreset(id: string) {
    const target = data.presets.find((preset) => preset.id === id);
    if (!target || !window.confirm(`“${target.name}” 프리셋을 현재 캐릭터 슬롯 구성으로 덮어쓸까요?`)) return;
    const situations = Object.fromEntries(character.slots.map((slot) => [slot.number, project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation]));
    const order = character.slots.map((slot) => slot.number);
    setData((current) => ({ ...current, presets: current.presets.map((preset) => preset.id === id ? { ...preset, situations, order } : preset) }));
    flash(`“${target.name}” 프리셋을 현재 슬롯 구성으로 갱신했습니다.`);
  }

  function sortSlotsByPreset(preset: SlotPreset) {
    const labelOrder = preset.order.map((number) => preset.situations[number]);
    updateCharacter((current) => ({
      ...current,
      slots: sortSlotsByLabels(current.slots, labelOrder, (slot) => project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation),
    }));
    flash(`“${preset.name}” 순서로 슬롯을 정렬했습니다. 숫자 코드와 원격 파일명은 변경하지 않았습니다.`);
  }

  function applyPreset(preset: AppData['presets'][number]) {
    if (project.codeMode === 'shared') {
      updateProject((current) => ({ ...current, sharedSituations: { ...preset.situations } }));
    }
    updateCharacter((current) => {
      const ordered = preset.order.map((number) => {
        const existing = current.slots.find((slot) => slot.number === number);
        return existing ? { ...existing, situation: preset.situations[number] } : { id: uid(), number, situation: preset.situations[number], status: 'local' as const };
      });
      const included = new Set(preset.order);
      return { ...current, slots: [...ordered, ...current.slots.filter((slot) => !included.has(slot.number))] };
    });
    flash(`“${preset.name}” 프리셋을 적용했습니다.`);
  }

  function exportPresets() {
    downloadBlob(new Blob([JSON.stringify({ version: 1, presets: data.presets }, null, 2)], { type: 'application/json' }), 'crack-image-presets.json');
  }

  async function importPresets(file?: File) {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { version?: number; presets?: AppData['presets'] };
      if (parsed.version !== 1 || !Array.isArray(parsed.presets)) throw new Error('올바른 프리셋 JSON이 아닙니다.');
      const valid = parsed.presets.filter((item) => item && typeof item.name === 'string' && typeof item.situations === 'object').map((item) => normalizeSlotPreset({ ...item, id: uid() }));
      setData((current) => ({ ...current, presets: [...current.presets, ...valid] }));
      flash(`${valid.length}개 프리셋을 가져왔습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '프리셋을 읽지 못했습니다.', 'error');
    }
  }

  async function connectGithub(value: string, remember: boolean) {
    if (!value.trim()) return;
    setGithubBusy(true);
    try {
      const nextClient = new GitHubClient(value.trim());
      const [user, repos] = await Promise.all([nextClient.getUser(), nextClient.listRepositories()]);
      setToken(value.trim());
      setGithubUser(user);
      setRepositories(repos);
      if (remember) sessionStorage.setItem('crack-image-manager:github-token', value.trim());
      else sessionStorage.removeItem('crack-image-manager:github-token');
      flash(`${user.login} 계정에 연결했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : 'GitHub 연결에 실패했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  function disconnectGithub() {
    setToken('');
    setGithubUser(null);
    setRepositories([]);
    sessionStorage.removeItem('crack-image-manager:github-token');
    flash('GitHub 연결을 해제했습니다. 프로젝트 설정은 유지됩니다.');
  }

  async function createGithubRepository(name: string, isPrivate: boolean) {
    if (!client || !name.trim()) return;
    setGithubBusy(true);
    try {
      const repository = await client.createRepository(name.trim(), isPrivate);
      setRepositories((current) => [repository, ...current.filter((item) => item.fullName !== repository.fullName)]);
      updateProject((current) => ({
        ...current,
        repository: {
          ...current.repository,
          owner: repository.owner,
          repo: repository.name,
          branch: repository.defaultBranch,
          private: repository.private,
        },
      }));
      setDialog(null);
      flash(`${repository.fullName} 레포지토리를 만들고 현재 프로젝트에 연결했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '레포지토리 생성에 실패했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  async function uploadChanged() {
    if (!client) return setDialog('github');
    const errors = validateProject(project);
    if (errors.length) return flash(errors[0], 'error');
    if (!project.repository.owner || !project.repository.repo) return flash('프로젝트 설정에서 업로드 레포지토리를 선택하세요.', 'error');
    const targets = project.characters.flatMap((item) =>
      item.slots
        .filter((slot) => slot.convertedBlobId && ['local', 'modified', 'failed'].includes(slot.status))
        .map((slot) => ({ character: item, slot })),
    );
    if (!targets.length) return flash('업로드할 변경 이미지가 없습니다.', 'error');
    let latestFiles: RemoteImageFile[];
    try {
      latestFiles = await client.listImages(project.repository);
    } catch (error) {
      return flash(error instanceof Error ? error.message : '업로드 전 원격 파일 목록을 확인하지 못했습니다.', 'error');
    }
    const latestByName = new Map(latestFiles.map((file) => [file.name, file]));
    const summary = targets.slice(0, 12).map(({ character: item, slot }) => {
      const name = filenameFor(project, item, slot.number);
      return `${latestByName.has(name) ? '덮어쓰기' : '신규 업로드'} · ${name}`;
    }).join('\n');
    if (!window.confirm(`다음 ${targets.length}개 변경을 하나의 커밋으로 적용할까요?\n\n${summary}${targets.length > 12 ? '\n…' : ''}\n\n덮어쓰기 파일은 기존 파일명과 URL을 유지합니다.`)) return;
    setProcessing(true);
    const ids = new Set(targets.map(({ slot }) => slot.id));
    updateProject((current) => ({
      ...current,
      characters: current.characters.map((item) => ({
        ...item,
        slots: item.slots.map((slot) => (ids.has(slot.id) ? { ...slot, status: 'uploading' as const } : slot)),
      })),
    }));
    try {
      const files = [];
      for (const target of targets) {
        const blob = await getBlob(target.slot.convertedBlobId);
        if (!blob) throw new Error(`${target.slot.originalName ?? target.slot.number} 이미지 데이터를 찾을 수 없습니다.`);
        files.push({
          path: filenameFor(project, target.character, target.slot.number),
          blob,
          expectedSha: latestByName.get(filenameFor(project, target.character, target.slot.number))?.sha,
        });
      }
      await client.uploadFilesAtomic(project.repository, files, `Update ${project.name} images`);
      const latestRemoteFiles = await client.listImages(project.repository).catch(() => []);
      setRemoteFiles(latestRemoteFiles);
      const remoteByName = new Map(latestRemoteFiles.map((file) => [file.name, file]));
      updateProject((current) => ({
        ...current,
        lastSyncAt: new Date().toISOString(),
        characters: current.characters.map((item) => ({
          ...item,
          slots: item.slots.map((slot) =>
            ids.has(slot.id)
              ? {
                  ...slot,
                  status: 'synced' as const,
                  remoteSha: remoteByName.get(filenameFor(current, item, slot.number))?.sha ?? slot.remoteSha,
                  remotePath: remoteByName.get(filenameFor(current, item, slot.number))?.path
                    ?? normalizePath([current.repository.path, filenameFor(current, item, slot.number)].filter(Boolean).join('/')),
                  remoteUpdatedAt: new Date().toISOString(),
                }
              : slot,
          ),
        })),
      }));
      flash(`${targets.length}개 이미지를 업로드했습니다.`);
    } catch (error) {
      updateProject((current) => ({
        ...current,
        characters: current.characters.map((item) => ({
          ...item,
          slots: item.slots.map((slot) => (ids.has(slot.id) ? { ...slot, status: 'failed' as const } : slot)),
        })),
      }));
      flash(error instanceof Error ? error.message : '업로드에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  function filenameRegex(current: Project) {
    const escaped = current.filenameRule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const source = escaped
      .replace('\\{char\\}', '(?<char>[A-Za-z][A-Za-z0-9]*)')
      .replace('\\{number\\}', '(?<number>\\d+)')
      .replace('\\{ext\\}', '(?<ext>png|jpe?g|webp)');
    return new RegExp(`^${source}$`, 'i');
  }

  function syncRemoteFiles(files: RemoteImageFile[]) {
    updateProject((current) => {
      const regex = filenameRegex(current);
      const byName = new Map(files.map((file) => [file.name, file]));
      const characters = current.characters.map((entry) => ({
        ...entry,
        slots: entry.slots.map((slot) => {
          const file = byName.get(filenameFor(current, entry, slot.number));
          if (file) return { ...slot, status: 'synced' as const, remoteSha: file.sha, remotePath: file.path, remoteUpdatedAt: new Date().toISOString() };
          if (slot.remotePath) return { ...slot, status: 'local' as const, remoteSha: undefined, remotePath: undefined, remoteUpdatedAt: undefined };
          return slot;
        }),
      }));
      for (const file of files) {
        const match = file.name.match(regex);
        if (!match?.groups) continue;
        const code = match.groups.char.toUpperCase();
        const number = Number(match.groups.number);
        let target = characters.find((entry) => entry.code.toUpperCase() === code);
        if (!target) {
          target = { id: uid(), name: `캐릭터 ${code}`, code, slots: [] };
          characters.push(target);
        }
        const existing = target.slots.find((slot) => slot.number === number);
        if (!existing) target.slots.push({ id: uid(), number, situation: current.sharedSituations[number] ?? '', status: 'synced', remoteSha: file.sha, remotePath: file.path, remoteUpdatedAt: new Date().toISOString() });
      }
      return { ...current, characters, lastSyncAt: new Date().toISOString() };
    });
  }

  async function refreshRemoteImages() {
    if (!client) return [];
    const files = await client.listImages(project.repository);
    setRemoteFiles(files);
    syncRemoteFiles(files);
    return files;
  }

  async function openRemoteManager() {
    if (!client) return setDialog('github');
    setDialog('remote');
    setRemoteSelected(new Set());
    setGithubBusy(true);
    try {
      await refreshRemoteImages();
    } catch (error) {
      flash(error instanceof Error ? error.message : '원격 이미지 목록을 불러오지 못했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  async function deleteRemoteSelection() {
    if (!client) return;
    const targets = remoteFiles.filter((file) => remoteSelected.has(file.path));
    if (!targets.length || !window.confirm(`다음 ${targets.length}개 GitHub 원격 파일을 삭제할까요?\n\n${targets.map((file) => `삭제 · ${file.path}`).join('\n')}\n\n이 작업은 새 Git 커밋으로 기록됩니다.`)) return;
    setGithubBusy(true);
    try {
      await client.deleteFilesAtomic(project.repository, targets.map((file) => ({ path: file.path, sha: file.sha })), `Delete ${targets.length} remote images`);
      setRemoteSelected(new Set());
      await refreshRemoteImages();
      flash(`${targets.length}개 원격 이미지를 삭제했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '원격 이미지 삭제에 실패했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  async function replaceRemoteFile(target: RemoteImageFile, file?: File) {
    if (!client || !file || !isSupportedImage(file)) return;
    if (!window.confirm(`다음 원격 파일을 새 이미지로 덮어쓸까요?\n\n교체 · ${target.path}\n새 이미지 · ${file.name}\n\n기존 파일명과 URL은 유지됩니다.`)) return;
    setGithubBusy(true);
    try {
      const extension = target.name.split('.').pop()?.toLowerCase();
      const format = extension === 'png' || extension === 'webp' ? extension : 'jpeg';
      const converted = await convertImage(file, { ...project.conversion, format });
      await client.replaceFile(project.repository, { path: target.path, sha: target.sha, blob: converted.blob }, `Replace ${target.name}`);
      await refreshRemoteImages();
      flash(`${target.name} 이미지를 교체했습니다. 파일명과 URL은 유지됩니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '원격 이미지 교체에 실패했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  async function renameRemoteFile(target: RemoteImageFile) {
    if (!client) return;
    const nextName = window.prompt('새 파일명을 입력하세요. 숫자 코드를 바꾸려면 파일명의 숫자를 수정하세요.', target.name)?.trim();
    if (!nextName || nextName === target.name) return;
    if (!/^[^/\\]+\.(?:png|jpe?g|webp)$/i.test(nextName)) return flash('경로 문자를 제외한 이미지 파일명을 입력하세요.', 'error');
    const nextPath = normalizePath([...target.path.split('/').slice(0, -1), nextName].join('/'));
    if (remoteFiles.some((file) => file.path.toLowerCase() === nextPath.toLowerCase())) return flash('같은 이름의 원격 파일이 이미 있습니다.', 'error');
    if (!window.confirm(`다음 원격 파일명과 코드를 변경할까요?\n\n이름 변경 · ${target.path}\n→ ${nextPath}`)) return;
    setGithubBusy(true);
    try {
      await client.renameFile(project.repository, { path: target.path, sha: target.sha, nextPath }, `Rename ${target.name} to ${nextName}`);
      await refreshRemoteImages();
      flash(`${target.name}을 ${nextName}으로 변경했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '원격 파일명 변경에 실패했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  async function swapRemoteSelection() {
    if (!client) return;
    const targets = remoteFiles.filter((file) => remoteSelected.has(file.path));
    if (targets.length !== 2) return flash('교환할 원격 이미지 2개를 선택하세요.', 'error');
    if (!window.confirm(`두 슬롯의 원격 이미지를 교환할까요? 파일명과 URL은 유지됩니다.\n\n교환 · ${targets[0].path}\n↔ ${targets[1].path}`)) return;
    setGithubBusy(true);
    try {
      await client.swapFiles(project.repository, targets[0], targets[1], 'Swap remote images');
      setRemoteSelected(new Set());
      await refreshRemoteImages();
      flash('두 원격 이미지를 교환했습니다.');
    } catch (error) {
      flash(error instanceof Error ? error.message : '원격 이미지 교환에 실패했습니다.', 'error');
    } finally {
      setGithubBusy(false);
    }
  }

  async function importRemoteImages() {
    if (!client) return setDialog('github');
    setProcessing(true);
    try {
      const files = await client.listImages(project.repository);
      setRemoteFiles(files);
      syncRemoteFiles(files);
      flash(`${files.length}개 원격 이미지를 파일명 규칙으로 연결했습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : '원격 이미지 조회에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  async function exportZip() {
    setProcessing(true);
    try {
      const zip = new JSZip();
      let count = 0;
      for (const item of project.characters) {
        for (const slot of item.slots) {
          const blob = await getBlob(slot.convertedBlobId);
          if (!blob) continue;
          zip.file(filenameFor(project, item, slot.number), blob);
          count += 1;
        }
      }
      zip.file('crack-prompt.txt', generatePrompt(project));
      zip.file('project.json', JSON.stringify({ version: 1, project }, null, 2));
      downloadBlob(await zip.generateAsync({ type: 'blob' }), `${project.name.replace(/[\\/:*?"<>|]/g, '_')}.zip`);
      flash(`${count}개 이미지와 프롬프트를 ZIP으로 내보냈습니다.`);
    } catch (error) {
      flash(error instanceof Error ? error.message : 'ZIP 생성에 실패했습니다.', 'error');
    } finally {
      setProcessing(false);
    }
  }

  function exportBackup(all: boolean) {
    const payload = all ? data : { version: 1, project };
    downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), all ? 'crack-image-manager-backup.json' : `${project.name}.json`);
  }

  async function importBackup(file?: File) {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as AppData | { version: number; project: Project };
      if (parsed.version !== 1) throw new Error('지원하지 않는 백업 버전입니다.');
      if ('project' in parsed) {
        const imported = { ...parsed.project, id: uid(), name: `${parsed.project.name} 가져옴` };
        setData((current) => ({
          ...current,
          projects: [...current.projects, imported],
          activeProjectId: imported.id,
          activeCharacterId: imported.characters[0]?.id ?? '',
        }));
      } else {
        if (!Array.isArray(parsed.projects)) throw new Error('올바른 전체 백업 파일이 아닙니다.');
        setData(parsed);
      }
      flash('백업 설정을 가져왔습니다. 보안상 이미지 원본과 GitHub 토큰은 백업에 포함되지 않습니다.');
    } catch (error) {
      flash(error instanceof Error ? error.message : '백업 파일을 읽지 못했습니다.', 'error');
    }
  }

  function applyParsedPrompt() {
    const parsed = parseExistingPrompt(promptImportText);
    if (!parsed.characters.length && !parsed.baseUrl && !Object.keys(parsed.sharedSituations).length) {
      return flash('프롬프트에서 가져올 정보를 찾지 못했습니다.', 'error');
    }
    updateProject((current) => {
      const shared = Object.keys(parsed.sharedSituations).length ? parsed.sharedSituations : current.sharedSituations;
      const characters = parsed.characters.map(({ code, name }) => {
        const existing = current.characters.find((item) => item.code.toUpperCase() === code);
        const situations = Object.keys(parsed.individualSituations[code] ?? {}).length
          ? parsed.individualSituations[code]
          : shared;
        return {
          ...(existing ?? { id: uid(), slots: [] }),
          code,
          name,
          slots: Object.entries(situations).map(([number, situation]) => {
            const old = existing?.slots.find((slot) => slot.number === Number(number));
            return old ? { ...old, situation } : { id: uid(), number: Number(number), situation, status: 'local' as const };
          }),
        };
      });
      const inferredCustom = parsed.baseUrl && !parsed.baseUrl.includes('raw.githubusercontent.com') && !parsed.baseUrl.includes('.github.io');
      return {
        ...current,
        characters: characters.length ? characters : current.characters,
        sharedSituations: shared,
        codeMode: Object.keys(parsed.individualSituations).length ? 'individual' : current.codeMode,
        filenameRule: parsed.filenameRule ?? current.filenameRule,
        customBaseUrl: inferredCustom ? parsed.baseUrl! : current.customBaseUrl,
        urlMode: inferredCustom ? 'custom' : current.urlMode,
      };
    });
    setDialog(null);
    flash('프롬프트의 캐릭터, 코드, 상황, 경로를 분석해 적용했습니다.');
  }

  function validatePromptCompletion() {
    const errors = [...validateProject(project), ...validatePromptAssets(project)];
    if (errors.length) {
      flash(errors[0], 'error');
      return false;
    }
    const emptyCount = project.characters.reduce(
      (sum, item) => sum + item.slots.filter((slot) => !slot.convertedBlobId && slot.status !== 'synced').length,
      0,
    );
    if (emptyCount && !window.confirm(`이미지가 없는 슬롯이 ${emptyCount}개 있습니다. 해당 코드를 포함해 프롬프트를 완성할까요?`)) return false;
    flash('코드와 파일명 규칙을 검증해 최종 프롬프트를 생성했습니다.');
    return true;
  }

  function onDropSlot(targetId: string) {
    if (!draggedSlotId || draggedSlotId === targetId) return;
    updateCharacter((current) => {
      const slots = [...current.slots];
      const from = slots.findIndex((slot) => slot.id === draggedSlotId);
      const to = slots.findIndex((slot) => slot.id === targetId);
      const [moved] = slots.splice(from, 1);
      slots.splice(to, 0, moved);
      return { ...current, slots };
    });
    setDraggedSlotId('');
  }

  function selectProject(id: string) {
    const next = data.projects.find((item) => item.id === id)!;
    setData((current) => ({ ...current, activeProjectId: id, activeCharacterId: next.characters[0]?.id ?? '' }));
    setSelectedSlotId('');
    setLibraryOpen(false);
  }

  if (!project || !character) return <div className="empty-app">프로젝트 또는 캐릭터를 생성해 주세요.</div>;

  const visibleSlots = character.slots.filter((slot) =>
    `${slot.number} ${project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation} ${filenameFor(project, character, slot.number)}`
      .toLowerCase()
      .includes(search.toLowerCase()),
  );
  const uploadCount = project.characters.reduce((sum, item) => sum + item.slots.filter((slot) => ['local', 'modified', 'failed'].includes(slot.status) && slot.convertedBlobId).length, 0);

  return (
    <div className={`app-shell ${libraryOpen ? 'library-open' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">C</span>
          <div><strong>Crack</strong><span>Image Manager</span></div>
        </div>
        <button className={`library-nav ${libraryOpen ? 'active' : ''}`} onClick={() => setLibraryOpen(true)}><span>⌗</span><strong>키워드 라이브러리</strong><small>{data.keywordLibrary.keywords.length}</small></button>
        <div className="side-section">
          <div className="side-heading"><span>프로젝트</span><button className="icon-button" onClick={addProject} title="프로젝트 추가">＋</button></div>
          <div className="side-list">
            {data.projects.map((item) => (
              <button key={item.id} className={`side-item ${item.id === project.id ? 'active' : ''}`} onClick={() => selectProject(item.id)}>
                <span className="project-dot" />
                <span className="side-label">{item.name}</span>
                <span className="side-count">{item.characters.length}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="side-section characters">
          <div className="side-heading"><span>캐릭터</span><button className="icon-button" onClick={addCharacter} title="캐릭터 추가">＋</button></div>
          <div className="side-list">
            {project.characters.map((item) => (
              <button key={item.id} className={`side-item character-item ${!libraryOpen && item.id === character.id ? 'active' : ''}`} onClick={() => { setLibraryOpen(false); setData((current) => ({ ...current, activeCharacterId: item.id })); }}>
                <span className="code-avatar">{item.code}</span>
                <span className="side-label">{item.name}</span>
                <span className="side-count">{item.slots.length}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="sidebar-footer">
          <button className={`github-status ${githubUser ? 'connected' : ''}`} onClick={() => setDialog('github')}>
            <span className="status-dot" />
            <span>{githubUser ? githubUser.login : 'GitHub 연결'}</span>
            <span>›</span>
          </button>
          <button className="footer-link" onClick={() => setDialog('backup')}>⇅ 백업 및 복원</button>
          <button className="footer-link" onClick={() => setDialog('settings')}>⚙ 프로젝트 설정</button>
        </div>
      </aside>

      {libraryOpen && <KeywordLibraryView
        library={data.keywordLibrary}
        project={project}
        activeCharacterId={character.id}
        onUpdate={updateKeywordLibrary}
        onAddSlots={addKeywordSlots}
        onClose={() => setLibraryOpen(false)}
        onFlash={flash}
      />}

      <main className="workspace" onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
        if (draggedSlotId) return;
        event.preventDefault();
        const files = Array.from(event.dataTransfer.files).filter(isSupportedImage);
        if (files.length) void importFiles(files);
      }}>
        <header className="workspace-header">
          <div>
            <div className="eyebrow">{project.name} <span>/</span> {character.code}</div>
            <input
              className="character-name-input"
              value={character.name}
              aria-label="캐릭터 이름"
              title="캐릭터 이름 편집"
              onChange={(event) => updateCharacter((current) => ({ ...current, name: event.target.value }))}
              onBlur={(event) => {
                if (!event.target.value.trim()) updateCharacter((current) => ({ ...current, name: '이름 없는 캐릭터' }));
              }}
            />
          </div>
          <div className="header-actions">
            <button
              className="button danger-ghost"
              onClick={() => void deleteCurrentCharacter()}
              title={project.characters.length <= 1 ? '캐릭터를 하나 더 만든 뒤 삭제할 수 있습니다.' : `${character.name} 캐릭터 삭제`}
            >캐릭터 삭제</button>
            <button className="button secondary" onClick={exportZip} disabled={processing}>↓ ZIP 내보내기</button>
            <button className="button secondary" onClick={() => void openRemoteManager()} disabled={processing}>☁ 원격 관리</button>
            <button className="button primary" onClick={uploadChanged} disabled={processing}>↥ {uploadCount ? `${uploadCount}개 ` : ''}업로드</button>
          </div>
        </header>

        <section className="toolbar">
          <button className="button secondary" onClick={() => fileInputRef.current?.click()} disabled={processing}>＋ 이미지 추가</button>
          <button className="button ghost" onClick={addEmptySlot}>빈 슬롯</button>
          <button className="button ghost" onClick={() => setDialog('preset')}>프리셋</button>
          <button className="button ghost" onClick={() => setDialog('importPrompt')}>프롬프트 가져오기</button>
          <input ref={fileInputRef} hidden type="file" multiple accept="image/png,image/jpeg,image/webp" onChange={(event) => void importFiles(Array.from(event.target.files ?? []))} />
          <div className="toolbar-spacer" />
          {selectedIds.size > 0 && <>
            <button className="button ghost" onClick={reconvertSelected}>선택 변환</button>
            <button className="button ghost" disabled={selectedIds.size !== 2} onClick={() => void swapSelectedSlotImages()}>이미지 교환</button>
            <button className="button ghost" onClick={() => void renumberSelectedSlots()}>실제 번호 재정렬</button>
            <button className="button danger-ghost" onClick={() => void removeSlots(selectedIds)}>선택 삭제</button>
          </>}
          <label className="search"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="상황, 코드, 파일명 검색" /></label>
          <div className="view-toggle">
            <button className={view === 'grid' ? 'active' : ''} onClick={() => setView('grid')} title="그리드">▦</button>
            <button className={view === 'list' ? 'active' : ''} onClick={() => setView('list')} title="목록">☷</button>
          </div>
        </section>

        <div className="content-summary">
          <label><input type="checkbox" checked={selectedIds.size > 0 && visibleSlots.every((slot) => selectedIds.has(slot.id))} onChange={(event) => setSelectedIds(event.target.checked ? new Set(visibleSlots.map((slot) => slot.id)) : new Set())} /> {visibleSlots.length}개 슬롯</label>
          <div className="legend"><span><i className="dot local" /> 미업로드</span><span><i className="dot synced" /> 완료</span><span><i className="dot modified" /> 수정됨</span></div>
          {character.slots.length > 0 && <button className="summary-delete" onClick={() => void removeAllCharacterSlots()}>캐릭터 슬롯 전체 삭제</button>}
          {view === 'grid' && <label className="size-control">작게 <input type="range" min="140" max="260" value={thumbnailSize} onChange={(event) => setThumbnailSize(Number(event.target.value))} /> 크게</label>}
        </div>

        <section className={`slot-area ${view}`} style={view === 'grid' ? { '--card-size': `${thumbnailSize}px` } as React.CSSProperties : undefined}>
          {visibleSlots.map((slot) => {
            const situation = project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation;
            const status = STATUS[slot.status];
            const remotePreview = slot.status === 'synced' && projectBaseUrl(project) ? cacheBustedUrl(`${projectBaseUrl(project)}/${filenameFor(project, character, slot.number)}`, slot.remoteSha) : undefined;
            const preview = remotePreview ?? previews[slot.id];
            return (
              <article
                key={slot.id}
                draggable
                onDragStart={() => setDraggedSlotId(slot.id)}
                onDragEnter={(event) => {
                  if (event.dataTransfer.types.includes('Files')) setDropTargetSlotId(slot.id);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (event.dataTransfer.types.includes('Files')) event.dataTransfer.dropEffect = 'copy';
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTargetSlotId('');
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setDropTargetSlotId('');
                  const file = Array.from(event.dataTransfer.files).find(isSupportedImage);
                  if (file) void replaceSlotFile(slot, file, true);
                  else onDropSlot(slot.id);
                }}
                className={`slot-card ${selectedSlotId === slot.id ? 'focused' : ''} ${dropTargetSlotId === slot.id ? 'drop-target' : ''}`}
                onClick={() => { setSelectedSlotId(slot.id); setRightOpen(true); setRightPanel('inspector'); }}
              >
                <div className="slot-media">
                  {preview ? <img src={preview} alt={situation || `슬롯 ${slot.number}`} /> : <button className="empty-media" onClick={(event) => { event.stopPropagation(); setSelectedSlotId(slot.id); replaceInputRef.current?.click(); }}><span>＋</span><small>이미지 놓기</small></button>}
                  {dropTargetSlotId === slot.id && <div className="drop-hint"><span>↓</span><strong>여기에 이미지 놓기</strong></div>}
                  <label className="select-box" onClick={(event) => event.stopPropagation()}><input type="checkbox" checked={selectedIds.has(slot.id)} onChange={(event) => setSelectedIds((current) => { const next = new Set(current); event.target.checked ? next.add(slot.id) : next.delete(slot.id); return next; })} /></label>
                  <span className={`status-badge ${status.tone}`}><i />{status.label}</span>
                  <button className="slot-delete" title={`${situation || `슬롯 ${slot.number}`} 삭제`} aria-label={`${situation || `슬롯 ${slot.number}`} 삭제`} onClick={(event) => { event.stopPropagation(); void removeSlots(new Set([slot.id])); }}>×</button>
                  <span className="drag-handle">⠿</span>
                </div>
                <div className="slot-info">
                  <div className="slot-code"><strong>{character.code}{slot.number}</strong><span>{filenameFor(project, character, slot.number)}</span></div>
                  <input
                    className="situation-input"
                    value={situation}
                    placeholder="상황 이름 입력"
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (project.codeMode === 'shared') updateProject((current) => ({ ...current, sharedSituations: { ...current.sharedSituations, [slot.number]: value } }));
                      else updateSlot(slot.id, { situation: value, status: slot.status === 'synced' ? 'modified' : slot.status });
                    }}
                  />
                  <div className="slot-meta"><span>{slot.width ? `${slot.width}×${slot.height}` : '이미지 없음'}</span><span>{formatBytes(slot.convertedSize)}</span></div>
                </div>
              </article>
            );
          })}
          <button className="add-slot-card" onClick={addEmptySlot}><span>＋</span><strong>빈 슬롯 추가</strong><small>코드는 자동으로 고정됩니다</small></button>
        </section>
        {visibleSlots.length === 0 && <div className="no-results">검색 결과가 없습니다.</div>}
      </main>

      <aside className={`right-panel ${rightOpen ? 'open' : 'closed'}`}>
        <button className="panel-collapse" onClick={() => setRightOpen(!rightOpen)}>{rightOpen ? '›' : '‹'}</button>
        {rightOpen && <>
          <div className="panel-tabs">
            <button className={rightPanel === 'inspector' ? 'active' : ''} onClick={() => setRightPanel('inspector')}>인스펙터</button>
            <button className={rightPanel === 'prompt' ? 'active' : ''} onClick={() => setRightPanel('prompt')}>프롬프트</button>
          </div>
          {rightPanel === 'inspector' ? (
            selectedSlot ? <Inspector
              project={project}
              character={character}
              slot={selectedSlot}
              preview={(selectedSlot.status === 'synced' && projectBaseUrl(project) ? cacheBustedUrl(`${projectBaseUrl(project)}/${filenameFor(project, character, selectedSlot.number)}`, selectedSlot.remoteSha) : undefined) ?? previews[selectedSlot.id]}
              onUpdate={updateSlot}
              onUpdateProject={updateProject}
              onChangeNumber={(nextNumber) => void applySlotNumbers([{ slot: selectedSlot, nextNumber }])}
              onReplace={() => replaceInputRef.current?.click()}
              onRemove={() => void removeSlots(new Set([selectedSlot.id]))}
              onCopy={(text) => void navigator.clipboard.writeText(text).then(() => flash('클립보드에 복사했습니다.'))}
            /> : <div className="panel-empty"><span>◇</span><strong>이미지 슬롯을 선택하세요</strong><p>미리보기와 코드, URL, 변환 정보를 확인할 수 있습니다.</p></div>
          ) : <PromptPanel project={project} prompt={prompt} onUpdate={updateProject} onValidate={validatePromptCompletion} onCopy={(text) => void navigator.clipboard.writeText(text).then(() => flash('프롬프트를 복사했습니다.'))} />}
          <input ref={replaceInputRef} hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void replaceSelected(event.target.files?.[0])} />
        </>}
      </aside>

      {notice && <div className={`toast ${notice.tone}`}>{notice.tone === 'ok' ? '✓' : '!'} {notice.message}</div>}
      {processing && <div className="busy"><span className="spinner" /> 처리 중…</div>}

      {dialog === 'project' && <Modal title="프로젝트 정보" onClose={() => setDialog(null)}>
        <div className="form-grid">
          <label className="full">프로젝트 이름<input value={project.name} onChange={(event) => updateProject((current) => ({ ...current, name: event.target.value }))} /></label>
          <label>코드 관리 모드<select value={project.codeMode} onChange={(event) => updateProject((current) => ({ ...current, codeMode: event.target.value as Project['codeMode'] }))}><option value="shared">공통 코드</option><option value="individual">캐릭터별 코드</option></select></label>
          <label>파일명 규칙<input value={project.filenameRule} onChange={(event) => updateProject((current) => ({ ...current, filenameRule: event.target.value }))} /></label>
        </div>
        <div className="modal-actions"><button className="button secondary" onClick={duplicateProject}>프로젝트 복제</button><button className="button primary" onClick={() => setDialog(null)}>완료</button></div>
      </Modal>}

      {dialog === 'settings' && <SettingsModal project={project} character={character} repositories={repositories} data={data} onUpdate={updateProject} onUpdateCharacter={updateCharacter} onTheme={(theme) => setData((current) => ({ ...current, theme }))} onClose={() => setDialog(null)} onImportRemote={importRemoteImages} onDuplicateProject={duplicateProject} onDuplicateCharacter={duplicateCharacter} onDeleteProject={() => void deleteCurrentProject()} onDeleteCharacter={() => void deleteCurrentCharacter()} />}

      {dialog === 'github' && <GitHubModal user={githubUser} repositories={repositories} currentToken={token} busy={githubBusy} onConnect={connectGithub} onDisconnect={disconnectGithub} onCreate={createGithubRepository} onChoose={(repository) => updateProject((current) => ({ ...current, repository: { ...current.repository, owner: repository.owner, repo: repository.name, branch: repository.defaultBranch, private: repository.private } }))} onClose={() => setDialog(null)} />}

      {dialog === 'remote' && <RemoteManagerModal
        files={remoteFiles}
        selected={remoteSelected}
        busy={githubBusy}
        onToggle={(path) => setRemoteSelected((current) => { const next = new Set(current); next.has(path) ? next.delete(path) : next.add(path); return next; })}
        onToggleAll={() => setRemoteSelected((current) => current.size === remoteFiles.length ? new Set() : new Set(remoteFiles.map((file) => file.path)))}
        onRefresh={() => void (async () => { setGithubBusy(true); try { await refreshRemoteImages(); } catch (error) { flash(error instanceof Error ? error.message : '원격 목록 새로고침에 실패했습니다.', 'error'); } finally { setGithubBusy(false); } })()}
        onDelete={() => void deleteRemoteSelection()}
        onReplace={(target, file) => void replaceRemoteFile(target, file)}
        onRename={(target) => void renameRemoteFile(target)}
        onSwap={() => void swapRemoteSelection()}
        onClose={() => setDialog(null)}
      />}

      {dialog === 'importPrompt' && <Modal title="기존 프롬프트 가져오기" onClose={() => setDialog(null)} wide>
        <p className="helper">기존 크랙 이미지 출력 프롬프트를 붙여넣으면 기본 경로, 파일명 규칙, 캐릭터와 상황 코드를 분석합니다.</p>
        <textarea className="import-textarea" value={promptImportText} onChange={(event) => setPromptImportText(event.target.value)} placeholder="#이미지 출력&#10;이미지 기본 경로: …&#10;A= 캐릭터 이름&#10;1= 기본" />
        <div className="modal-actions"><button className="button secondary" onClick={() => setDialog(null)}>취소</button><button className="button primary" onClick={applyParsedPrompt}>분석하여 적용</button></div>
      </Modal>}

      {dialog === 'backup' && <Modal title="백업 및 복원" onClose={() => setDialog(null)}>
        <div className="backup-options">
          <button onClick={() => exportBackup(false)}><span>▱</span><strong>현재 프로젝트 내보내기</strong><small>설정과 매핑 정보 JSON</small></button>
          <button onClick={() => exportBackup(true)}><span>▦</span><strong>전체 백업 내보내기</strong><small>모든 프로젝트와 프리셋</small></button>
          <button onClick={() => backupInputRef.current?.click()}><span>↥</span><strong>JSON 백업 가져오기</strong><small>검증 후 새 프로젝트로 추가</small></button>
        </div>
        <input ref={backupInputRef} hidden type="file" accept="application/json" onChange={(event) => void importBackup(event.target.files?.[0])} />
        <p className="security-note">GitHub 토큰과 로컬 이미지 파일은 JSON 백업에 포함되지 않습니다.</p>
      </Modal>}

      {dialog === 'preset' && <PresetManagerModal
        presets={data.presets}
        onChange={(updater) => setData((current) => ({ ...current, presets: updater(current.presets) }))}
        onApply={applyPreset}
        onSortSlots={sortSlotsByPreset}
        onOverwrite={overwritePreset}
        onSaveNew={saveCurrentPreset}
        onExport={exportPresets}
        onImport={() => presetInputRef.current?.click()}
        onClose={() => setDialog(null)}
      />}
      <input ref={presetInputRef} hidden type="file" accept="application/json" onChange={(event) => void importPresets(event.target.files?.[0])} />
    </div>
  );
}

function Inspector({ project, character, slot, preview, onUpdate, onUpdateProject, onChangeNumber, onReplace, onRemove, onCopy }: {
  project: Project;
  character: Character;
  slot: ImageSlot;
  preview?: string;
  onUpdate: (id: string, patch: Partial<ImageSlot>) => void;
  onUpdateProject: (updater: (project: Project) => Project) => void;
  onChangeNumber: (number: number) => void;
  onReplace: () => void;
  onRemove: () => void;
  onCopy: (text: string) => void;
}) {
  const situation = project.codeMode === 'shared' ? project.sharedSituations[slot.number] ?? slot.situation : slot.situation;
  const url = `${projectBaseUrl(project)}/${filenameFor(project, character, slot.number)}`;
  return <div className="inspector">
    <div className="inspector-preview">{preview ? <img src={preview} alt={situation} /> : <div>이미지 없음</div>}</div>
    <div className="panel-section">
      <div className="section-title">슬롯 정보 <span className={`status-badge ${STATUS[slot.status].tone}`}><i />{STATUS[slot.status].label}</span></div>
      <label>상황명<input value={situation} onChange={(event) => {
        if (project.codeMode === 'shared') onUpdateProject((current) => ({ ...current, sharedSituations: { ...current.sharedSituations, [slot.number]: event.target.value } }));
        else onUpdate(slot.id, { situation: event.target.value, status: slot.status === 'synced' ? 'modified' : slot.status });
      }} /></label>
      <div className="split-fields"><label>캐릭터 코드<input value={character.code} disabled /></label><label>숫자 코드<input key={slot.number} type="number" min="1" defaultValue={slot.number} onBlur={(event) => onChangeNumber(Math.max(1, Number(event.target.value)))} /></label></div>
      <label>최종 파일명<div className="copy-field"><span>{filenameFor(project, character, slot.number)}</span><button onClick={() => onCopy(filenameFor(project, character, slot.number))}>복사</button></div></label>
      <label>호스팅 URL<div className="copy-field multiline"><span>{url}</span><button onClick={() => onCopy(url)}>복사</button></div></label>
      <button className="button secondary full" onClick={() => onCopy(imageMarkdown(project, character, slot.number))}>마크다운 복사</button>
    </div>
    <div className="panel-section">
      <div className="section-title">이미지 정보</div>
      <dl><div><dt>원본</dt><dd>{formatBytes(slot.originalSize)}</dd></div><div><dt>변환 후</dt><dd>{formatBytes(slot.convertedSize)}</dd></div><div><dt>해상도</dt><dd>{slot.width ? `${slot.width} × ${slot.height}` : '—'}</dd></div><div><dt>포맷</dt><dd>{project.conversion.format.toUpperCase()}</dd></div></dl>
    </div>
    <div className="inspector-actions"><button className="button secondary" onClick={onReplace}>이미지 교체</button><button className="button danger-ghost" onClick={onRemove}>슬롯 삭제</button></div>
  </div>;
}

function PromptPanel({ project, prompt, onUpdate, onValidate, onCopy }: { project: Project; prompt: string; onUpdate: (updater: (project: Project) => Project) => void; onValidate: () => boolean; onCopy: (text: string) => void }) {
  const [completedPrompt, setCompletedPrompt] = useState('');
  const dirty = Boolean(completedPrompt && completedPrompt !== prompt);
  const outputPrompt = prompt;
  const completePrompt = () => {
    if (!onValidate()) return;
    setCompletedPrompt(prompt);
  };
  return <div className="prompt-panel">
    <div className="prompt-options">
      <label><input type="checkbox" checked={project.onlyUploaded} onChange={(event) => onUpdate((current) => ({ ...current, onlyUploaded: event.target.checked }))} /> 업로드 완료 코드만</label>
    </div>
    <button className="button primary prompt-complete" onClick={completePrompt}>✓ 프롬프트 생성 완료</button>
    <div className={`completion-state ${dirty ? 'dirty' : completedPrompt ? 'done' : ''}`}>
      {dirty ? '설정이 변경되었습니다. 완료 버튼을 다시 눌러 갱신하세요.' : completedPrompt ? '형식 검증 완료 · 복사 가능한 최종본' : '설정을 확인한 뒤 완료 버튼을 눌러 최종본을 만드세요.'}
    </div>
    <div className="prompt-stat"><span>{completedPrompt ? '최종 프롬프트' : '실시간 미리보기'}</span><strong>{outputPrompt.length.toLocaleString()}자</strong></div>
    <pre className="prompt-preview">{outputPrompt}</pre>
    <div className="prompt-actions">
      <button className="button secondary" onClick={() => downloadBlob(new Blob([outputPrompt], { type: 'text/plain;charset=utf-8' }), `${project.name}-prompt.txt`)}>TXT</button>
      <button className="button primary grow" onClick={() => onCopy(outputPrompt)}>전체 복사</button>
    </div>
    <button className="text-button" onClick={() => onCopy(generateCodeRules(project))}>코드 치환 규칙만 복사</button>
  </div>;
}

function PresetManagerModal({ presets, onChange, onApply, onSortSlots, onOverwrite, onSaveNew, onExport, onImport, onClose }: {
  presets: SlotPreset[];
  onChange: (updater: (presets: SlotPreset[]) => SlotPreset[]) => void;
  onApply: (preset: SlotPreset) => void;
  onSortSlots: (preset: SlotPreset) => void;
  onOverwrite: (id: string) => void;
  onSaveNew: () => void;
  onExport: () => void;
  onImport: () => void;
  onClose: () => void;
}) {
  const [editingId, setEditingId] = useState(presets[0]?.id ?? '');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulk, setBulk] = useState('');
  const [dragNumber, setDragNumber] = useState<number | null>(null);
  const preset = presets.find((item) => item.id === editingId) ?? presets[0];
  const updatePreset = (updater: (preset: SlotPreset) => SlotPreset) => preset && onChange((current) => current.map((item) => item.id === preset.id ? updater(item) : item));
  const movePreset = (id: string, direction: -1 | 1) => onChange((current) => {
    const next = [...current]; const index = next.findIndex((item) => item.id === id); const target = index + direction;
    if (index < 0 || target < 0 || target >= next.length) return current;
    [next[index], next[target]] = [next[target], next[index]]; return next;
  });
  const moveItem = (number: number, direction: -1 | 1) => updatePreset((current) => {
    const order = [...current.order]; const index = order.indexOf(number); const target = index + direction;
    if (index < 0 || target < 0 || target >= order.length) return current;
    [order[index], order[target]] = [order[target], order[index]]; return { ...current, order };
  });
  const moveItemTo = (number: number, targetNumber: number) => updatePreset((current) => {
    const order = current.order.filter((item) => item !== number); const target = order.indexOf(targetNumber);
    order.splice(target < 0 ? order.length : target, 0, number); return { ...current, order };
  });
  const removeNumbers = (numbers: Set<number>) => updatePreset((current) => ({
    ...current,
    order: current.order.filter((number) => !numbers.has(number)),
    situations: Object.fromEntries(Object.entries(current.situations).filter(([number]) => !numbers.has(Number(number)))),
  }));
  const addBulk = () => {
    if (!preset) return;
    const labels = bulk.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
    if (!labels.length) return;
    let nextNumber = Math.max(0, ...Object.keys(preset.situations).map(Number)) + 1;
    updatePreset((current) => {
      const situations = { ...current.situations }; const order = [...current.order];
      for (const label of labels) { while (nextNumber in situations) nextNumber += 1; situations[nextNumber] = label; order.push(nextNumber); nextNumber += 1; }
      return { ...current, situations, order };
    });
    setBulk('');
  };
  return <Modal title="프리셋 관리" onClose={onClose} wide>
    <div className="preset-manager">
      <aside className="preset-manager-list">
        <div className="preset-manager-title"><strong>프리셋</strong><button className="button ghost" onClick={onSaveNew}>＋ 새로 저장</button></div>
        {presets.map((item, index) => <div className={`preset-manager-row ${preset?.id === item.id ? 'active' : ''}`} key={item.id}>
          <button className="preset-open" onClick={() => { setEditingId(item.id); setSelected(new Set()); }}><strong>{item.name}</strong><small>{item.order.length}개</small></button>
          <button disabled={index === 0} onClick={() => movePreset(item.id, -1)}>↑</button><button disabled={index === presets.length - 1} onClick={() => movePreset(item.id, 1)}>↓</button>
          <button title="복제" onClick={() => onChange((current) => [...current, { ...item, id: uid(), name: `${item.name} 복사본`, situations: { ...item.situations }, order: [...item.order] }])}>⧉</button>
          <button title="삭제" onClick={() => { if (window.confirm(`“${item.name}” 프리셋을 삭제할까요?`)) { onChange((current) => current.filter((entry) => entry.id !== item.id)); if (editingId === item.id) setEditingId(''); } }}>×</button>
        </div>)}
        <div className="preset-io"><button onClick={onExport}>JSON 내보내기</button><button onClick={onImport}>JSON 가져오기</button></div>
      </aside>
      <section className="preset-editor">
        {preset ? <>
          <div className="preset-editor-head"><label>프리셋 이름<input value={preset.name} onChange={(event) => updatePreset((current) => ({ ...current, name: event.target.value }))} /></label><div><button className="button ghost" onClick={() => onSortSlots(preset)}>표시 순서만 적용</button><button className="button secondary" onClick={() => onOverwrite(preset.id)}>현재 슬롯으로 덮어쓰기</button><button className="button primary" onClick={() => onApply(preset)}>구성 적용</button></div></div>
          <p className="helper">행 순서는 화면 표시와 신규 슬롯 생성 순서입니다. 숫자 코드는 별도 값이며 순서 이동만으로 파일명이 바뀌지 않습니다.</p>
          <div className="preset-bulk"><textarea value={bulk} onChange={(event) => setBulk(event.target.value)} placeholder="쉼표 또는 줄바꿈으로 여러 키워드 추가" /><button className="button secondary" onClick={addBulk}>일괄 추가</button><button className="button danger-ghost" disabled={!selected.size} onClick={() => { removeNumbers(selected); setSelected(new Set()); }}>선택 삭제</button></div>
          <div className="preset-items">{preset.order.map((number, index) => <div key={number} draggable onDragStart={() => setDragNumber(number)} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (dragNumber !== null && dragNumber !== number) moveItemTo(dragNumber, number); setDragNumber(null); }}>
            <span className="drag-handle">⠿</span><input type="checkbox" checked={selected.has(number)} onChange={(event) => setSelected((current) => { const next = new Set(current); event.target.checked ? next.add(number) : next.delete(number); return next; })} />
            <label>번호<input type="number" min="1" value={number} onChange={(event) => { const nextNumber = Math.max(1, Number(event.target.value)); if (nextNumber === number || nextNumber in preset.situations) return; updatePreset((current) => ({ ...current, situations: { ...Object.fromEntries(Object.entries(current.situations).filter(([key]) => Number(key) !== number)), [nextNumber]: current.situations[number] }, order: current.order.map((item) => item === number ? nextNumber : item) })); }} /></label>
            <label>키워드<input value={preset.situations[number] ?? ''} onChange={(event) => updatePreset((current) => ({ ...current, situations: { ...current.situations, [number]: event.target.value } }))} /></label>
            <button disabled={index === 0} onClick={() => moveItem(number, -1)}>↑</button><button disabled={index === preset.order.length - 1} onClick={() => moveItem(number, 1)}>↓</button><button onClick={() => removeNumbers(new Set([number]))}>×</button>
          </div>)}</div>
        </> : <div className="remote-empty">왼쪽에서 프리셋을 선택하거나 현재 슬롯으로 새 프리셋을 저장하세요.</div>}
      </section>
    </div>
    <div className="modal-actions"><button className="button primary" onClick={onClose}>완료</button></div>
  </Modal>;
}

function RemoteManagerModal({ files, selected, busy, onToggle, onToggleAll, onRefresh, onDelete, onReplace, onRename, onSwap, onClose }: {
  files: RemoteImageFile[];
  selected: Set<string>;
  busy: boolean;
  onToggle: (path: string) => void;
  onToggleAll: () => void;
  onRefresh: () => void;
  onDelete: () => void;
  onReplace: (target: RemoteImageFile, file?: File) => void;
  onRename: (target: RemoteImageFile) => void;
  onSwap: () => void;
  onClose: () => void;
}) {
  return <Modal title="GitHub 원격 이미지 관리" onClose={onClose} wide>
    <div className="remote-manager-head">
      <div><strong>{files.length}개 원격 이미지</strong><small>삭제·교체·이름 변경은 최신 SHA 확인 후 Git 커밋으로 적용됩니다.</small></div>
      <div className="remote-manager-actions">
        <button className="button ghost" onClick={onRefresh} disabled={busy}>↻ 새로고침</button>
        <button className="button ghost" onClick={onSwap} disabled={busy || selected.size !== 2}>⇄ 2개 교환</button>
        <button className="button danger-ghost" onClick={onDelete} disabled={busy || !selected.size}>선택 {selected.size || ''}개 삭제</button>
      </div>
    </div>
    <label className="remote-select-all"><input type="checkbox" checked={files.length > 0 && selected.size === files.length} onChange={onToggleAll} /> 전체 선택</label>
    {files.length ? <div className="remote-grid">
      {files.map((file) => <article className={`remote-card ${selected.has(file.path) ? 'selected' : ''}`} key={file.path}>
        <div className="remote-thumb">
          {file.download_url ? <img src={`${file.download_url}${file.download_url.includes('?') ? '&' : '?'}v=${file.sha}`} alt={file.name} /> : <span>이미지</span>}
          <label><input type="checkbox" checked={selected.has(file.path)} onChange={() => onToggle(file.path)} /> 선택</label>
        </div>
        <div className="remote-info"><strong title={file.path}>{file.name}</strong><small>{file.path}</small>{file.size ? <small>{formatBytes(file.size)}</small> : null}</div>
        <div className="remote-card-actions">
          <label className="button ghost">교체<input hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { onReplace(file, event.target.files?.[0]); event.target.value = ''; }} /></label>
          <button className="button ghost" onClick={() => onRename(file)}>이름·코드</button>
        </div>
      </article>)}
    </div> : <div className="remote-empty">GitHub 경로에 업로드된 이미지가 없습니다.</div>}
    <div className="modal-actions"><button className="button primary" onClick={onClose}>완료</button></div>
  </Modal>;
}

function Modal({ title, children, onClose, wide = false }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
      <div className="modal-header"><h2>{title}</h2><button className="icon-button" onClick={onClose}>×</button></div>
      <div className="modal-body">{children}</div>
    </div>
  </div>;
}

function GitHubModal({ user, repositories, currentToken, busy, onConnect, onDisconnect, onCreate, onChoose, onClose }: {
  user: GitHubUser | null;
  repositories: GitHubRepository[];
  currentToken: string;
  busy: boolean;
  onConnect: (token: string, remember: boolean) => void;
  onDisconnect: () => void;
  onCreate: (name: string, isPrivate: boolean) => Promise<void>;
  onChoose: (repository: GitHubRepository) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(currentToken);
  const [remember, setRemember] = useState(Boolean(sessionStorage.getItem('crack-image-manager:github-token')));
  const [repositoryName, setRepositoryName] = useState('');
  const [privateRepository, setPrivateRepository] = useState(false);
  return <Modal title="GitHub 연결" onClose={onClose} wide>
    {user ? <>
      <div className="connected-user"><img src={user.avatarUrl} alt="" /><div><strong>{user.login}</strong><span>Fine-grained PAT 연결됨</span></div><button className="button danger-ghost" onClick={onDisconnect}>연결 해제</button></div>
      <h3 className="modal-subtitle">접근 가능한 레포지토리</h3>
      {!repositories.length && <p className="helper">접근 가능한 레포지토리가 없습니다. 아래에서 새 레포지토리를 만들 수 있습니다.</p>}
      <div className="repo-list">{repositories.map((repository) => <button key={repository.fullName} onClick={() => { onChoose(repository); onClose(); }}><span>{repository.private ? '▣' : '□'}</span><strong>{repository.fullName}</strong><small>{repository.permissions?.push === false ? '읽기 전용' : repository.defaultBranch}</small></button>)}</div>
      <h3 className="modal-subtitle repo-create-title">새 레포지토리 만들기</h3>
      <div className="repo-create-row">
        <label>이름<input value={repositoryName} onChange={(event) => setRepositoryName(event.target.value.replace(/\s+/g, '-'))} placeholder="character-images" /></label>
        <label className="check-row"><input type="checkbox" checked={privateRepository} onChange={(event) => setPrivateRepository(event.target.checked)} /> 비공개</label>
        <button className="button primary" disabled={busy || !repositoryName.trim()} onClick={() => void onCreate(repositoryName, privateRepository)}>{busy ? '생성 중…' : '생성 및 연결'}</button>
      </div>
    </> : <>
      <p className="helper">Fine-grained PAT에는 업로드할 레포지토리의 Contents 읽기/쓰기 권한이 필요합니다. 토큰은 커밋이나 백업에 포함되지 않습니다.</p>
      <label className="token-field">Personal Access Token<input type="password" value={value} onChange={(event) => setValue(event.target.value)} placeholder="github_pat_…" autoComplete="off" /></label>
      <label className="check-row"><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} /> 이 탭을 닫을 때까지 세션에 저장</label>
      <div className="modal-actions"><button className="button secondary" onClick={onClose}>취소</button><button className="button primary" disabled={busy || !value.trim()} onClick={() => onConnect(value, remember)}>{busy ? '권한 확인 중…' : '연결 및 권한 확인'}</button></div>
    </>}
  </Modal>;
}

function SettingsModal({ project, character, repositories, data, onUpdate, onUpdateCharacter, onTheme, onClose, onImportRemote, onDuplicateProject, onDuplicateCharacter, onDeleteProject, onDeleteCharacter }: {
  project: Project;
  character: Character;
  repositories: GitHubRepository[];
  data: AppData;
  onUpdate: (updater: (project: Project) => Project) => void;
  onUpdateCharacter: (updater: (character: Character) => Character) => void;
  onTheme: (theme: AppData['theme']) => void;
  onClose: () => void;
  onImportRemote: () => void;
  onDuplicateProject: () => void;
  onDuplicateCharacter: () => void;
  onDeleteProject: () => void;
  onDeleteCharacter: () => void;
}) {
  return <Modal title="프로젝트 설정" onClose={onClose} wide>
    <div className="settings-columns">
      <section><h3>기본 설정</h3><div className="form-grid">
        <label className="full">프로젝트 이름<input value={project.name} onChange={(event) => onUpdate((current) => ({ ...current, name: event.target.value }))} /></label>
        <label>코드 모드<select value={project.codeMode} onChange={(event) => onUpdate((current) => ({ ...current, codeMode: event.target.value as Project['codeMode'] }))}><option value="shared">공통 코드</option><option value="individual">개별 코드</option></select></label>
        <label>파일명 규칙<input value={project.filenameRule} onChange={(event) => onUpdate((current) => ({ ...current, filenameRule: event.target.value }))} /></label>
        <label>테마<select value={data.theme} onChange={(event) => onTheme(event.target.value as AppData['theme'])}><option value="system">시스템 설정</option><option value="light">라이트</option><option value="dark">다크</option></select></label>
      </div></section>
      <section><h3>이미지 변환</h3><div className="form-grid">
        <label>출력 포맷<select value={project.conversion.format} onChange={(event) => onUpdate((current) => ({ ...current, conversion: { ...current.conversion, format: event.target.value as Project['conversion']['format'] } }))}><option value="jpeg">JPEG</option><option value="png">PNG</option><option value="webp">WEBP</option></select></label>
        <label>품질 {Math.round(project.conversion.quality * 100)}%<input type="range" min="0.4" max="1" step="0.01" value={project.conversion.quality} onChange={(event) => onUpdate((current) => ({ ...current, conversion: { ...current.conversion, quality: Number(event.target.value) } }))} /></label>
        <label>최대 가로<input type="number" min="64" value={project.conversion.maxWidth} onChange={(event) => onUpdate((current) => ({ ...current, conversion: { ...current.conversion, maxWidth: Number(event.target.value) } }))} /></label>
        <label>최대 세로<input type="number" min="64" value={project.conversion.maxHeight} onChange={(event) => onUpdate((current) => ({ ...current, conversion: { ...current.conversion, maxHeight: Number(event.target.value) } }))} /></label>
        <label className="check-row full"><input type="checkbox" checked={project.conversion.keepOriginalSize} onChange={(event) => onUpdate((current) => ({ ...current, conversion: { ...current.conversion, keepOriginalSize: event.target.checked } }))} /> 원본 해상도 유지</label>
      </div></section>
      <section className="full-column"><h3>현재 캐릭터</h3><div className="form-grid three">
        <label>캐릭터 이름<input value={character.name} onChange={(event) => onUpdateCharacter((current) => ({ ...current, name: event.target.value }))} /></label>
        <label>캐릭터 코드<input value={character.code} maxLength={8} onChange={(event) => onUpdateCharacter((current) => ({ ...current, code: event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') }))} /></label>
        <div className="character-settings-actions"><button className="button ghost" onClick={onDuplicateCharacter}>캐릭터 복제</button><button className="button danger-ghost" onClick={onDeleteCharacter}>캐릭터 삭제</button></div>
      </div></section>
      <section className="full-column"><h3>GitHub 및 URL</h3><div className="form-grid three">
        <label>레포지토리<select value={`${project.repository.owner}/${project.repository.repo}`} onChange={(event) => { const repository = repositories.find((item) => item.fullName === event.target.value); if (repository) onUpdate((current) => ({ ...current, repository: { ...current.repository, owner: repository.owner, repo: repository.name, branch: repository.defaultBranch, private: repository.private } })); }}><option value="/">직접 입력</option>{repositories.map((item) => <option key={item.fullName}>{item.fullName}</option>)}</select></label>
        <label>소유자<input value={project.repository.owner} onChange={(event) => onUpdate((current) => ({ ...current, repository: { ...current.repository, owner: event.target.value } }))} /></label>
        <label>레포지토리<input value={project.repository.repo} onChange={(event) => onUpdate((current) => ({ ...current, repository: { ...current.repository, repo: event.target.value } }))} /></label>
        <label>브랜치<input value={project.repository.branch} onChange={(event) => onUpdate((current) => ({ ...current, repository: { ...current.repository, branch: event.target.value } }))} /></label>
        <label>이미지 폴더<input value={project.repository.path} onChange={(event) => onUpdate((current) => ({ ...current, repository: { ...current.repository, path: event.target.value } }))} placeholder="images/character" /></label>
        <label>URL 방식<select value={project.urlMode} onChange={(event) => onUpdate((current) => ({ ...current, urlMode: event.target.value as Project['urlMode'] }))}><option value="raw">GitHub Raw</option><option value="pages">GitHub Pages</option><option value="custom">사용자 도메인</option></select></label>
        {project.urlMode === 'custom' && <label className="full">사용자 기본 URL<input value={project.customBaseUrl} onChange={(event) => onUpdate((current) => ({ ...current, customBaseUrl: event.target.value }))} placeholder="https://example.com/images" /></label>}
        <div className="generated-url full"><span>생성될 기본 경로</span><code>{projectBaseUrl(project) || '레포지토리 정보를 입력하세요'}</code></div>
        {project.repository.private && <p className="warning-note full">비공개 레포지토리의 Raw URL은 외부 캐릭터챗에서 접근할 수 없습니다.</p>}
      </div></section>
    </div>
    <div className="modal-actions split"><div><button className="button ghost" onClick={onDuplicateProject}>프로젝트 복제</button><button className="button danger-ghost" onClick={onDeleteProject}>프로젝트 삭제</button><button className="button ghost" onClick={onImportRemote}>원격 이미지 불러오기</button></div><button className="button primary" onClick={onClose}>설정 저장</button></div>
  </Modal>;
}

function KeywordLibraryView({ library, project, activeCharacterId, onUpdate, onAddSlots, onClose, onFlash }: {
  library: KeywordLibrary;
  project: Project;
  activeCharacterId: string;
  onUpdate: (updater: (library: KeywordLibrary) => KeywordLibrary) => void;
  onAddSlots: (keywordIds: string[], characterIds: string[]) => void;
  onClose: () => void;
  onFlash: (message: string, tone?: 'ok' | 'error') => void;
}) {
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<'library' | 'frequency' | 'recent' | 'name'>('library');
  const [selected, setSelected] = useState<string[]>([]);
  const [targets, setTargets] = useState<string[]>([activeCharacterId]);
  const [draggedKeyword, setDraggedKeyword] = useState('');
  const [activeKeywordPresetId, setActiveKeywordPresetId] = useState('');
  const importRef = useRef<HTMLInputElement>(null);
  const categories = [...library.categories].sort((a, b) => a.order - b.order);
  const categoryOrder = new Map(categories.map((category, index) => [category.id, index]));
  const keywordOrder = new Map(library.keywords.map((keyword, index) => [keyword.id, index]));
  const query = search.trim().toLocaleLowerCase('ko');
  const registeredLabels = new Set(
    project.characters
      .filter((character) => targets.includes(character.id))
      .flatMap((character) => character.slots.map((slot) => slot.situation)),
  );
  const visibleKeywords = library.keywords
    .filter((keyword) => {
      if (filter === 'favorites' && !keyword.favorite) return false;
      if (filter === 'recent' && !keyword.lastUsedAt) return false;
      if (!['all', 'favorites', 'recent'].includes(filter) && keyword.categoryId !== filter) return false;
      return !query || keyword.label.toLocaleLowerCase('ko').includes(query) || keyword.aliases.some((alias) => alias.toLocaleLowerCase('ko').includes(query));
    })
    .sort((a, b) => {
      if (sort === 'frequency') return b.useCount - a.useCount || a.label.localeCompare(b.label, 'ko');
      if (sort === 'recent') return (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '') || a.label.localeCompare(b.label, 'ko');
      if (sort === 'name') return a.label.localeCompare(b.label, 'ko');
      return (categoryOrder.get(a.categoryId) ?? 999) - (categoryOrder.get(b.categoryId) ?? 999) || (keywordOrder.get(a.id) ?? 0) - (keywordOrder.get(b.id) ?? 0);
    });

  const toggleKeyword = (id: string) => setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  const toggleFavorite = (id: string) => onUpdate((current) => ({
    ...current,
    keywords: current.keywords.map((keyword) => keyword.id === id ? { ...keyword, favorite: !keyword.favorite } : keyword),
  }));

  const addCategory = () => {
    const name = window.prompt('새 카테고리 이름을 입력하세요.');
    if (!name?.trim()) return;
    if (library.categories.some((category) => category.name === name.trim())) return onFlash('같은 이름의 카테고리가 있습니다.', 'error');
    const id = `category-${uid()}`;
    onUpdate((current) => ({ ...current, categories: [...current.categories, { id, name: name.trim(), order: current.categories.length }] }));
    setFilter(id);
  };

  const renameCategory = (id: string) => {
    const category = library.categories.find((item) => item.id === id);
    if (!category) return;
    const name = window.prompt('카테고리 이름을 수정하세요.', category.name);
    if (!name?.trim()) return;
    onUpdate((current) => ({ ...current, categories: current.categories.map((item) => item.id === id ? { ...item, name: name.trim() } : item) }));
  };

  const deleteCategory = (id: string) => {
    const category = library.categories.find((item) => item.id === id);
    const count = library.keywords.filter((keyword) => keyword.categoryId === id).length;
    if (!category || !window.confirm(`“${category.name}” 카테고리와 키워드 ${count}개를 삭제할까요? 기존 이미지 슬롯에는 영향을 주지 않습니다.`)) return;
    onUpdate((current) => ({
      ...current,
      categories: current.categories.filter((item) => item.id !== id).map((item, order) => ({ ...item, order })),
      keywords: current.keywords.filter((keyword) => keyword.categoryId !== id),
      presets: current.presets.map((preset) => ({ ...preset, keywordIds: preset.keywordIds.filter((keywordId) => !current.keywords.some((keyword) => keyword.id === keywordId && keyword.categoryId === id)) })),
    }));
    setSelected((current) => current.filter((keywordId) => !library.keywords.some((keyword) => keyword.id === keywordId && keyword.categoryId === id)));
    setFilter('all');
  };

  const moveCategory = (id: string, direction: -1 | 1) => {
    const ordered = [...categories];
    const index = ordered.findIndex((item) => item.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ordered.length) return;
    [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
    onUpdate((current) => ({ ...current, categories: ordered.map((item, order) => ({ ...item, order })) }));
  };

  const moveKeyword = (id: string, direction: -1 | 1) => onUpdate((current) => {
    const keyword = current.keywords.find((item) => item.id === id);
    if (!keyword) return current;
    const categoryIds = current.keywords.filter((item) => item.categoryId === keyword.categoryId).map((item) => item.id);
    const index = categoryIds.indexOf(id); const targetId = categoryIds[index + direction];
    if (!targetId) return current;
    const next = [...current.keywords]; const from = next.findIndex((item) => item.id === id); const to = next.findIndex((item) => item.id === targetId);
    [next[from], next[to]] = [next[to], next[from]]; return { ...current, keywords: next };
  });

  const moveKeywordsToCategory = (categoryId: string) => {
    if (!selected.length) return;
    const ids = new Set(selected);
    onUpdate((current) => ({ ...current, keywords: current.keywords.map((keyword) => ids.has(keyword.id) ? { ...keyword, categoryId } : keyword) }));
    onFlash(`${selected.length}개 키워드를 다른 카테고리로 이동했습니다.`);
  };

  const reorderKeyword = (sourceId: string, targetId: string) => onUpdate((current) => {
    const next = [...current.keywords]; const from = next.findIndex((item) => item.id === sourceId); const to = next.findIndex((item) => item.id === targetId);
    if (from < 0 || to < 0) return current;
    const [source] = next.splice(from, 1); const moved = { ...source, categoryId: next[to > from ? to - 1 : to].categoryId }; next.splice(to, 0, moved);
    return { ...current, keywords: next };
  });

  const addKeywords = () => {
    const categoryId = !['all', 'favorites', 'recent'].includes(filter) ? filter : categories[0]?.id;
    if (!categoryId) return onFlash('먼저 카테고리를 추가하세요.', 'error');
    const raw = window.prompt('키워드를 쉼표 또는 줄바꿈으로 입력하세요.');
    if (!raw?.trim()) return;
    const labels = Array.from(new Set(raw.split(/[,\n]/).map((item) => item.trim()).filter(Boolean)));
    const existing = new Set(library.keywords.map((keyword) => keyword.label.toLocaleLowerCase('ko')));
    const added = labels.filter((label) => !existing.has(label.toLocaleLowerCase('ko')));
    const duplicates = labels.length - added.length;
    onUpdate((current) => ({
      ...current,
      keywords: [...current.keywords, ...added.map((label) => ({ id: `keyword-${uid()}`, categoryId, label, aliases: [], favorite: false, useCount: 0, isDefault: false }))],
    }));
    onFlash(`${added.length}개 키워드를 추가했습니다.${duplicates ? ` 중복 ${duplicates}개는 제외했습니다.` : ''}`);
  };

  const editKeyword = () => {
    if (selected.length !== 1) return onFlash('편집할 키워드 하나만 선택하세요.', 'error');
    const target = library.keywords.find((keyword) => keyword.id === selected[0]);
    if (!target) return;
    const label = window.prompt('키워드 이름을 수정하세요.', target.label);
    if (!label?.trim()) return;
    if (library.keywords.some((keyword) => keyword.id !== target.id && keyword.label.toLocaleLowerCase('ko') === label.trim().toLocaleLowerCase('ko'))) return onFlash('같은 키워드가 이미 있습니다.', 'error');
    const aliasesRaw = window.prompt('검색용 유사어를 쉼표로 입력하세요. 유사어는 슬롯으로 생성되지 않습니다.', target.aliases.join(', '));
    const aliases = Array.from(new Set((aliasesRaw ?? '').split(',').map((item) => item.trim()).filter(Boolean)));
    onUpdate((current) => ({ ...current, keywords: current.keywords.map((keyword) => keyword.id === target.id ? { ...keyword, label: label.trim(), aliases } : keyword) }));
  };

  const deleteKeywords = () => {
    if (!selected.length || !window.confirm(`선택한 키워드 ${selected.length}개를 삭제할까요? 기존 이미지 슬롯에는 영향을 주지 않습니다.`)) return;
    const ids = new Set(selected);
    onUpdate((current) => ({
      ...current,
      keywords: current.keywords.filter((keyword) => !ids.has(keyword.id)),
      presets: current.presets.map((preset) => ({ ...preset, keywordIds: preset.keywordIds.filter((id) => !ids.has(id)) })),
    }));
    setSelected([]);
  };

  const savePreset = () => {
    if (!selected.length) return onFlash('프리셋으로 저장할 키워드를 선택하세요.', 'error');
    const name = window.prompt('키워드 조합 프리셋 이름을 입력하세요.');
    if (!name?.trim()) return;
    const preset: KeywordPreset = { id: `keyword-preset-${uid()}`, name: name.trim(), keywordIds: [...selected] };
    onUpdate((current) => ({ ...current, presets: [...current.presets, preset] }));
    onFlash('키워드 조합을 프리셋으로 저장했습니다.');
  };

  const updateActiveKeywordPreset = () => {
    if (!activeKeywordPresetId || !selected.length) return onFlash('프리셋과 키워드를 선택하세요.', 'error');
    onUpdate((current) => ({ ...current, presets: current.presets.map((preset) => preset.id === activeKeywordPresetId ? { ...preset, keywordIds: [...selected] } : preset) }));
    onFlash('선택한 순서로 키워드 프리셋을 덮어썼습니다.');
  };

  const exportLibrary = () => downloadBlob(
    new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), library }, null, 2)], { type: 'application/json' }),
    'crack-keyword-library.json',
  );

  const importLibrary = async (file?: File) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const candidate = (parsed && typeof parsed === 'object' && 'library' in parsed
        ? (parsed as { library?: unknown }).library
        : parsed) as Partial<KeywordLibrary> | undefined;
      if (!candidate || candidate.version !== 1 || !Array.isArray(candidate.categories) || !Array.isArray(candidate.keywords)) throw new Error('올바른 키워드 라이브러리 JSON이 아닙니다.');
      const ids = new Set<string>();
      for (const keyword of candidate.keywords) {
        if (!keyword.id || !keyword.label || ids.has(keyword.id)) throw new Error('중복되거나 잘못된 키워드 ID가 있습니다.');
        ids.add(keyword.id);
      }
      const normalized: KeywordLibrary = { ...(candidate as KeywordLibrary), initialized: true, presets: candidate.presets ?? [] };
      onUpdate(() => normalized);
      setSelected([]);
      setFilter('all');
      onFlash(`${candidate.keywords.length}개 키워드 라이브러리를 가져왔습니다.`);
    } catch (error) {
      onFlash(error instanceof Error ? error.message : 'JSON 가져오기에 실패했습니다.', 'error');
    }
  };

  const restoreDefaults = () => {
    if (!window.confirm('사용자 수정 내용을 지우고 기본 키워드 라이브러리로 복원할까요? 기존 이미지 슬롯은 변경되지 않습니다.')) return;
    onUpdate(() => createDefaultKeywordLibrary());
    setSelected([]);
    setFilter('all');
    onFlash('기본 키워드 라이브러리를 복원했습니다.');
  };

  const addSelectedSlots = () => {
    if (!selected.length || !targets.length) return onFlash('키워드와 대상 캐릭터를 선택하세요.', 'error');
    const labels = selected.map((id) => library.keywords.find((keyword) => keyword.id === id)?.label).filter(Boolean) as string[];
    const duplicateCount = project.characters
      .filter((character) => targets.includes(character.id))
      .reduce((sum, character) => sum + labels.filter((label) => character.slots.some((slot) => slot.situation === label)).length, 0);
    if (duplicateCount && !window.confirm(`이미 등록된 키워드 슬롯이 ${duplicateCount}개 있습니다. 중복 슬롯도 추가할까요?`)) return;
    onAddSlots(selected, targets);
    setSelected([]);
  };

  const moveSelection = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= selected.length) return;
    setSelected((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  return <section className="library-workspace">
    <header className="library-header">
      <div><div className="eyebrow">전역 도구</div><h1>이미지 키워드 라이브러리</h1></div>
      <div className="header-actions"><button className="button ghost" onClick={restoreDefaults}>기본 복원</button><button className="button secondary" onClick={exportLibrary}>JSON 내보내기</button><button className="button secondary" onClick={() => importRef.current?.click()}>JSON 가져오기</button><button className="button primary" onClick={onClose}>프로젝트로 돌아가기</button></div>
      <input ref={importRef} hidden type="file" accept="application/json" onChange={(event) => void importLibrary(event.target.files?.[0])} />
    </header>
    <div className="library-layout">
      <aside className="library-filters">
        <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}><span>⌗</span>전체 키워드<small>{library.keywords.length}</small></button>
        <button className={filter === 'favorites' ? 'active' : ''} onClick={() => setFilter('favorites')}><span>★</span>즐겨찾기<small>{library.keywords.filter((item) => item.favorite).length}</small></button>
        <button className={filter === 'recent' ? 'active' : ''} onClick={() => setFilter('recent')}><span>◷</span>최근 사용<small>{library.keywords.filter((item) => item.lastUsedAt).length}</small></button>
        <div className="library-filter-heading"><span>카테고리</span><button onClick={addCategory}>＋</button></div>
        <div className="category-list">{categories.map((category, index) => <div className={`category-row ${filter === category.id ? 'active' : ''}`} key={category.id}>
          <button className="category-main" onClick={() => setFilter(category.id)}><span>{category.name}</span><small>{library.keywords.filter((keyword) => keyword.categoryId === category.id).length}</small></button>
          <div className="category-actions"><button disabled={index === 0} onClick={() => moveCategory(category.id, -1)}>↑</button><button disabled={index === categories.length - 1} onClick={() => moveCategory(category.id, 1)}>↓</button><button onClick={() => renameCategory(category.id)}>✎</button><button onClick={() => deleteCategory(category.id)}>×</button></div>
        </div>)}</div>
        {library.presets.length > 0 && <><div className="library-filter-heading"><span>키워드 프리셋</span></div><div className="keyword-presets">{library.presets.map((preset, index) => <div className={activeKeywordPresetId === preset.id ? 'active' : ''} key={preset.id}>
          <button onClick={() => { setActiveKeywordPresetId(preset.id); setSelected(preset.keywordIds.filter((id) => library.keywords.some((keyword) => keyword.id === id))); }}>{preset.name}<small>{preset.keywordIds.length}</small></button>
          <span className="keyword-preset-actions"><button disabled={index === 0} onClick={() => onUpdate((current) => { const presets = [...current.presets]; [presets[index - 1], presets[index]] = [presets[index], presets[index - 1]]; return { ...current, presets }; })}>↑</button><button disabled={index === library.presets.length - 1} onClick={() => onUpdate((current) => { const presets = [...current.presets]; [presets[index + 1], presets[index]] = [presets[index], presets[index + 1]]; return { ...current, presets }; })}>↓</button><button onClick={() => { const name = window.prompt('프리셋 이름을 수정하세요.', preset.name); if (name?.trim()) onUpdate((current) => ({ ...current, presets: current.presets.map((item) => item.id === preset.id ? { ...item, name: name.trim() } : item) })); }}>✎</button><button onClick={() => onUpdate((current) => ({ ...current, presets: [...current.presets, { ...preset, id: `keyword-preset-${uid()}`, name: `${preset.name} 복사본`, keywordIds: [...preset.keywordIds] }] }))}>⧉</button><button onClick={() => onUpdate((current) => ({ ...current, presets: current.presets.filter((item) => item.id !== preset.id) }))}>×</button></span>
        </div>)}</div></>}
      </aside>

      <main className="keyword-browser">
        <div className="keyword-toolbar">
          <label className="library-search"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="키워드 또는 유사어 검색" /></label>
          <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}><option value="library">라이브러리 순서</option><option value="frequency">사용 빈도순</option><option value="recent">최근 사용순</option><option value="name">가나다순</option></select>
          <button className="button secondary" onClick={addKeywords}>＋ 키워드 추가</button>
          <button className="button ghost" onClick={editKeyword}>편집·유사어</button>
          <button className="button ghost" disabled={selected.length !== 1} onClick={() => moveKeyword(selected[0], -1)}>↑ 순서</button>
          <button className="button ghost" disabled={selected.length !== 1} onClick={() => moveKeyword(selected[0], 1)}>↓ 순서</button>
          <select value="" disabled={!selected.length} onChange={(event) => moveKeywordsToCategory(event.target.value)}><option value="">카테고리 이동</option>{categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select>
          <button className="button danger-ghost" onClick={deleteKeywords}>삭제</button>
        </div>
        <div className="keyword-summary"><strong>{visibleKeywords.length.toLocaleString()}개</strong><span>선택 {selected.length}개</span><span>등록됨 표시는 선택한 대상 캐릭터 기준입니다.</span></div>
        <div className="keyword-groups">
          {categories.filter((category) => ['all', 'favorites', 'recent'].includes(filter) || category.id === filter).map((category) => {
            const items = visibleKeywords.filter((keyword) => keyword.categoryId === category.id);
            if (!items.length) return null;
            return <section key={category.id}><h2>{category.name}<small>{items.length}</small></h2><div className="keyword-chips">{items.map((keyword) => <div draggable onDragStart={() => setDraggedKeyword(keyword.id)} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (draggedKeyword && draggedKeyword !== keyword.id) reorderKeyword(draggedKeyword, keyword.id); setDraggedKeyword(''); }} className={`keyword-chip ${selected.includes(keyword.id) ? 'selected' : ''} ${registeredLabels.has(keyword.label) ? 'registered' : ''}`} key={keyword.id}>
              <button className="favorite-toggle" title="즐겨찾기" onClick={() => toggleFavorite(keyword.id)}>{keyword.favorite ? '★' : '☆'}</button>
              <button className="keyword-label" onClick={() => toggleKeyword(keyword.id)}>{keyword.label}{registeredLabels.has(keyword.label) && <i>✓</i>}</button>
              {keyword.useCount > 0 && <small>{keyword.useCount}</small>}
            </div>)}</div></section>;
          })}
          {!visibleKeywords.length && <div className="keyword-empty">조건에 맞는 키워드가 없습니다.</div>}
        </div>
      </main>

      <aside className="keyword-selection">
        <div className="selection-heading"><div><strong>선택한 키워드</strong><span>{selected.length}개</span></div>{selected.length > 0 && <button onClick={() => setSelected([])}>전체 해제</button>}</div>
        <div className="selected-keywords">{selected.map((id, index) => {
          const keyword = library.keywords.find((item) => item.id === id);
          if (!keyword) return null;
          return <div key={id}><span>{index + 1}</span><strong>{keyword.label}</strong><button disabled={index === 0} onClick={() => moveSelection(index, -1)}>↑</button><button disabled={index === selected.length - 1} onClick={() => moveSelection(index, 1)}>↓</button><button onClick={() => toggleKeyword(id)}>×</button></div>;
        })}{!selected.length && <p>중앙에서 키워드를 선택하면 순서대로 표시됩니다.</p>}</div>
        <div className="target-characters"><strong>대상 캐릭터</strong>{project.characters.map((character) => <label key={character.id}><input type="checkbox" checked={targets.includes(character.id)} onChange={(event) => setTargets((current) => event.target.checked ? [...current, character.id] : current.filter((id) => id !== character.id))} /><span className="code-avatar">{character.code}</span><span>{character.name}</span><small>{character.slots.length}개</small></label>)}</div>
        <div className="selection-actions"><button className="button ghost" disabled={!activeKeywordPresetId || !selected.length} onClick={updateActiveKeywordPreset}>선택 프리셋 덮어쓰기</button><button className="button secondary" onClick={savePreset}>다른 이름으로 프리셋 저장</button><button className="button primary" disabled={!selected.length || !targets.length} onClick={addSelectedSlots}>이미지 슬롯 일괄 추가</button></div>
      </aside>
    </div>
  </section>;
}

