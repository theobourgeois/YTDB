"use client";

import { useAsync, type AsyncState } from "@/hooks/use-async";
import { api } from "@/lib/api";
import type { RepoRead } from "@/lib/migrations/types";

/** The last read of each folder, shown while the next one is in flight. */
const lastRead = new Map<string, RepoRead>();

/**
 * The migrations folder, read fresh from disk every time the page needs it:
 * switching branches changes what is in the folder, and the list has to say so
 * without being told. The previous read is shown meanwhile, so moving between
 * the list and a migration does not wait on every worktree again — `loading`
 * stays true until the fresh read lands, which keeps the run buttons off.
 * `checkout` reads the same folder out of another worktree of the repository.
 */
export function useRepo(root: string | null, checkout: string | null): AsyncState<RepoRead | null> {
  const key = `repo:${root ?? ""}:${checkout ?? ""}`;
  const state = useAsync<RepoRead | null>(key, async (signal) => {
    if (!root) return null;
    const read = await api.repo(root, checkout, signal);
    lastRead.set(key, read);
    return read;
  });
  if (!state.loading || !root) return state;
  return { ...state, data: lastRead.get(key) ?? state.data };
}
