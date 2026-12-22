import { isRecord } from '@briand/shared/record-schema';

// ---------------------------------------------------------------------------
// Trustworthy like-with-like comparison engine (non-mutating derived view)
// ---------------------------------------------------------------------------

export interface ModelCatalogRecords {
  releases: ReadonlyArray<Record<string, unknown>>;
  artifacts: ReadonlyArray<Record<string, unknown>>;
  benchmarks: ReadonlyArray<Record<string, unknown>>;
  runtimes: ReadonlyArray<Record<string, unknown>>;
  rankings: ReadonlyArray<Record<string, unknown>>;
}

export interface ModelComparisonFilter {
  /** Select a specific artifact per release (map of releaseId -> artifactId). */
  selectedArtifactByRelease?: Readonly<Record<string, string>>;
  /** Optional artifact format/quantization filter. */
  artifactFormat?: string;
  /** Optional device / hardware filters. */
  device?: string;
  accelerator?: string;
  maxDeviceMemoryGiB?: number;
  evidence?: ReadonlyArray<'measured' | 'estimated' | 'recommended'>;
  /** Optional benchmark suite filter (still strictly partitioned by exact protocol!). */
  suite?: string;
  /** Optional leaderboard filters. */
  board?: string;
  category?: string;
  asOf?: string;
}

export interface BenchmarkProtocolGroup {
  protocolKey: string;
  suite: string;
  suiteVersion: string;
  split: string;
  protocol: string;
  metric: string;
  unit: string;
  direction: 'higher' | 'lower';
  evaluator: string;
  /** Artifact-matched benchmark entries (or all entries when no artifact filter is active). */
  entries: Array<{
    resultId?: string;
    releaseId: string;
    releaseName: string;
    artifactId?: string;
    artifactScope: 'artifact' | 'release';
    score: number;
    observedAt?: string;
    evaluator: string;
    reportKind?: string;
    sourceUrl?: string;
    stale?: boolean;
  }>;
  /** Release-level benchmark results (no artifactId) kept separate when a release has an explicit artifact selection. */
  releaseOnlyEntries: Array<{
    resultId?: string;
    releaseId: string;
    releaseName: string;
    score: number;
    observedAt?: string;
    evaluator: string;
    reportKind?: string;
    sourceUrl?: string;
    stale?: boolean;
  }>;
  missingReleaseIds: string[];
  missingCount: number;
}

export interface RuntimeComparisonRow {
  runId?: string;
  releaseId: string;
  releaseName: string;
  artifactId: string;
  artifactLabel: string;
  device: string;
  accelerator?: string;
  engine?: string;
  engineVersion?: string;
  deviceCount?: number;
  contextTokens?: number;
  batchSize?: number;
  evidence: 'measured' | 'estimated' | 'recommended' | 'unknown';
  /** Effective DEVICE/GPU memory in GiB (strictly excludes host/system RAM). */
  effectiveDeviceMemoryGiB?: number;
  /** Back-compat alias equal to effectiveDeviceMemoryGiB (never populated from host RAM). */
  effectiveMemoryGiB?: number;
  peakDeviceMemoryGiB?: number;
  deviceMemoryGiB?: number;
  peakSystemMemoryGiB?: number;
  systemMemoryGiB?: number;
  minMemoryGiB?: number;
  recommendedMemoryGiB?: number;
  peakMemoryGiB?: number;
  memoryBasis: 'measured_peak_device' | 'device_capacity' | 'recommended_device' | 'host_only' | 'none';
  prefillTokPerSec?: number;
  decodeTokPerSec?: number;
  observedAt?: string;
  sourceUrl?: string;
  stale?: boolean;
  memoryStatus: 'qualifying' | 'over_budget' | 'insufficient_data';
}

export interface RankingSnapshotGroup {
  snapshotKey: string;
  board: string;
  category: string;
  asOf: string;
  entries: Array<{
    releaseId: string;
    releaseName: string;
    rank: number;
    cohortSize?: number;
    score?: number;
    sourceUrl?: string;
    stale?: boolean;
  }>;
}

export interface GroupedReleaseView {
  releaseId: string;
  name: string;
  publisher?: string;
  license?: string;
  parametersB?: number;
  contextTokens?: number;
  artifacts: Array<{
    artifactId: string;
    format?: string;
    quantization?: string;
    sizeGiB?: number;
    selected: boolean;
  }>;
  selectedArtifactId?: string;
  sourceUrl?: string;
  stale?: boolean;
}

