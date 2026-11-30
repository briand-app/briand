import { createHmac } from 'node:crypto';

export const APP_SLUG_PATTERN = /^[a-z]{2,20}-[a-z]{2,20}(?:-[a-z0-9]{1,8})?$/;

export const RESERVED_SLUG_WORDS: ReadonlySet<string> = new Set([
  'www', 'api', 'admin', 'mail', 'app', 'apps', 'auth', 'oauth', 'mcp', 'wallet',
  'dwn', 'mint', 'briand', 'enbox', 'status', 'docs', 'help', 'support', 'blog',
  'static', 'assets', 'cdn', 'on', 'public', 'private', 'login', 'signin', 'signup',
  'account', 'billing', 'security', 'verify', 'root', 'system', 'internal', 'test',
  'localhost', 'metrics', 'health', 'healthz', 'robots', 'wellknown',
]);

export const RESERVED_APP_SLUGS: ReadonlySet<string> = new Set([
  ...RESERVED_SLUG_WORDS,
  'amber-alert',
  'clear-water',
  'private-key',
  'public-key',
]);

export const APP_SLUG_ADJECTIVES: readonly string[] = [
  // 16 x 16 = 256 warm, friendly, easily spelled adjectives
  'acorn', 'agile', 'airy', 'alder', 'aloft', 'amber', 'ample', 'ancient', 'apricot', 'apt', 'arbor', 'ardent', 'aspen', 'astute', 'autumn', 'azure',
  'balmy', 'bamboo', 'banyan', 'basal', 'basil', 'beech', 'benign', 'berry', 'birch', 'bliss', 'blithe', 'bloom', 'blush', 'bold', 'bonny', 'breezy',
  'bright', 'brisk', 'bronze', 'calm', 'candid', 'canopy', 'caring', 'cedar', 'citrus', 'civil', 'clean', 'clear', 'clever', 'clover', 'coastal', 'cobalt',
  'copper', 'coral', 'cosmic', 'cozy', 'crisp', 'curly', 'cypress', 'dainty', 'dapper', 'daring', 'dawn', 'decent', 'deep', 'deft', 'dew', 'direct',
  'double', 'dreamy', 'dusk', 'eager', 'early', 'earned', 'earthy', 'easy', 'ebony', 'eddy', 'elder', 'eldest', 'elm', 'emerald', 'epic', 'even',
  'exact', 'fable', 'fair', 'fancy', 'far', 'fast', 'feisty', 'fern', 'festive', 'fiddle', 'fine', 'firm', 'first', 'fleet', 'floral', 'fluent',
  'fond', 'forest', 'forth', 'frank', 'free', 'fresh', 'frosty', 'frugal', 'full', 'gentle', 'gilded', 'glad', 'gleam', 'glib', 'glow', 'gold',
  'golden', 'good', 'grand', 'gravel', 'green', 'hale', 'handy', 'happy', 'harbor', 'hardy', 'hazel', 'heard', 'hearty', 'heath', 'hefty', 'herb',
  'high', 'hill', 'hollow', 'honest', 'honey', 'humble', 'hushed', 'ideal', 'indigo', 'inner', 'intact', 'iron', 'ivory', 'jade', 'jolly', 'jovial',
  'joyful', 'juicy', 'just', 'keen', 'kind', 'kindly', 'laced', 'laurel', 'lavish', 'leafy', 'lean', 'lemon', 'level', 'light', 'lilac', 'limber',
  'linden', 'linen', 'lithe', 'lively', 'lofty', 'long', 'loyal', 'lucid', 'lucky', 'lunar', 'lush', 'lustre', 'lyric', 'magic', 'major', 'maple',
  'marble', 'marine', 'mellow', 'merry', 'mild', 'mistral', 'misty', 'modest', 'mossy', 'muted', 'native', 'natural', 'neat', 'new', 'nimble', 'noble',
  'north', 'noted', 'novel', 'oaken', 'oat', 'olive', 'opal', 'open', 'orange', 'orchid', 'outer', 'pacific', 'pastel', 'patient', 'peach', 'pearl',
  'pebble', 'peppy', 'perky', 'petal', 'petite', 'pine', 'plain', 'playful', 'plucky', 'plum', 'plush', 'poetic', 'poised', 'polite', 'ponder', 'poplar',
  'prime', 'proper', 'proud', 'prudent', 'pure', 'quaint', 'quartz', 'quick', 'quiet', 'radiant', 'rainy', 'rapid', 'rare', 'ready', 'real', 'redwood',
  'refined', 'regal', 'restful', 'rich', 'ripe', 'rising', 'river', 'robust', 'rosy', 'round', 'rowan', 'royal', 'ruby', 'russet', 'rustic', 'sable',
];

