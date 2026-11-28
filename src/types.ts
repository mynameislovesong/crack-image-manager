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
  onlyUploaded: boolean;
}

export interface AppData {
  version: 1;
  projects: Project[];
  activeProjectId: string;
  activeCharacterId: string;
  presets: SlotPreset[];
  keywordLibrary: KeywordLibrary;
  theme: 'light' | 'dark' | 'system';
}

export interface SlotPreset {
  id: string;
  name: string;
  situations: Record<number, string>;
  order: number[];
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


