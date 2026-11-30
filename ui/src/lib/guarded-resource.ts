import { createComputed, createResource, createSignal, type Accessor, type Resource, type ResourceFetcherInfo } from "solid-js";

/**
 * Wraps a fetcher so a failure becomes an error message and an empty result instead of a throw.
 * Only the latest call may set the message; `invalidate` drops it and silences pending calls.
 */
export function guardFetcher<S, T>(
  fetcher: (source: S, info: ResourceFetcherInfo<T | undefined>) => Promise<T>,
  setError: (message: string | undefined) => void,
) {
  let latest = 0;
  const invalidate = () => {
    latest += 1;
    setError(undefined);
  };
  const load = async (source: S, info: ResourceFetcherInfo<T | undefined>): Promise<T | undefined> => {
    invalidate();
    const call = latest;
    try {
      return await fetcher(source, info);
    } catch (failure) {
      if (call === latest) setError(String(failure));
      return undefined;
    }
  };
  return Object.assign(load, { invalidate });
}

/**
 * A resource that never enters Solid's error state. Reading a failed resource throws and the app
 * has no error boundary, so the message is returned as `error` for the view to show.
 */
export function createGuardedResource<S, T>(
  source: () => S | false | null | undefined,
  fetcher: (source: S, info: ResourceFetcherInfo<T | undefined>) => Promise<T>,
): [Resource<T | undefined>, { refetch: () => unknown; error: Accessor<string | undefined> }] {
  const [error, setError] = createSignal<string>();
  const load = guardFetcher(fetcher, setError);
  // A disabled source starts no fetch, so nothing else would clear the old message.
  createComputed(() => {
    const next = source();
    if (next === false || next === null || next === undefined) load.invalidate();
  });
  const [data, { refetch }] = createResource<T | undefined, S>(source, load);
  return [data, { refetch, error }];
}
