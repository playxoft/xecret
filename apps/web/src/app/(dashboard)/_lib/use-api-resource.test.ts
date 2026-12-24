import { describe, expect, it } from 'vitest';

import { resourceAfterFailure } from './use-api-resource';
import type { ResourceState } from './use-api-resource';

/**
 * What a failed read does to a resource already on screen.
 *
 * A read somebody asked for (the first, a retry, a `reload`) reports its
 * failure in place of the data. A background `refresh` (the re-read the
 * environment page makes after its settings change) keeps the data: the page
 * draws its secret table only while the project reads, and a failure there
 * swapped the table, and every value staged in it, for a retry state.
 */

const PATH = '/api/orgs/acme/projects/api';
const ON_SCREEN: ResourceState<{ name: string }> = {
  path: PATH,
  data: { name: 'api' },
  error: null,
};

describe('resourceAfterFailure', () => {
  it('reports the failure of a read somebody asked for, in place of the data', () => {
    const cause = new Error('offline');
    expect(resourceAfterFailure(ON_SCREEN, PATH, cause, false)).toEqual({
      path: PATH,
      data: null,
      error: cause,
    });
  });

  it('keeps the data on screen when a background refresh fails, and marks it stale', () => {
    const next = resourceAfterFailure(ON_SCREEN, PATH, new Error('offline'), true);
    // The same data, so nothing that reads it unmounts, and no error to swap
    // the page for a retry state: but marked, for the page to say so.
    expect(next.data).toBe(ON_SCREEN.data);
    expect(next.error).toBeNull();
    expect(next.stale).toBe(true);
  });

  it('still reports a background failure when there is nothing on screen to keep', () => {
    const cause = new Error('offline');
    const nothing: ResourceState<{ name: string }> = { path: null, data: null, error: null };
    expect(resourceAfterFailure(nothing, PATH, cause, true).error).toBe(cause);
    // Nor another address's data, which describes something else.
    expect(resourceAfterFailure(ON_SCREEN, `${PATH}-elsewhere`, cause, true).data).toBeNull();
  });
});
