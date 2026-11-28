export type SyncStatus =
  | 'local'
  | 'synced'
  | 'modified'
  | 'uploading'
  | 'failed'
  | 'remote-changed'
  | 'pending-delete';

export type CodeMode = 'shared' | 'individual';
export type UrlMode = 'raw' | 'pages' | 'custom';
export type OutputFormat = 'jpeg' | 'png' | 'webp';

export interface ConversionSettings {
  format: OutputFormat;
  quality: number;
  maxWidth: number;
  maxHeight: number;
  keepOriginalSize: boolean;
}

export interface ImageSlot {
  id: string;
  number: number;
  situation: string;
  originalName?: string;
  originalBlobId?: string;
  convertedBlobId?: string;
  width?: number;
  height?: number;
  originalSize?: number;
  convertedSize?: number;
  convertedFormat?: OutputFormat;
  remoteSha?: string;
  remotePath?: string;
  remoteUpdatedAt?: string;
  status: SyncStatus;
}

export interface Character {
  id: string;
  name: string;
  code: string;
  slots: ImageSlot[];
}

export interface RepositorySettings {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  private?: boolean;
}

export interface Project {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  lastSyncAt?: string;
  repository: RepositorySettings;
  urlMode: UrlMode;
  customBaseUrl: string;
  filenameRule: string;
  conversion: ConversionSettings;
  codeMode: CodeMode;
  characters: Character[];
  sharedSituations: Record<number, string>;
  promptTemplate: string;
  promptFormat: 'url-template' | 'legacy';
  compactPrompt: boolean;
  onlyUploaded: boolean;
}

export interface AppData {
  version: 1;
  projects: Project[];
  activeProjectId: string;
  activeCharacterId: string;
  presets: Array<{ id: string; name: string; situations: Record<number, string> }>;
  keywordLibrary: KeywordLibrary;
  theme: 'light' | 'dark' | 'system';
}

export interface KeywordCategory {
  id: string;
  name: string;
  order: number;
}

export interface KeywordItem {
  id: string;
  categoryId: string;
  label: string;
  aliases: string[];
  favorite: boolean;
  useCount: number;
  lastUsedAt?: string;
  isDefault: boolean;
}

export interface KeywordPreset {
  id: string;
  name: string;
  keywordIds: string[];
}

export interface KeywordLibrary {
  version: 1;
  initialized: true;
  categories: KeywordCategory[];
  keywords: KeywordItem[];
  presets: KeywordPreset[];
}

export interface GitHubUser {
  login: string;
  avatarUrl: string;
}

export interface GitHubRepository {
  fullName: string;
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
  permissions?: { push?: boolean };
}

export const DEFAULT_SITUATIONS: Record<number, string> = {
  1: '기본',
  2: '기쁨',
  3: '슬픔',
  4: '화남',
};

export const DEFAULT_PROMPT_TEMPLATE = `#이미지 출력
## 내부 이미지
-사용 금지
## 외부이미지 출력
-캐릭터 대사 위에 반드시 하나씩 출력
-지정된 코드외의 임의의코드 사용금지
-외부 이미지 출력 규칙
이미지 출력 형식: ![](이미지URL)
이미지 기본 경로: {{baseUrl}}
이미지 파일명 규칙: {{filenameRule}}

# 코드 치환 규칙
{{codeRules}}`;

