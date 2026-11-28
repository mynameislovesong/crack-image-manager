import type { GitHubRepository, GitHubUser, RepositorySettings } from '../types';
import { normalizePath } from './utils';

interface UploadFile {
  path: string;
  blob: Blob;
  expectedSha?: string;
}

export interface RemoteImageFile {
  name: string;
  path: string;
  sha: string;
  download_url: string | null;
  type: string;
  size?: number;
}

type RemoteChange =
  | { kind: 'write'; path: string; blob?: Blob; sha?: string; expectedSha?: string; mustNotExist?: boolean }
  | { kind: 'delete'; path: string; expectedSha?: string };

const API = 'https://api.github.com';

export type GitHubErrorKind = 'auth' | 'permission' | 'network' | 'branch' | 'empty' | 'conflict' | 'api';

export class GitHubApiError extends Error {
  constructor(public readonly kind: GitHubErrorKind, message: string, public readonly status?: number) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

export class GitHubClient {
  constructor(private readonly token: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${API}${path}`, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...init?.headers,
        },
      });
    } catch {
      throw new GitHubApiError('network', 'GitHub에 연결할 수 없습니다. 네트워크 상태를 확인하세요.');
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { message?: string };
      const message = data.message ?? '';
      if (response.status === 401) throw new GitHubApiError('auth', '토큰이 만료되었거나 올바르지 않습니다.', response.status);
      if (response.status === 403) throw new GitHubApiError('permission', `GitHub 권한 또는 API 한도를 확인하세요. ${message}`, response.status);
      if ((response.status === 409 || response.status === 404) && /repository is empty|git repository is empty/i.test(message)) {
        throw new GitHubApiError('empty', '최초 커밋이 없는 빈 레포지토리입니다.', response.status);
      }
      if (response.status === 409) throw new GitHubApiError('conflict', `GitHub 원격 변경 충돌이 발생했습니다. ${message}`, response.status);
      throw new GitHubApiError('api', message || `GitHub 요청 실패 (${response.status})`, response.status);
    }
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
  }

  async getUser(): Promise<GitHubUser> {
    const user = await this.request<{ login: string; avatar_url: string }>('/user');
    return { login: user.login, avatarUrl: user.avatar_url };
  }

  async listRepositories(): Promise<GitHubRepository[]> {
    const repositories = await this.request<Array<{
      full_name: string;
      name: string;
      private: boolean;
      default_branch: string;
      owner: { login: string };
      permissions?: { push?: boolean };
    }>>('/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member');
    return repositories.map((repository) => ({
      fullName: repository.full_name,
      owner: repository.owner.login,
      name: repository.name,
      private: repository.private,
      defaultBranch: repository.default_branch,
      permissions: repository.permissions,
    }));
  }

  async createRepository(name: string, isPrivate: boolean): Promise<GitHubRepository> {
    const repository = await this.request<{
      full_name: string;
      name: string;
      private: boolean;
      default_branch: string;
      owner: { login: string };
      permissions?: { push?: boolean };
    }>('/user/repos', {
      method: 'POST',
      body: JSON.stringify({ name, private: isPrivate, auto_init: true }),
    });
    return {
      fullName: repository.full_name,
      owner: repository.owner.login,
      name: repository.name,
      private: repository.private,
      defaultBranch: repository.default_branch,
      permissions: repository.permissions,
    };
  }

  private repositoryPath(settings: RepositorySettings) {
    return `/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}`;
  }

  private async getBranchHead(repoPath: string, branch: string): Promise<string | null> {
    try {
      const ref = await this.request<{ object: { sha: string } }>(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`);
      return ref.object.sha;
    } catch (error) {
      if (error instanceof GitHubApiError && error.kind === 'empty') return null;
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new GitHubApiError('branch', `“${branch}” 브랜치를 찾을 수 없습니다. 레포지토리의 기본 브랜치를 확인하세요.`, 404);
      }
      throw error;
    }
  }

  async listImages(settings: RepositorySettings) {
    const repoPath = this.repositoryPath(settings);
    const head = await this.getBranchHead(repoPath, settings.branch);
    if (!head) return [];
    const path = normalizePath(settings.path);
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    let files: RemoteImageFile[];
    try {
      files = await this.request<RemoteImageFile[]>(`${repoPath}/contents/${encodedPath}?ref=${encodeURIComponent(settings.branch)}`);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return [];
      throw error;
    }
    return files.filter((file) => file.type === 'file' && /\.(png|jpe?g|webp)$/i.test(file.name));
  }

  private async latestFile(repoPath: string, branch: string, path: string) {
    return this.request<{ sha: string; path: string }>(`${repoPath}/contents/${normalizePath(path).split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch)}`);
  }

  private async applyChangesAtomic(settings: RepositorySettings, changes: RemoteChange[], message: string) {
    if (!changes.length) throw new Error('적용할 원격 변경 사항이 없습니다.');
    const repoPath = this.repositoryPath(settings);
    const head = await this.getBranchHead(repoPath, settings.branch);
    if (!head) throw new GitHubApiError('empty', '삭제하거나 교체할 원격 이미지가 없습니다.');
    const baseCommit = await this.request<{ tree: { sha: string } }>(`${repoPath}/git/commits/${head}`);
    const verified = new Map<string, string>();
    for (const change of changes) {
      if (change.kind === 'write' && change.mustNotExist) {
        try {
          await this.latestFile(repoPath, settings.branch, change.path);
          throw new GitHubApiError('conflict', `${change.path} 파일이 이미 존재합니다. 목록을 새로고침하세요.`, 409);
        } catch (error) {
          if (!(error instanceof GitHubApiError) || error.status !== 404) throw error;
        }
      }
      if (!change.expectedSha) continue;
      const current = await this.latestFile(repoPath, settings.branch, change.path);
      if (current.sha !== change.expectedSha) {
        throw new GitHubApiError('conflict', `${change.path} 파일이 원격에서 변경되었습니다. 목록을 새로고침한 뒤 다시 시도하세요.`, 409);
      }
      verified.set(change.path, current.sha);
    }
    const treeItems = await Promise.all(changes.map(async (change) => {
      const path = normalizePath(change.path);
      if (change.kind === 'delete') return { path, mode: '100644', type: 'blob', sha: null };
      let sha = change.sha;
      if (change.blob) {
        const bytes = new Uint8Array(await change.blob.arrayBuffer());
        let binary = '';
        for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        sha = (await this.request<{ sha: string }>(`${repoPath}/git/blobs`, {
          method: 'POST',
          body: JSON.stringify({ content: btoa(binary), encoding: 'base64' }),
        })).sha;
      }
      if (!sha) sha = verified.get(change.path);
      if (!sha) throw new Error(`${path}에 기록할 이미지 데이터를 찾을 수 없습니다.`);
      return { path, mode: '100644', type: 'blob', sha };
    }));
    const tree = await this.request<{ sha: string }>(`${repoPath}/git/trees`, {
      method: 'POST',
      body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: treeItems }),
    });
    const commit = await this.request<{ sha: string }>(`${repoPath}/git/commits`, {
      method: 'POST',
      body: JSON.stringify({ message, tree: tree.sha, parents: [head] }),
    });
    await this.request(`${repoPath}/git/refs/heads/${encodeURIComponent(settings.branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
    return commit.sha;
  }

  async deleteFilesAtomic(settings: RepositorySettings, files: Array<{ path: string; sha: string }>, message: string) {
    return this.applyChangesAtomic(settings, files.map((file) => ({ kind: 'delete', path: file.path, expectedSha: file.sha })), message);
  }

  async replaceFile(settings: RepositorySettings, file: { path: string; sha: string; blob: Blob }, message: string) {
    return this.applyChangesAtomic(settings, [{ kind: 'write', path: file.path, blob: file.blob, expectedSha: file.sha }], message);
  }

  async renameFile(settings: RepositorySettings, file: { path: string; sha: string; nextPath: string }, message: string) {
    return this.renameFiles(settings, [file], message);
  }

  async renameFiles(settings: RepositorySettings, files: Array<{ path: string; sha: string; nextPath: string }>, message: string) {
    return this.applyChangesAtomic(settings, [
      ...files.map((file) => ({ kind: 'write' as const, path: file.nextPath, sha: file.sha, mustNotExist: true })),
      ...files.map((file) => ({ kind: 'delete' as const, path: file.path, expectedSha: file.sha })),
    ], message);
  }

  async swapFiles(settings: RepositorySettings, first: { path: string; sha: string }, second: { path: string; sha: string }, message: string) {
    return this.applyChangesAtomic(settings, [
      { kind: 'write', path: first.path, sha: second.sha, expectedSha: first.sha },
      { kind: 'write', path: second.path, sha: first.sha, expectedSha: second.sha },
    ], message);
  }

  async uploadFilesAtomic(settings: RepositorySettings, files: UploadFile[], message: string): Promise<string> {
    if (!files.length) throw new Error('업로드할 이미지가 없습니다.');
    const repoPath = this.repositoryPath(settings);
    const head = await this.getBranchHead(repoPath, settings.branch);
    if (!head) {
      const [first, ...remaining] = files;
      const bytes = new Uint8Array(await first.blob.arrayBuffer());
      let binary = '';
      for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      const fullPath = [normalizePath(settings.path), normalizePath(first.path)].filter(Boolean).join('/');
      const initialized = await this.request<{ commit: { sha: string } }>(`${repoPath}/contents/${fullPath.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'PUT',
        body: JSON.stringify({ message: `${message} (initialize repository)`, content: btoa(binary) }),
      });
      return remaining.length ? this.uploadFilesAtomic(settings, remaining, message) : initialized.commit.sha;
    }
    const baseCommit = await this.request<{ tree: { sha: string } }>(`${repoPath}/git/commits/${head}`);

    for (const file of files.filter((item) => item.expectedSha)) {
      const fullPath = [normalizePath(settings.path), normalizePath(file.path)].filter(Boolean).join('/');
      const current = await this.request<{ sha: string }>(`${repoPath}/contents/${fullPath}?ref=${encodeURIComponent(settings.branch)}`);
      if (current.sha !== file.expectedSha) throw new Error(`${file.path} 파일이 원격에서 변경되었습니다. 새로고침 후 다시 시도하세요.`);
    }

    const treeItems = await Promise.all(files.map(async (file) => {
      const bytes = new Uint8Array(await file.blob.arrayBuffer());
      let binary = '';
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      }
      const created = await this.request<{ sha: string }>(`${repoPath}/git/blobs`, {
        method: 'POST',
        body: JSON.stringify({ content: btoa(binary), encoding: 'base64' }),
      });
      return {
        path: [normalizePath(settings.path), normalizePath(file.path)].filter(Boolean).join('/'),
        mode: '100644',
        type: 'blob',
        sha: created.sha,
      };
    }));
    const tree = await this.request<{ sha: string }>(`${repoPath}/git/trees`, {
      method: 'POST',
      body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: treeItems }),
    });
    const commit = await this.request<{ sha: string }>(`${repoPath}/git/commits`, {
      method: 'POST',
      body: JSON.stringify({ message, tree: tree.sha, parents: [head] }),
    });
    await this.request(`${repoPath}/git/refs/heads/${encodeURIComponent(settings.branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
    return commit.sha;
  }
}