export const APP_SLUG_NOUNS: readonly string[] = [
  // 16 x 16 = 256 concrete, memorable nouns
  'abode', 'abyss', 'accent', 'anchor', 'anemone', 'antler', 'anvil', 'arch', 'arroyo', 'atelier', 'atoll', 'aurora', 'avenue', 'awning', 'badger', 'bay',
  'beacon', 'beaker', 'beaver', 'belfry', 'bell', 'bench', 'bight', 'bison', 'blossom', 'bobcat', 'boulder', 'bough', 'bow', 'bower', 'branch', 'breeze',
  'bridge', 'briar', 'brook', 'brush', 'buck', 'buoy', 'burrow', 'cabin', 'cairn', 'calyx', 'camellia', 'canal', 'candle', 'canopy', 'canyon', 'cape',
  'caravel', 'carnation', 'cascade', 'castle', 'cavern', 'chalet', 'channel', 'chapel', 'charm', 'chime', 'chord', 'cinder', 'circle', 'citadel', 'citron', 'cliff',
  'clock', 'cloud', 'clover', 'cobble', 'comet', 'compass', 'condor', 'conifer', 'contour', 'cormorant', 'cornet', 'cottage', 'cougar', 'course', 'courtyard', 'cove',
  'cradle', 'crane', 'creek', 'crest', 'crocus', 'crossing', 'crown', 'crystal', 'cupola', 'curlew', 'current', 'cypress', 'dahlia', 'daisy', 'dale', 'dapple',
  'delta', 'depot', 'desire', 'dipper', 'dolphin', 'dome', 'dove', 'drift', 'drizzle', 'dune', 'dunnock', 'eagle', 'easel', 'echo', 'eddy', 'egret',
  'elms', 'ember', 'emblem', 'encore', 'estuary', 'etching', 'evergreen', 'fable', 'falcon', 'falls', 'feather', 'fennel', 'ferry', 'festival', 'field', 'finch',
  'fir', 'firefly', 'fjord', 'flame', 'flint', 'flora', 'flute', 'fog', 'foliage', 'forage', 'ford', 'forest', 'forge', 'fossil', 'fountain', 'fox',
  'fresco', 'frond', 'frost', 'gable', 'galaxy', 'gale', 'galley', 'garden', 'garland', 'garnet', 'gate', 'gazelle', 'geyser', 'glacier', 'glade', 'glass',
  'glen', 'glider', 'glint', 'globe', 'gnome', 'gopher', 'gorge', 'goshawk', 'granite', 'grass', 'gravel', 'grebe', 'grotto', 'grouse', 'grove', 'gull',
  'harbor', 'hare', 'harp', 'harvest', 'haven', 'hawk', 'hawthorn', 'heather', 'hedge', 'helios', 'hemlock', 'herald', 'heron', 'highland', 'hilltop', 'hinge',
  'holly', 'horizon', 'horn', 'horseshoe', 'hound', 'hummingbird', 'hutch', 'ibis', 'icicle', 'inlet', 'iris', 'island', 'isle', 'ivy', 'jackdaw', 'jasper',
  'jay', 'jetty', 'juniper', 'kestrel', 'kettle', 'keynote', 'kinglet', 'kite', 'knoll', 'lagoon', 'lake', 'lamp', 'lantern', 'larch', 'lark', 'laurel',
  'ledge', 'leopard', 'lichen', 'laguna', 'spire', 'linden', 'linnet', 'lizard', 'lodge', 'loam', 'loom', 'lotus', 'louvre', 'lullaby', 'lupine', 'lynx',
  'magpie', 'mallard', 'mandolin', 'mantle', 'maplewood', 'marigold', 'marina', 'marmot', 'marsh', 'martin', 'meadow', 'merlin', 'mesa', 'mill', 'otter', 'wren',
];

export function isValidAppSlug(value: string): boolean {
  if (!APP_SLUG_PATTERN.test(value) || value.length > 48) return false;
  if (RESERVED_APP_SLUGS.has(value)) return false;
  return true;
}

/**
 * Generates deterministic, human-readable candidate slugs from the gateway's
 * secret and `(ownerDid, appId)`. Repeated calls with the same arguments produce
 * identical candidates so republishes preserve an app's URL while incrementing
 * `attempt` resolves rare collisions cleanly.
 */
export function appSlugCandidate(secret: string | Uint8Array, ownerDid: string, appId: string, attempt = 0): string {
  for (let offset = 0; offset < 32; offset++) {
    const step = attempt + offset;
    const digest = createHmac('sha256', secret)
      .update(`app-slug-v1\0${ownerDid}\0${appId}\0${step}`)
      .digest();
    const adj = APP_SLUG_ADJECTIVES[digest[0]!]!;
    const noun = APP_SLUG_NOUNS[digest[1]!]!;
    if (adj === noun || RESERVED_SLUG_WORDS.has(adj) || RESERVED_SLUG_WORDS.has(noun)) {
      continue;
    }
    const base = `${adj}-${noun}`;
    const candidate = step < 32 ? base : `${base}-${digest.subarray(2, 4).toString('hex')}`;
    if (!RESERVED_APP_SLUGS.has(candidate) && isValidAppSlug(candidate)) {
      return candidate;
    }
  }
  const fallbackDigest = createHmac('sha256', secret)
    .update(`app-slug-fallback-v1\0${ownerDid}\0${appId}\0${attempt}`)
    .digest();
  return `${APP_SLUG_ADJECTIVES[fallbackDigest[0]!]!}-${APP_SLUG_NOUNS[fallbackDigest[1]!]!}-${fallbackDigest.subarray(2, 5).toString('hex')}`;
}
