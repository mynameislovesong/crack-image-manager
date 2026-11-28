import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositorySettings } from '../types';
import { GitHubClient } from './github';

const settings: RepositorySettings = { owner: 'creator', repo: 'images', branch: 'main', path: 'cast' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});
const imageBlob = (content: string) => ({
  arrayBuffer: async () => new TextEncoder().encode(content).buffer,
}) as Blob;

afterEach(() => vi.unstubAllGlobals());

describe('빈 GitHub 레포지토리', () => {
  it('조회할 때 오류 대신 이미지 0개를 반환한다', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ message: 'Git Repository is empty.' }, 409));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new GitHubClient('token').listImages(settings)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Contents API로 첫 이미지를 만든 뒤 나머지를 Git Data API로 업로드한다', async () => {
    const responses = [
      json({ message: 'Git Repository is empty.' }, 409),
      json({ commit: { sha: 'initial-commit' } }, 201),
      json({ object: { sha: 'initial-commit' } }),
      json({ tree: { sha: 'initial-tree' } }),
      json({ sha: 'second-blob' }, 201),
      json({ sha: 'batch-tree' }, 201),
      json({ sha: 'batch-commit' }, 201),
      new Response(null, { status: 204 }),
    ];
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(responses.shift()!));
    vi.stubGlobal('fetch', fetchMock);
    const client = new GitHubClient('token');

    await expect(client.uploadFilesAtomic(settings, [
      { path: 'A1.webp', blob: imageBlob('first') },
      { path: 'A2.webp', blob: imageBlob('second') },
    ], 'Upload images')).resolves.toBe('batch-commit');

    const firstUpload = fetchMock.mock.calls[1];
    expect(String(firstUpload[0])).toContain('/contents/cast/A1.webp');
    expect(firstUpload[1]?.method).toBe('PUT');
    expect(JSON.parse(String(firstUpload[1]?.body))).toMatchObject({ message: 'Upload images (initialize repository)' });
    expect(JSON.parse(String(firstUpload[1]?.body))).not.toHaveProperty('branch');
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });
});

describe('GitHub 레포지토리 생성', () => {
  it('auto_init 옵션으로 즉시 사용 가능한 레포지토리를 만든다', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({
      full_name: 'creator/new-images',
      name: 'new-images',
      private: false,
      default_branch: 'main',
      owner: { login: 'creator' },
      permissions: { push: true },
    }, 201));
    vi.stubGlobal('fetch', fetchMock);

    await new GitHubClient('token').createRepository('new-images', false);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      name: 'new-images',
      private: false,
      auto_init: true,
    });
  });
});

describe('GitHub 오류 구분과 기존 업로드 회귀', () => {
  it('네트워크, 권한, 브랜치 오류를 서로 다른 메시지로 구분한다', async () => {
    const networkFetch = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('fetch', networkFetch);
    await expect(new GitHubClient('token').getUser()).rejects.toThrow('네트워크 상태');

    const permissionFetch = vi.fn().mockResolvedValue(json({ message: 'Resource not accessible' }, 403));
    vi.stubGlobal('fetch', permissionFetch);
    await expect(new GitHubClient('token').getUser()).rejects.toThrow('권한 또는 API 한도');

    const branchFetch = vi.fn().mockResolvedValue(json({ message: 'Not Found' }, 404));
    vi.stubGlobal('fetch', branchFetch);
    await expect(new GitHubClient('token').listImages(settings)).rejects.toThrow('브랜치를 찾을 수 없습니다');
  });

  it('커밋이 있는 기존 레포지토리는 Git Data API 일괄 업로드를 유지한다', async () => {
    const responses = [
      json({ object: { sha: 'base-commit' } }),
      json({ tree: { sha: 'base-tree' } }),
      json({ sha: 'image-blob' }, 201),
      json({ sha: 'next-tree' }, 201),
      json({ sha: 'next-commit' }, 201),
      new Response(null, { status: 204 }),
    ];
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(responses.shift()!));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new GitHubClient('token').uploadFilesAtomic(settings, [
      { path: 'A1.webp', blob: imageBlob('existing repository') },
    ], 'Update image')).resolves.toBe('next-commit');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/contents/'))).toBe(false);
  });
});

describe('원격 이미지 변경', () => {
  it('삭제 전에 최신 파일 SHA를 확인하고 null 트리 항목으로 커밋한다', async () => {
    const responses = [
      json({ object: { sha: 'head' } }),
      json({ tree: { sha: 'tree' } }),
      json({ sha: 'latest', path: 'cast/A1.webp' }),
      json({ sha: 'next-tree' }, 201),
      json({ sha: 'next-commit' }, 201),
      new Response(null, { status: 204 }),
    ];
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(responses.shift()!));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new GitHubClient('token').deleteFilesAtomic(settings, [{ path: 'cast/A1.webp', sha: 'latest' }], 'Delete image')).resolves.toBe('next-commit');
    expect(String(fetchMock.mock.calls[2][0])).toContain('/contents/cast/A1.webp');
    const treeBody = JSON.parse(String(fetchMock.mock.calls[3][1]?.body));
    expect(treeBody.tree).toEqual([{ path: 'cast/A1.webp', mode: '100644', type: 'blob', sha: null }]);
  });

  it('교환 시 두 경로의 최신 SHA를 확인한 뒤 blob SHA를 맞바꾼다', async () => {
    const responses = [
      json({ object: { sha: 'head' } }), json({ tree: { sha: 'tree' } }),
      json({ sha: 'sha-a' }), json({ sha: 'sha-b' }),
      json({ sha: 'next-tree' }, 201), json({ sha: 'next-commit' }, 201), new Response(null, { status: 204 }),
    ];
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(responses.shift()!));
    vi.stubGlobal('fetch', fetchMock);
    await new GitHubClient('token').swapFiles(settings, { path: 'cast/A1.webp', sha: 'sha-a' }, { path: 'cast/A2.webp', sha: 'sha-b' }, 'Swap images');
    const treeBody = JSON.parse(String(fetchMock.mock.calls[4][1]?.body));
    expect(treeBody.tree).toEqual([
      { path: 'cast/A1.webp', mode: '100644', type: 'blob', sha: 'sha-b' },
      { path: 'cast/A2.webp', mode: '100644', type: 'blob', sha: 'sha-a' },
    ]);
  });

  it('교체 대상 SHA가 달라지면 충돌로 중단한다', async () => {
    const responses = [json({ object: { sha: 'head' } }), json({ tree: { sha: 'tree' } }), json({ sha: 'changed' })];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(responses.shift()!)));
    await expect(new GitHubClient('token').replaceFile(settings, { path: 'cast/A1.webp', sha: 'old', blob: imageBlob('new') }, 'Replace image')).rejects.toThrow('새로고침');
  });
});

