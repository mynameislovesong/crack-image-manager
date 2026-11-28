import type { GitHubRepository, GitHubUser, RepositorySettings } from '../types';
import { normalizePath } from './utils';

interface UploadFile {
  path: string;
  blob: Blob;
  expectedSha?: string;
}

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
    let files: Array<{ name: string; path: string; sha: string; download_url: string | null; type: string }>;
    try {
      files = await this.request<Array<{ name: string; path: string; sha: string; download_url: string | null; type: string }>>(`${repoPath}/contents/${encodedPath}?ref=${encodeURIComponent(settings.branch)}`);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return [];
      throw error;
    }
    return files.filter((file) => file.type === 'file' && /\.(png|jpe?g|webp)$/i.test(file.name));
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

