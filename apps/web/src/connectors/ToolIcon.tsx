import { Plug } from 'lucide-react';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import type { QuickConnectPreset } from './connector-helpers';
import claude from './icons/claude-color.svg';
import cursor from './icons/cursor.svg';
import gemini from './icons/gemini-color.svg';
import grok from './icons/grok.svg';
import chatgpt from './icons/openai.svg';
import opencode from './icons/opencode.svg';
import vscode from './icons/vscode.svg';

export type SetupTarget = QuickConnectPreset | ConnectorRegistrationEntry;

const icons = { claude, chatgpt, gemini, grok, cursor, opencode, vscode };
const origins = new Map<string, keyof typeof icons>([
  ['https://claude.ai', 'claude'],
  ['https://chatgpt.com', 'chatgpt'],
  ['https://gemini.google.com', 'gemini'],
  ['https://grok.com', 'grok'],
  ['https://cursor.com', 'cursor'],
  ['https://opencode.ai', 'opencode'],
  ['https://vscode.dev', 'vscode'],
]);

/** Only first-party presets and known verified origins get brand marks.
 * A tool can choose its own display name. Never fetch an icon from it. */
export function ToolIcon({ tool }: { tool: SetupTarget }) {
  const preset = !('entryId' in tool);
  const kind = preset ? tool.kind : origins.get(tool.verifiedOrigin ?? '');
  const editors = preset && kind === 'cursor';
  return (
    <span className={editors ? 'tool-icon tool-editors' : 'tool-icon'} aria-hidden="true">
      {kind ? <img src={icons[kind]} alt="" /> : <Plug size={20} />}
      {editors && <img src={vscode} alt="" />}
    </span>
  );
}
