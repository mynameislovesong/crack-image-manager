import type { GitHubRepository, GitHubUser, RepositorySettings } from '../types';
import { normalizePath } from './utils';

interface UploadFile {
  path: string;
  blob: Blob;
  expectedSha?: string;
}

const API = 'https://api.github.com';

export class GitHubClient {
  constructor(private readonly token: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...init?.headers,
      },
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { message?: string };
      if (response.status === 401) throw new Error('토큰이 만료되었거나 올바르지 않습니다.');
      if (response.status === 403) throw new Error(`GitHub 권한 또는 API 한도를 확인하세요. ${data.message ?? ''}`);
      throw new Error(data.message || `GitHub 요청 실패 (${response.status})`);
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

  async listImages(settings: RepositorySettings) {
    const path = normalizePath(settings.path);
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const files = await this.request<Array<{ name: string; path: string; sha: string; download_url: string | null; type: string }>>(
      `/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(settings.branch)}`,
    );
    return files.filter((file) => file.type === 'file' && /\.(png|jpe?g|webp)$/i.test(file.name));
  }

  async uploadFilesAtomic(settings: RepositorySettings, files: UploadFile[], message: string) {
    const repoPath = `/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}`;
    const ref = await this.request<{ object: { sha: string } }>(`${repoPath}/git/ref/heads/${encodeURIComponent(settings.branch)}`);
    const baseCommit = await this.request<{ tree: { sha: string } }>(`${repoPath}/git/commits/${ref.object.sha}`);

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
      body: JSON.stringify({ message, tree: tree.sha, parents: [ref.object.sha] }),
    });
    await this.request(`${repoPath}/git/refs/heads/${encodeURIComponent(settings.branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
    return commit.sha;
  }
}

