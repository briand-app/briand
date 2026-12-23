export interface PublicServiceEntry {
  id: string;
  category: string;
  name: string;
  purpose: string;
  url: string;
  probeUrl: string;
  format: 'json' | 'tile' | 'image';
  browserCors: boolean;
  shape: string;
  notes: string;
  companionHosts?: readonly string[];
  hostSuffixes?: readonly string[];
}

export const PUBLIC_KEYLESS_SERVICES: readonly PublicServiceEntry[] = [
  {
    id: 'esri-topo-tiles',
    category: 'maps',
    name: 'Esri ArcGIS World Topo & Street Raster Tiles',
    purpose: 'Load interactive street and basemap tiles',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    probeUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/10/425/280',
    format: 'tile',
    browserCors: true,
    shape: '256x256 JPEG tiles (note {z}/{y}/{x} order; variants: World_Topo_Map, World_Street_Map, World_Imagery)',
    notes:
      'Attribution: Tiles © Esri. Works without an API key or Referer header (even in privacy-hardened browsers). IMPORTANT: Esri uses {z}/{y}/{x} (row before column), NOT {z}/{x}/{y}. For dark mode, keep crisp street labels by applying a CSS filter to .leaflet-tile-pane only.',
  },
  {
    id: 'osm-hot-tiles',
    category: 'maps',
    name: 'OpenStreetMap Humanitarian (HOT) Raster Tiles',
    purpose: 'Load OpenStreetMap street and basemap tiles',
    url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    probeUrl: 'https://a.tile.openstreetmap.fr/hot/10/280/425.png',
    format: 'tile',
    browserCors: true,
    shape: '256x256 PNG tiles (standard {z}/{x}/{y} order, subdomains a/b/c)',
    notes:
      'Attribution: © OpenStreetMap contributors, Tiles style by Humanitarian OpenStreetMap Team. Works without an API key or Referer header (unlike tile.openstreetmap.org, which blocks requests when browsers omit Referer).',
    hostSuffixes: ['.tile.openstreetmap.fr'],
  },
  {
    id: 'arcgis-geocode',
    category: 'geocoding',
    name: 'ArcGIS World Geocoder (Transient Display)',
    purpose: 'Convert venue names, intersections, and street addresses into map coordinates for live display',
    url: 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine={query}&f=json&maxLocations=1&forStorage=false',
    probeUrl:
      'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami+Beach+Convention+Center&f=json&maxLocations=1&forStorage=false',
    format: 'json',
    browserCors: true,
    shape: '{candidates:[{address,location:{x:lon,y:lat},score}]}',
    notes:
      'High accuracy on real-world venue names, intersections, and street addresses; use candidates[0] when score >= 70 with [location.y, location.x] for Leaflet. IMPORTANT: forStorage=false means keep results strictly in in-memory React state—NEVER persist to localStorage or DWN records. Track attempted strings in a useRef Set so failures never auto-retry in a loop.',
  },
  {
    id: 'photon-geocode',
    category: 'geocoding',
    name: 'Photon Geocoder (Komoot / OSM)',
    purpose: 'Convert place and venue names into map coordinates',
    url: 'https://photon.komoot.io/api/?q={query}&limit=5',
    probeUrl: 'https://photon.komoot.io/api/?q=Magic+Kingdom+Orlando&limit=2',
    format: 'json',
    browserCors: true,
    shape:
      '{features:[{geometry:{coordinates:[lng,lat]},properties:{name,city,state,country,street,osm_key,osm_value}}]}',
    notes:
      'OpenStreetMap (ODbL) geocoder; results may be cached in localStorage. Coordinates are [lng, lat] — flip to [lat, lng] for Leaflet. Strip parentheticals/narrative prefixes, use progressive comma-segment fallback when a full "Venue, Street, City" misses, pace batches (at most 2 concurrent, >=300ms delay), and guard with a useRef Set of attempted strings so failed locations NEVER auto-retry in a loop.',
  },
  {
    id: 'open-meteo-geocode',
    category: 'geocoding',
    name: 'Open-Meteo City Geocoding',
    purpose: 'Look up city coordinates, country, and timezone',
    url: 'https://geocoding-api.open-meteo.com/v1/search?name={city}&count=5&format=json',
    probeUrl: 'https://geocoding-api.open-meteo.com/v1/search?name=Orlando&count=2&format=json',
    format: 'json',
    browserCors: true,
    shape: '{results:[{name,latitude,longitude,country,country_code,admin1,timezone}]}',
    notes: 'Fast city and timezone lookup.',
  },
  {
    id: 'open-meteo-weather',
    category: 'weather',
    name: 'Open-Meteo Weather Forecast',
    purpose: 'Fetch current weather conditions and daily forecasts',
    url: 'https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto',
    probeUrl:
      'https://api.open-meteo.com/v1/forecast?latitude=28.5383&longitude=-81.3792&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto',
    format: 'json',
    browserCors: true,
    shape:
      '{current:{temperature_2m,weather_code},daily:{time:[],temperature_2m_max:[],temperature_2m_min:[],weather_code:[]},timezone}',
    notes: 'WMO weather codes: 0 clear, 1-3 cloudy, 45-48 fog, 51-67 rain, 71-77 snow, 80-82 showers, 95-99 storm.',
  },
  {
    id: 'osrm-route',
    category: 'routing',
    name: 'OSRM Public Routing',
    purpose: 'Calculate travel routes, distances, and drive/walk times between stops',
    url: 'https://router.project-osrm.org/route/v1/{profile}/{lon1},{lat1};{lon2},{lat2}?overview=simplified&geometries=geojson',
    probeUrl:
      'https://router.project-osrm.org/route/v1/driving/-81.5812,28.4177;-81.5158,28.3702?overview=simplified&geometries=geojson',
    format: 'json',
    browserCors: true,
    shape: '{code:"Ok",routes:[{distance,duration,geometry:{coordinates:[[lng,lat],...]}}]}',
    notes: 'profile is driving|walking|cycling; distance in meters, duration in seconds; coordinates are [lng, lat].',
  },
  {
    id: 'frankfurter-fx',
    category: 'currency',
    name: 'Frankfurter ECB Exchange Rates',
    purpose: 'Convert amounts using European Central Bank exchange rates',
    url: 'https://api.frankfurter.dev/v1/latest?base={currency}',
    probeUrl: 'https://api.frankfurter.dev/v1/latest?base=USD',
    format: 'json',
    browserCors: true,
    shape: '{amount,base,date,rates:{EUR,GBP,...}}',
    notes: 'Official ECB rates; historical via /v1/{YYYY-MM-DD}?base={currency}.',
  },
  {
    id: 'nager-holidays',
    category: 'holidays',
    name: 'Nager.Date Public Holidays',
    purpose: 'Look up official public holidays by country and year',
    url: 'https://date.nager.at/api/v3/PublicHolidays/{year}/{countryCode}',
    probeUrl: 'https://date.nager.at/api/v3/PublicHolidays/2026/US',
    format: 'json',
    browserCors: true,
    shape: 'Array<{date,localName,name,countryCode,global}>',
    notes: 'ISO-3166 alpha-2 countryCode (e.g. US, GB, JP).',
  },
  {
    id: 'wikipedia-summary',
    category: 'knowledge',
    name: 'Wikipedia Page Summary REST API',
    purpose: 'Fetch place or topic summaries, thumbnails, and links from Wikipedia',
    url: 'https://en.wikipedia.org/api/rest_v1/page/summary/{title}',
    probeUrl: 'https://en.wikipedia.org/api/rest_v1/page/summary/Walt_Disney_World',
    format: 'json',
    browserCors: true,
    shape: '{title,description,extract,thumbnail?:{source},coordinates?:{lat,lon},content_urls?:{desktop:{page}}}',
    notes: 'Encode spaces as _ or %20.',
    hostSuffixes: ['.wikipedia.org'],
  },
  {
    id: 'openlibrary-books',
    category: 'books',
    name: 'Open Library Search',
    purpose: 'Search book metadata, authors, publication years, and cover art',
    url: 'https://openlibrary.org/search.json?q={query}&limit=5&fields=title,author_name,first_publish_year,cover_i,key',
    probeUrl:
      'https://openlibrary.org/search.json?q=dune&limit=2&fields=title,author_name,first_publish_year,cover_i,key',
    format: 'json',
    browserCors: true,
    shape: '{docs:[{title,author_name,first_publish_year,cover_i,key}]}',
    notes: 'Cover image URL: https://covers.openlibrary.org/b/id/{cover_i}-M.jpg.',
    companionHosts: ['covers.openlibrary.org'],
  },
  {
    id: 'itunes-media',
    category: 'media',
    name: 'iTunes Search API',
    purpose: 'Look up movie, podcast, album, or audiobook metadata and artwork',
    url: 'https://itunes.apple.com/search?term={query}&limit=5',
    probeUrl: 'https://itunes.apple.com/search?term=stranger+things&limit=2',
    format: 'json',
    browserCors: true,
    shape: '{results:[{trackName,collectionName,artistName,artworkUrl100,releaseDate,primaryGenreName,trackViewUrl}]}',
    notes: 'Optional &entity=movie|podcast|album|musicTrack|audiobook.',
  },
  {
    id: 'coinbase-crypto',
    category: 'crypto',
    name: 'Coinbase Public Spot Price',
    purpose: 'Fetch live cryptocurrency USD spot prices',
    url: 'https://api.coinbase.com/v2/prices/{symbol}-USD/spot',
    probeUrl: 'https://api.coinbase.com/v2/prices/BTC-USD/spot',
    format: 'json',
    browserCors: true,
    shape: '{data:{amount,base,currency}}',
    notes: 'Keyless crypto USD spot price.',
  },
  {
    id: 'sunrise-sunset',
    category: 'astronomy',
    name: 'Sunrise-Sunset Solar Times',
    purpose: 'Calculate sunrise, sunset, and daylight hours for coordinates',
    url: 'https://api.sunrise-sunset.org/json?lat={lat}&lng={lng}&formatted=0',
    probeUrl: 'https://api.sunrise-sunset.org/json?lat=28.5383&lng=-81.3792&formatted=0',
    format: 'json',
    browserCors: true,
    shape: '{results:{sunrise,sunset,solar_noon,day_length}}',
    notes: 'ISO-8601 UTC timestamps when formatted=0.',
  },
];

