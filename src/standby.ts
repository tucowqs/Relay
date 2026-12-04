/**
 * Who can take over if the host leaves. Each friend's Relay app checks in every few seconds, keeps a copy of the
 * server's data, and says whether it is able to host. The longest-waiting able app is first in line.
 */
const FRESH_MS = 30_000;

export function createStandby() {
  const apps = new Map<string, { at: number; canHost: boolean }>(); // by participant name, in order of arrival

  function seen(name: string, canHost: boolean, now: number): void {
    apps.set(name, { at: now, canHost }); // an existing name keeps its place
  }

  /** Names in the order they would take over. */
  const successors = (now: number): string[] =>
    [...apps].filter(([, a]) => a.canHost && now - a.at < FRESH_MS).map(([name]) => name);

  const remove = (name: string) => void apps.delete(name);

  return { seen, successors, remove };
}
export type Standby = ReturnType<typeof createStandby>;