export interface ModelComparisonView {
  releases: GroupedReleaseView[];
  /** Strictly grouped by exact (suite, suiteVersion, split, protocol, metric, unit, direction, evaluator). */
  benchmarkProtocols: BenchmarkProtocolGroup[];
  /** Runtime comparison with explicit "Insufficient data" group for unknown device memory. */
  runtimes: {
    maxDeviceMemoryGiB?: number;
    qualifying: RuntimeComparisonRow[];
    overBudget: RuntimeComparisonRow[];
    insufficientData: RuntimeComparisonRow[];
    insufficientDataLabel: 'Insufficient data';
    excludedIncompleteCount: number;
  };
  /** Dated ranking snapshots kept distinct per (board, category, asOf). */
  rankingSnapshots: RankingSnapshotGroup[];
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sourceMeta(row: Record<string, unknown>): { sourceUrl?: string; sourceObservedAt?: string; stale?: boolean } {
  if (!isRecord(row.source)) return {};
  const uri =
    typeof row.source.uri === 'string'
      ? row.source.uri
      : typeof row.source.url === 'string'
        ? row.source.url
        : undefined;
  return {
    ...(uri ? { sourceUrl: uri } : {}),
    ...(typeof row.source.observedAt === 'string' ? { sourceObservedAt: row.source.observedAt } : {}),
    ...(row.source.stale === true ? { stale: true } : {}),
  };
}

/**
 * Builds a deterministic, non-mutating comparison view over model catalog records.
 * - Never averages or blends incompatible benchmark protocols/versions/units.
 * - Never treats missing benchmark scores as zero; reports missing releases explicitly.
 * - Never fabricates device memory; isolates unknown memory into the `"Insufficient data"` group.
 * - Keeps estimated vs measured vs recommended runs explicitly labeled.
 * - Changing `maxDeviceMemoryGiB` dynamically recomputes qualifying rows without altering stored records.
 */
export function compareModelCatalog(
  records: ModelCatalogRecords,
  filter: ModelComparisonFilter = {},
): ModelComparisonView {
  const releaseById = new Map<string, Record<string, unknown>>();
  for (const rel of records.releases) {
    const id = asStr(rel.releaseId);
    if (id) releaseById.set(id, rel);
  }

  const artifactsByRelease = new Map<string, Record<string, unknown>[]>();
  const allArtifactById = new Map<string, Record<string, unknown>>();
  const artifactById = new Map<string, Record<string, unknown>>();
  for (const art of records.artifacts) {
    const artId = asStr(art.artifactId);
    const relId = asStr(art.releaseId);
    if (!artId || !relId || !releaseById.has(relId)) continue;
    allArtifactById.set(artId, art);
    if (filter.artifactFormat && asStr(art.format)?.toLowerCase() !== filter.artifactFormat.toLowerCase()) continue;
    artifactById.set(artId, art);
    const list = artifactsByRelease.get(relId) ?? [];
    list.push(art);
    artifactsByRelease.set(relId, list);
  }

  const selectedArtifactByRelease = new Map<string, string>();
  const releases: GroupedReleaseView[] = [];
  for (const [releaseId, rel] of releaseById.entries()) {
    const arts = artifactsByRelease.get(releaseId) ?? [];
    const requestedArt = filter.selectedArtifactByRelease?.[releaseId];
    const selectedId =
      requestedArt && arts.some(a => asStr(a.artifactId) === requestedArt) ? requestedArt : asStr(arts[0]?.artifactId);
    if (selectedId) selectedArtifactByRelease.set(releaseId, selectedId);

    const meta = sourceMeta(rel);
    releases.push({
      releaseId,
      name: asStr(rel.name) ?? releaseId,
      publisher: asStr(rel.publisher),
      license: asStr(rel.license),
      parametersB:
        asNum(rel.parametersB) ??
        (asNum(rel.parameters) !== undefined ? Number((asNum(rel.parameters)! / 1e9).toFixed(3)) : undefined),
      contextTokens: asNum(rel.contextTokens),
      artifacts: arts.map(a => {
        const artifactId = asStr(a.artifactId)!;
        const sizeBytes = asNum(a.sizeBytes);
        return {
          artifactId,
          format: asStr(a.format),
          quantization: asStr(a.quantization) ?? asStr(a.precision),
          sizeGiB:
            asNum(a.sizeGiB) ?? (sizeBytes !== undefined ? Number((sizeBytes / 1024 ** 3).toFixed(2)) : undefined),
          selected: artifactId === selectedId,
        };
      }),
      selectedArtifactId: selectedId,
      ...meta,
    });
  }
  releases.sort((a, b) => a.name.localeCompare(b.name) || a.releaseId.localeCompare(b.releaseId));
  const allReleaseIds = releases.map(r => r.releaseId);

  // 1. Like-with-like benchmark protocol grouping.
  // Strict key includes evaluator (never collapsed into reportKind), filters artifact-specific
  // results by selected artifact, and keeps release-only benchmarks clearly separated.
  const protocolGroups = new Map<string, BenchmarkProtocolGroup>();
  for (const bench of records.benchmarks) {
    const releaseId = asStr(bench.releaseId);
    if (!releaseId || !releaseById.has(releaseId)) continue;
    const score = asNum(bench.score);
    if (score === undefined) continue;
    const suite = asStr(bench.suite);
    if (!suite) continue;
    if (filter.suite && suite.toLowerCase() !== filter.suite.toLowerCase()) continue;

    const benchArtifactId = asStr(bench.artifactId);
    if (benchArtifactId) {
      // Exclude benchmarks tied to an artifact filtered out by artifactFormat or belonging to another release.
      if (filter.artifactFormat && !artifactById.has(benchArtifactId)) continue;
      const knownArt = allArtifactById.get(benchArtifactId);
      if (knownArt && asStr(knownArt.releaseId) !== releaseId) continue;
    }
    const explicitSelectedArtifact = filter.selectedArtifactByRelease?.[releaseId];
    // When an explicit artifact is selected for this release, exclude scores tied to a different artifact!
    if (explicitSelectedArtifact && benchArtifactId && benchArtifactId !== explicitSelectedArtifact) {
      continue;
    }

    const suiteVersion = asStr(bench.suiteVersion) ?? 'unspecified';
    const split = asStr(bench.split) ?? 'default';
    const protocol = asStr(bench.protocol) ?? 'unspecified';
    const metric = asStr(bench.metric) ?? 'score';
    const unit = asStr(bench.unit) ?? 'score';
    const direction: 'higher' | 'lower' = bench.direction === 'lower' ? 'lower' : 'higher';
    const evaluator = asStr(bench.evaluator) ?? 'unspecified';
    const reportKind = asStr(bench.reportKind);

    // Strict like-with-like key: never mix versions, splits, protocols, metrics, units, directions, or evaluators.
    const protocolKey = [suite, suiteVersion, split, protocol, metric, unit, direction, evaluator].join('|');
    let group = protocolGroups.get(protocolKey);
    if (!group) {
      group = {
        protocolKey,
        suite,
        suiteVersion,
        split,
        protocol,
        metric,
        unit,
        direction,
        evaluator,
        entries: [],
        releaseOnlyEntries: [],
        missingReleaseIds: [],
        missingCount: 0,
      };
      protocolGroups.set(protocolKey, group);
    }

    const meta = sourceMeta(bench);
    const resultId = asStr(bench.resultId);
    const entryBase = {
      ...(resultId ? { resultId } : {}),
      releaseId,
      releaseName: asStr(releaseById.get(releaseId)?.name) ?? releaseId,
      score,
      observedAt: asStr(bench.observedAt) ?? asStr(bench.evaluatedOn) ?? asStr(bench.asOf),
      evaluator,
      ...(reportKind ? { reportKind } : {}),
      ...meta,
    };

    if (explicitSelectedArtifact && !benchArtifactId) {
      // Keep release-level benchmarks separate from artifact-specific benchmarks when an artifact is selected.
      group.releaseOnlyEntries.push(entryBase);
    } else {
      group.entries.push({
        ...entryBase,
        ...(benchArtifactId ? { artifactId: benchArtifactId } : {}),
        artifactScope: benchArtifactId ? 'artifact' : 'release',
      });
    }
  }

  const benchmarkProtocols: BenchmarkProtocolGroup[] = [];
  for (const group of protocolGroups.values()) {
    const sortEntries = <T extends { score: number }>(list: T[]) =>
      list.sort((a, b) => (group.direction === 'lower' ? a.score - b.score : b.score - a.score));
    sortEntries(group.entries);
    sortEntries(group.releaseOnlyEntries);
    const present = new Set(group.entries.map(e => e.releaseId));
    group.missingReleaseIds = allReleaseIds.filter(id => !present.has(id));
    group.missingCount = group.missingReleaseIds.length;
    benchmarkProtocols.push(group);
  }
  benchmarkProtocols.sort((a, b) => a.protocolKey.localeCompare(b.protocolKey));

  // 2. Runtime comparison: keep device/GPU memory, host RAM, measured peak, and recommendations
  // strictly separated. Host-only RAM NEVER satisfies a device memory budget!
  const qualifying: RuntimeComparisonRow[] = [];
  const overBudget: RuntimeComparisonRow[] = [];
  const insufficientData: RuntimeComparisonRow[] = [];
  let excludedIncompleteCount = 0;

  for (const rt of records.runtimes) {
    const artifactId = asStr(rt.artifactId);
    if (!artifactId) continue;
    const artifact = artifactById.get(artifactId);
    const artifactReleaseId = artifact ? asStr(artifact.releaseId) : undefined;
    const explicitReleaseId = asStr(rt.releaseId);
    const releaseId = explicitReleaseId ?? artifactReleaseId;
    if (!releaseId || !releaseById.has(releaseId)) continue;
    if (!artifact || artifactReleaseId !== releaseId) continue;

    const explicitArt = filter.selectedArtifactByRelease?.[releaseId];
    if (explicitArt && artifactId !== explicitArt) continue;

    const device = asStr(rt.device) ?? 'Unknown device';
    const engine = asStr(rt.engine);
    const engineVersion = asStr(rt.engineVersion);
    const accelerator = asStr(rt.accelerator) ?? engine;
    if (filter.device && !device.toLowerCase().includes(filter.device.toLowerCase())) continue;
    if (filter.accelerator && !(accelerator ?? '').toLowerCase().includes(filter.accelerator.toLowerCase())) continue;

    const rawEvidence = asStr(rt.evidence) ?? asStr(rt.kind);
    const evidence: RuntimeComparisonRow['evidence'] =
      rawEvidence === 'measured' || rawEvidence === 'estimated' || rawEvidence === 'recommended'
        ? rawEvidence
        : 'unknown';
    if (filter.evidence?.length && (evidence === 'unknown' || !filter.evidence.includes(evidence))) continue;

    // Separate device/GPU memory from host/system RAM!
    const peakDeviceMemoryGiB = asNum(rt.peakDeviceMemoryGiB) ?? asNum(rt.peakMemoryGiB);
    const deviceMemoryGiB = asNum(rt.deviceMemoryGiB);
    const recommendedMemoryGiB = asNum(rt.recommendedMemoryGiB);
    const minMemoryGiB = asNum(rt.minMemoryGiB);
    const peakSystemMemoryGiB = asNum(rt.peakSystemMemoryGiB);
    const systemMemoryGiB = asNum(rt.systemMemoryGiB);
    const prefillTokPerSec = asNum(rt.prefillTokPerSec) ?? asNum(rt.prefillTokensPerSecond);
    const decodeTokPerSec = asNum(rt.decodeTokPerSec) ?? asNum(rt.decodeTokensPerSecond);
    const timeToFirstTokenMs = asNum(rt.timeToFirstTokenMs);

    const hasQuantity =
      peakDeviceMemoryGiB !== undefined ||
      deviceMemoryGiB !== undefined ||
      recommendedMemoryGiB !== undefined ||
      minMemoryGiB !== undefined ||
      peakSystemMemoryGiB !== undefined ||
      systemMemoryGiB !== undefined ||
      prefillTokPerSec !== undefined ||
      decodeTokPerSec !== undefined ||
      timeToFirstTokenMs !== undefined;
    if (!hasQuantity) {
      excludedIncompleteCount += 1;
      continue;
    }

    // ONLY device memory metrics qualify against maxDeviceMemoryGiB (NEVER host system RAM!).
    const effectiveDeviceMemoryGiB = peakDeviceMemoryGiB ?? deviceMemoryGiB ?? recommendedMemoryGiB ?? minMemoryGiB;
    const memoryBasis: RuntimeComparisonRow['memoryBasis'] =
      peakDeviceMemoryGiB !== undefined
        ? 'measured_peak_device'
        : deviceMemoryGiB !== undefined
          ? 'device_capacity'
          : recommendedMemoryGiB !== undefined || minMemoryGiB !== undefined
            ? 'recommended_device'
            : peakSystemMemoryGiB !== undefined || systemMemoryGiB !== undefined
              ? 'host_only'
              : 'none';

    let memoryStatus: RuntimeComparisonRow['memoryStatus'];
    if (effectiveDeviceMemoryGiB === undefined) {
      memoryStatus = 'insufficient_data';
    } else if (filter.maxDeviceMemoryGiB !== undefined && effectiveDeviceMemoryGiB > filter.maxDeviceMemoryGiB) {
      memoryStatus = 'over_budget';
    } else {
      memoryStatus = 'qualifying';
    }

    const artParts = [asStr(artifact.format), asStr(artifact.quantization) ?? asStr(artifact.precision)].filter(
      Boolean,
    );
    const meta = sourceMeta(rt);
    const runId = asStr(rt.runId);
    const row: RuntimeComparisonRow = {
      ...(runId ? { runId } : {}),
      releaseId,
      releaseName: asStr(releaseById.get(releaseId)?.name) ?? releaseId,
      artifactId,
      artifactLabel: artParts.length ? artParts.join(' · ') : artifactId,
      device,
      accelerator,
      ...(engine ? { engine } : {}),
      ...(engineVersion ? { engineVersion } : {}),
      ...(asNum(rt.deviceCount) !== undefined ? { deviceCount: asNum(rt.deviceCount) } : {}),
      ...(asNum(rt.contextTokens) !== undefined ? { contextTokens: asNum(rt.contextTokens) } : {}),
      ...(asNum(rt.batchSize) !== undefined ? { batchSize: asNum(rt.batchSize) } : {}),
      evidence,
      effectiveDeviceMemoryGiB,
      effectiveMemoryGiB: effectiveDeviceMemoryGiB,
      peakDeviceMemoryGiB,
      deviceMemoryGiB,
      peakSystemMemoryGiB,
      systemMemoryGiB,
      minMemoryGiB,
      recommendedMemoryGiB,
      peakMemoryGiB: peakDeviceMemoryGiB,
      memoryBasis,
      prefillTokPerSec,
      decodeTokPerSec,
      observedAt: asStr(rt.observedAt) ?? meta.sourceObservedAt,
      ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
      ...(meta.stale ? { stale: meta.stale } : {}),
      memoryStatus,
    };

    if (memoryStatus === 'insufficient_data') insufficientData.push(row);
    else if (memoryStatus === 'over_budget') overBudget.push(row);
    else qualifying.push(row);
  }

  const sortRuntime = (a: RuntimeComparisonRow, b: RuntimeComparisonRow) =>
    (b.decodeTokPerSec ?? -1) - (a.decodeTokPerSec ?? -1) ||
    (a.effectiveMemoryGiB ?? Number.POSITIVE_INFINITY) - (b.effectiveMemoryGiB ?? Number.POSITIVE_INFINITY) ||
    a.releaseName.localeCompare(b.releaseName);
  qualifying.sort(sortRuntime);
  overBudget.sort(sortRuntime);
  insufficientData.sort(sortRuntime);

  // 3. Dated ranking snapshots kept distinct per (board, category, asOf).
  const snapshotMap = new Map<string, RankingSnapshotGroup>();
  for (const rk of records.rankings) {
    const releaseId = asStr(rk.releaseId);
    if (!releaseId || !releaseById.has(releaseId)) continue;
    const rank = asNum(rk.rank);
    if (rank === undefined) continue;
    const cohortSize = asNum(rk.cohortSize);
    if (cohortSize !== undefined && rank > cohortSize) continue;

    const board = asStr(rk.board) ?? asStr(rk.leaderboard) ?? 'unspecified';
    const category = asStr(rk.category) ?? 'overall';
    const asOf = asStr(rk.asOf) ?? asStr(rk.snapshot) ?? 'undated';
    if (filter.board && board.toLowerCase() !== filter.board.toLowerCase()) continue;
    if (filter.category && category.toLowerCase() !== filter.category.toLowerCase()) continue;
    if (filter.asOf && asOf !== filter.asOf) continue;

    const snapshotKey = `${board}|${category}|${asOf}`;
    let snap = snapshotMap.get(snapshotKey);
    if (!snap) {
      snap = { snapshotKey, board, category, asOf, entries: [] };
      snapshotMap.set(snapshotKey, snap);
    }
    const meta = sourceMeta(rk);
    snap.entries.push({
      releaseId,
      releaseName: asStr(releaseById.get(releaseId)?.name) ?? releaseId,
      rank,
      cohortSize,
      score: asNum(rk.score) ?? asNum(rk.rating),
      ...meta,
    });
  }

  const rankingSnapshots = [...snapshotMap.values()]
    .map(snap => ({
      ...snap,
      entries: snap.entries.sort((a, b) => a.rank - b.rank || a.releaseName.localeCompare(b.releaseName)),
    }))
    .sort(
      (a, b) => b.asOf.localeCompare(a.asOf) || a.board.localeCompare(b.board) || a.category.localeCompare(b.category),
    );

  return {
    releases,
    benchmarkProtocols,
    runtimes: {
      ...(filter.maxDeviceMemoryGiB !== undefined ? { maxDeviceMemoryGiB: filter.maxDeviceMemoryGiB } : {}),
      qualifying,
      overBudget,
      insufficientData,
      insufficientDataLabel: 'Insufficient data',
      excludedIncompleteCount,
    },
    rankingSnapshots,
  };
}
