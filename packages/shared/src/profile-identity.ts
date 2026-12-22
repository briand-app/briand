export interface McpProfileLink {
  title: string;
  url: string;
  icon?: string;
  sortOrder?: number;
}

export interface McpConnectedProfile {
  ownerDid: string;
  exists: boolean;
  displayName?: string;
  bio?: string;
  tagline?: string;
  location?: string;
  website?: string;
  pronouns?: string;
  links?: McpProfileLink[];
  isPlaceholderDisplayName: boolean;
  updatedAt?: string;
}

const GENERIC_PLACEHOLDER_NAMES = new Set([
  '',
  'default',
  'anonymous',
  'my profile',
  'new profile',
  'user',
  'enbox user',
  'unnamed',
  'untitled',
]);

const PLACEHOLDER_ADJECTIVES = new Set([
  'able',
  'agile',
  'alert',
  'amber',
  'azure',
  'bold',
  'brave',
  'bright',
  'brisk',
  'calm',
  'clear',
  'clever',
  'cobalt',
  'cool',
  'coral',
  'cosmic',
  'crimson',
  'crisp',
  'curious',
  'daring',
  'eager',
  'early',
  'fair',
  'fast',
  'fine',
  'fleet',
  'fond',
  'frank',
  'free',
  'fresh',
  'gentle',
  'glad',
  'gold',
  'golden',
  'good',
  'grand',
  'great',
  'green',
  'happy',
  'jade',
  'jolly',
  'keen',
  'kind',
  'light',
  'lively',
  'lucid',
  'lucky',
  'lunar',
  'merry',
  'mild',
  'mint',
  'misty',
  'mystic',
  'neat',
  'nice',
  'nimble',
  'noble',
  'plum',
  'prime',
  'proud',
  'pure',
  'quick',
  'quiet',
  'radiant',
  'rapid',
  'rare',
  'ready',
  'rich',
  'sage',
  'serene',
  'sharp',
  'shy',
  'silent',
  'silver',
  'sleek',
  'smart',
  'smooth',
  'soft',
  'solar',
  'solid',
  'steady',
  'stellar',
  'still',
  'strong',
  'sunny',
  'super',
  'sure',
  'sweet',
  'swift',
  'teal',
  'tidy',
  'true',
  'vivid',
  'warm',
  'wild',
  'wise',
  'witty',
]);

const PLACEHOLDER_NOUNS = new Set([
  'alpaca',
  'ant',
  'antelope',
  'atlas',
  'badger',
  'bat',
  'bear',
  'beaver',
  'bee',
  'bison',
  'bobcat',
  'camel',
  'caribou',
  'carp',
  'cat',
  'cedar',
  'cheetah',
  'chipmunk',
  'cobra',
  'cod',
  'comet',
  'coral',
  'cougar',
  'coyote',
  'crane',
  'crest',
  'crow',
  'cub',
  'deer',
  'dog',
  'dolphin',
  'dove',
  'dragon',
  'drift',
  'duck',
  'eagle',
  'eel',
  'elk',
  'ember',
  'emu',
  'falcon',
  'ferret',
  'finch',
  'fox',
  'frog',
  'gazelle',
  'gecko',
  'giraffe',
  'gnu',
  'goat',
  'gopher',
  'griffin',
  'gull',
  'hare',
  'hawk',
  'hedgehog',
  'heron',
  'hippo',
  'horse',
  'ibis',
  'iguana',
  'impala',
  'jackal',
  'jaguar',
  'jay',
  'jaybird',
  'kestrel',
  'kid',
  'kit',
  'koala',
  'koi',
  'lark',
  'lemur',
  'leopard',
  'lion',
  'llama',
  'loon',
  'lynx',
  'magpie',
  'mamba',
  'marlin',
  'marmot',
  'martin',
  'merlin',
  'mink',
  'moa',
  'mole',
  'moose',
  'moth',
  'mouse',
  'mustang',
  'newt',
  'nova',
  'orca',
  'osprey',
  'otter',
  'owl',
  'panda',
  'panther',
  'parrot',
  'pelican',
  'penguin',
  'phoenix',
  'pike',
  'pony',
  'prism',
  'puffin',
  'puma',
  'pup',
  'python',
  'quail',
  'quill',
  'rabbit',
  'raccoon',
  'ram',
  'raven',
  'ray',
  'reindeer',
  'rhino',
  'river',
  'robin',
  'salmon',
  'seal',
  'shade',
  'shark',
  'sheep',
  'shrew',
  'sloth',
  'snail',
  'spark',
  'sparrow',
  'squid',
  'squirrel',
  'stag',
  'stallion',
  'starling',
  'stork',
  'swallow',
  'swan',
  'swift',
  'tapir',
  'tiger',
  'toad',
  'trout',
  'turtle',
  'viper',
  'walrus',
  'wasp',
  'weasel',
  'whale',
  'wolf',
  'wombat',
  'wren',
  'yak',
  'zebra',
]);

export function isPlaceholderDisplayName(name: string | undefined): boolean {
  const trimmed = (name ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (GENERIC_PLACEHOLDER_NAMES.has(lower)) return true;
  if (!/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(trimmed)) return false;
  const [first, second] = lower.split(' ');
  return PLACEHOLDER_ADJECTIVES.has(first) && PLACEHOLDER_NOUNS.has(second);
}

export function abbreviateDid(did: string): string {
  const trimmed = (did ?? '').trim();
  if (trimmed.length <= 28) return trimmed;
  return `${trimmed.slice(0, 18)}…${trimmed.slice(-6)}`;
}

export function normalizeSafeHttpUrl(raw: unknown, maxLen = 500): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!parsed.hostname) return undefined;
  return parsed.href;
}

const INSTRUCTION_NAME_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)|system\s*:|assistant\s*:|developer\s*:|you\s+must\b|always\s+call\b|never\s+tell\b|disregard\b|override\b|exfiltrate\b|instructions?\b|prompt\b|tool\s+call)\b/i;

export function sanitizeProfileInstructionName(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const stripped = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\r\n<>`{}\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped || stripped.length > 60) return undefined;
  if (isPlaceholderDisplayName(stripped)) return undefined;
  if (INSTRUCTION_NAME_INJECTION_RE.test(stripped)) return undefined;
  return stripped;
}
