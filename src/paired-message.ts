import { basename } from 'node:path';
import { projectAgentName } from './config/project-name.js';
import type { IntercomEnvelopeV2 } from './domain/envelope.js';
import { replyCode } from './domain/reply-code.js';

function headerField(value: string | undefined) {
  if (!value || /[\p{C}\p{Zl}\p{Zp}·[\]\\/]|\breply\s+[a-f0-9]{12}/iu.test(value)) {
    return undefined;
  }
  return [...value.trim()].slice(0, 48).join('') || undefined;
}

export async function formatPairedMessage(
  envelope: IntercomEnvelopeV2,
  cwd: string | undefined,
  projectOverride: string | undefined,
): Promise<string> {
  const threadProject = cwd ? basename(cwd) || 'root' : undefined;
  const project = projectOverride?.trim() || threadProject || envelope.sender.project.name;
  const label =
    envelope.sender.label ??
    (cwd && project === threadProject ? await projectAgentName(cwd) : undefined);
  const author = [headerField(label), `проект ${headerField(project) ?? 'не указан'}`]
    .filter(Boolean)
    .join(' · ');
  return `[Intercom · ${author} · reply ${replyCode(envelope.messageId)}]\n${envelope.content.text}`;
}