export const CURATED_PUBLIC_SERVICE_HOSTS: ReadonlySet<string> = new Set(
  PUBLIC_KEYLESS_SERVICES.flatMap(entry => {
    const hosts: string[] = [];
    if (!entry.url.includes('{s}.')) {
      try {
        hosts.push(new URL(entry.probeUrl).hostname.toLowerCase());
      } catch {
        /* ignore */
      }
    }
    for (const companion of entry.companionHosts ?? []) {
      hosts.push(companion.toLowerCase());
    }
    return hosts;
  }),
);

export const CURATED_PUBLIC_SERVICE_SUFFIXES: readonly string[] = [
  ...new Set(
    PUBLIC_KEYLESS_SERVICES.flatMap(entry => {
      const suffixes = (entry.hostSuffixes ?? []).map(suffix => suffix.toLowerCase());
      if (entry.url.includes('{s}.')) {
        try {
          const probeHost = new URL(entry.probeUrl).hostname.toLowerCase();
          const dot = probeHost.indexOf('.');
          if (dot >= 0) suffixes.push(probeHost.slice(dot));
        } catch {
          /* ignore */
        }
      }
      return suffixes;
    }),
  ),
];

export function describeServicePurpose(urlOrHost: string, explicitPurpose?: string, label?: string): string {
  if (typeof explicitPurpose === 'string' && explicitPurpose.trim()) {
    return explicitPurpose.trim().slice(0, 200);
  }
  const normalized = urlOrHost.trim();
  let host = '';
  try {
    const candidate = normalized.includes('://') ? normalized.replace(/\{[^}]+\}/g, 's') : `https://${normalized}`;
    host = new URL(candidate).hostname.toLowerCase();
  } catch {
    host = normalized.toLowerCase();
  }
  for (const entry of PUBLIC_KEYLESS_SERVICES) {
    try {
      const entryHost = new URL(entry.probeUrl).hostname.toLowerCase();
      if (host === entryHost) return entry.purpose;
      if (entry.companionHosts?.some(companion => host === companion.toLowerCase())) return entry.purpose;
      if (entry.hostSuffixes?.some(suffix => host.endsWith(suffix.toLowerCase()))) return entry.purpose;
      if (entry.url.includes('{s}.')) {
        const suffix = entryHost.slice(entryHost.indexOf('.'));
        if (host.endsWith(suffix)) return entry.purpose;
      }
    } catch {
      /* ignore */
    }
  }
  if (typeof label === 'string' && label.trim()) {
    return label.trim().slice(0, 200);
  }
  return 'Fetch external public data';
}

export function publicServicesPromptReference(): string {
  const lines = PUBLIC_KEYLESS_SERVICES.map(
    entry =>
      `- ${entry.id} (${entry.category}, ${entry.format}): ${entry.url}\n  Purpose: ${entry.purpose} | Shape: ${entry.shape} | Notes: ${entry.notes}`,
  );
  return [
    'Curated free keyless HTTPS services (verified browser CORS, zero API key; call directly with fetch() or load tiles in Leaflet — NEVER use CARTO basemaps.cartocdn.com, Stadia, Mapbox, MapTiler, Thunderforest, Google Maps, or Wikimedia tiles, which require API keys or block requests; avoid Nominatim due to strict 1 req/s shared rate limits):',
    ...lines,
  ].join('\n');
}
