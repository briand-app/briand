import { Plug } from 'lucide-react';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import {
  presetKindForConnector,
  VERIFIED_ORIGIN_TO_KIND,
  type ConnectorIconKind,
  type QuickConnectPreset,
} from './connector-helpers';
import claude from './icons/claude-color.svg';
import cursor from './icons/cursor.svg';
import gemini from './icons/gemini-color.svg';
import grok from './icons/grok.svg';
import chatgpt from './icons/openai.svg';
import opencode from './icons/opencode.svg';
import vscode from './icons/vscode.svg';

export { presetKindForConnector, VERIFIED_ORIGIN_TO_KIND };
export type SetupTarget = QuickConnectPreset | ConnectorRegistrationEntry;

const icons: Record<ConnectorIconKind, string> = { claude, chatgpt, gemini, grok, cursor, opencode, vscode };

/** Only first-party presets and known verified origins get brand marks.
 * A tool can choose its own display name. Never fetch an icon from it. */
export function ToolIcon({ tool }: { tool: SetupTarget }) {
  const preset = !('entryId' in tool);
  const kind = preset ? tool.kind : VERIFIED_ORIGIN_TO_KIND.get(tool.verifiedOrigin ?? '');
  const editors = preset && kind === 'cursor';
  return (
    <span className={editors ? 'tool-icon tool-editors' : 'tool-icon'} aria-hidden="true">
      {kind ? <img src={icons[kind]} alt="" /> : <Plug size={20} />}
      {editors && <img src={vscode} alt="" />}
    </span>
  );
}
