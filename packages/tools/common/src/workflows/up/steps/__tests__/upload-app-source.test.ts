import { describe, expect, it, vi } from 'vitest';

import type { WorkloadTarget } from '../../../../external/fabric/index.js';
import type { StaticHostingService } from '../../../../services/static-hosting/index.js';
import {
  describeAppSourceUploadWarning,
  uploadAppSource,
} from '../upload-app-source.js';

const target: WorkloadTarget = {
  itemId: 'i1',
  itemEndpoint: 'https://api/i1',
  baasEndpoint: 'https://baas/i1',
  authorizationHeader: 'Bearer t',
};

function fakeStaticHosting(
  overrides: Partial<StaticHostingService> = {}
): StaticHostingService {
  return {
    validateFolder: vi.fn(),
    runBuild: vi.fn(),
    packageFolder: vi.fn(),
    deploy: vi.fn(),
    persistHostingUrl: vi.fn(),
    persistAssetAccess: vi.fn(),
    ...overrides,
  };
}

describe('uploadAppSource', () => {
  it('skips when the host cannot store source', async () => {
    const outcome = await uploadAppSource(
      { target, projectRoot: '/p', deploymentId: 'd1' },
      { staticHosting: fakeStaticHosting() }
    );
    expect(outcome).toEqual({ status: 'skipped', reason: 'disabled' });
  });

  it('folds a host rejection into a failed outcome', async () => {
    const staticHosting = fakeStaticHosting({
      uploadSource: vi.fn().mockRejectedValue(new Error('network down')),
    });
    const outcome = await uploadAppSource(
      { target, projectRoot: '/p', deploymentId: 'd1' },
      { staticHosting }
    );
    expect(outcome).toEqual({ status: 'failed', message: 'network down' });
  });
});

describe('describeAppSourceUploadWarning', () => {
  it('warns on failure and on an oversized archive', () => {
    expect(
      describeAppSourceUploadWarning({ status: 'failed', message: 'boom' })
    ).toMatch(/could not be stored: boom/);
    expect(
      describeAppSourceUploadWarning({
        status: 'skipped',
        reason: 'too-large',
        sizeBytes: 150 * 1024 * 1024,
        limitBytes: 100 * 1024 * 1024,
      })
    ).toMatch(/150\.0 MB, over the 100\.0 MB limit/);
  });

  it('stays quiet when stored, opted out or not enabled', () => {
    expect(
      describeAppSourceUploadWarning({
        status: 'uploaded',
        fileCount: 1,
        sizeBytes: 1,
      })
    ).toBeUndefined();
    expect(
      describeAppSourceUploadWarning({ status: 'skipped', reason: 'disabled' })
    ).toBeUndefined();
    expect(
      describeAppSourceUploadWarning({
        status: 'skipped',
        reason: 'not-enabled',
      })
    ).toBeUndefined();
  });
});
