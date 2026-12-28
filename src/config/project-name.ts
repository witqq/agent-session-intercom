import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// The optional inventory is local to the user. Never load a file supplied by a thread.
export async function projectAgentName(cwd: string): Promise<string | undefined> {
  if (!isAbsolute(cwd)) return undefined;
  const inventory = join(homedir(), 'WebstormProjects', 'PROJECT-NAME-INVENTORY.md');
  const table = await readFile(inventory, 'utf8').catch(() => undefined);
  if (!table) return undefined;
  const root = await realpath(cwd).catch(() => cwd);
  let name: string | undefined;
  for (const row of table.split(/\r?\n/)) {
    const match = /^\|\s*`([^`]+)`\s*\|([^|]*)\|/.exec(row);
    if (!match || match[1] !== root) continue;
    if (name !== undefined) return undefined;
    name = match[2]?.trim();
  }
  return name;
}
