import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getSourceBinding,
  parseSourceBinding,
  putSourceBinding,
  SourceRevisionConflictError,
} from '../source-api.js';

const endpoint = {
  itemEndpoint: 'https://api/item/',
  authorizationHeader: 'Bearer t',
  itemId: 'item-1',
};

describe('parseSourceBinding', () => {
  it('reads the GitHub mirror under the service key gitHub', () => {
    expect(
      parseSourceBinding({
        provider: 'github',
        revision: 3,
        gitHub: { owner: 'o', repo: 'r', branch: 'dev', dirty: false },
      })
    ).toMatchObject({
      provider: 'github',
      revision: 3,
      github: { owner: 'o', repo: 'r', branch: 'dev', dirty: false },
    });
  });

  it('reads sourceAvailable only when it is a boolean', () => {
    expect(
      parseSourceBinding({
        provider: 'onelake',
        revision: 4,
        sourceAvailable: false,
      }).sourceAvailable
    ).toBe(false);
    expect(
      parseSourceBinding({ provider: 'onelake', revision: 4 })
    ).not.toHaveProperty('sourceAvailable');
  });
});

describe('getSourceBinding', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('falls back to the deploy status for sourceAvailable', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ provider: 'onelake', revision: 4 }))
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ sourceAvailable: false }))
      );
    vi.stubGlobal('fetch', fetchMock);

    const binding = await getSourceBinding(endpoint);

    expect(binding).toMatchObject({ revision: 4, sourceAvailable: false });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api/item/__private/webapp/deploy/status'
    );
  });

  it('leaves sourceAvailable unknown when the status cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ provider: 'onelake', revision: 4 }))
        )
        .mockResolvedValueOnce(new Response('nope', { status: 403 }))
    );

    const binding = await getSourceBinding(endpoint);

    expect(binding).not.toHaveProperty('sourceAvailable');
  });
});

describe('putSourceBinding', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the precondition as a header and a query fallback', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ provider: 'onelake', revision: 6 }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const binding = await putSourceBinding(
      endpoint,
      { provider: 'onelake' },
      5
    );

    expect(binding).toMatchObject({ provider: 'onelake', revision: 6 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api/item/__private/source/binding?ifMatch=5'
    );
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      'If-Match': '"5"',
    });
  });

  it('turns a 412 into a revision conflict with header details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('{"error":{"code":"SourceConflict"}}', {
          status: 412,
          headers: { 'X-Rayfin-Source-Revision': '9' },
        })
      )
    );

    const error = await putSourceBinding(
      endpoint,
      { provider: 'onelake' },
      5
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SourceRevisionConflictError);
    expect((error as SourceRevisionConflictError).details).toEqual({
      currentRevision: 9,
    });
  });
});
