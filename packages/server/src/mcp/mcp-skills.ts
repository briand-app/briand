import { createHash } from 'node:crypto';
import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import { MemoryMcpError } from './server/types.js';

export const MCP_SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
export const BRIAND_SKILL_URI = 'skill://briand/SKILL.md';

export interface McpSkillResourceManifestEntry {
  uri: string;
  digest: string;
  size: number;
}

export interface McpSkillEntry {
  uri: string;
  frontmatter: {
    name: string;
    description: string;
  };
  resources: McpSkillResourceManifestEntry[];
}

function parseSkillFrontmatter(markdown: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  let name = 'briand';
  let description = 'Use Briand personal memory, Enbox profile, and structured collections.';
  if (match?.[1]) {
    for (const rawLine of match[1].split(/\r?\n/)) {
      const colon = rawLine.indexOf(':');
      if (colon <= 0) continue;
      const key = rawLine.slice(0, colon).trim();
      const val = rawLine.slice(colon + 1).trim();
      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
    }
  }
  return { name, description };
}

function buildBriandSkillEntry(): McpSkillEntry {
  const bytes = Buffer.from(BRIAND_AGENT_SKILL_MD, 'utf8');
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return {
    uri: BRIAND_SKILL_URI,
    frontmatter: parseSkillFrontmatter(BRIAND_AGENT_SKILL_MD),
    resources: [
      {
        uri: BRIAND_SKILL_URI,
        digest,
        size: bytes.byteLength,
      },
    ],
  };
}

export function listMcpSkills(): { skills: McpSkillEntry[] } {
  return { skills: [buildBriandSkillEntry()] };
}

export function getMcpSkill(uri: string): { skill: McpSkillEntry } {
  const trimmed = uri.trim();
  if (trimmed !== BRIAND_SKILL_URI) {
    throw new MemoryMcpError(`Skill "${trimmed}" not found.`, 404, 'SKILL_NOT_FOUND');
  }
  return { skill: buildBriandSkillEntry() };
}

export function readMcpSkillResource(uri: string): {
  contents: Array<{ uri: string; mimeType: string; text: string }>;
} {
  const trimmed = uri.trim();
  if (trimmed !== BRIAND_SKILL_URI) {
    throw new MemoryMcpError(`Resource "${trimmed}" not found.`, 404, 'RESOURCE_NOT_FOUND');
  }
  return {
    contents: [
      {
        uri: BRIAND_SKILL_URI,
        mimeType: 'text/markdown',
        text: BRIAND_AGENT_SKILL_MD,
      },
    ],
  };
}
