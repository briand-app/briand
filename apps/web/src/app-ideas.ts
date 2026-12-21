import { moduleTitle } from '@briand/shared/module-directory';
import type { PersonalApp, PersonalAppSuggestion } from '@briand/shared/personal-apps';
import { isRecord, protocolPaths } from '@briand/shared/record-schema';
import { findDirectoryBundle } from './browser-protocols';

export const EVENTS_MODULE_URI = 'https://enbox.id/modules/events/v1';
export const TASKS_MODULE_URI = 'https://enbox.id/modules/tasks/v1';
export const LEGACY_TASKS_MODULE_URI = 'https://enbox.id/protocols/tasks/v1';

export interface ReceiptAppIdea {
  id: string;
  label: string;
  description: string;
  modules: string[];
  initialRequest: string;
  /** Attached ONLY when matching a persisted or returned PersonalAppSuggestion. */
  suggestionId?: string;
}

function schemaFieldNames(moduleUri: string): Set<string> {
  const bundle = findDirectoryBundle(moduleUri);
  if (!bundle) return new Set();
  const names = new Set<string>();
  for (const path of protocolPaths(bundle)) {
    const schema = path.schema;
    if (isRecord(schema) && isRecord(schema.properties)) {
      for (const key of Object.keys(schema.properties)) names.add(key);
    }
  }
  return names;
}

function moduleDisplayName(moduleUri: string): string {
  const bundle = findDirectoryBundle(moduleUri);
  return (bundle ? moduleTitle(bundle) : undefined) ?? moduleUri.split('/').slice(-2, -1)[0] ?? 'Collection';
}

/**
 * Derive up to 2 concise, editable app ideas from collection capabilities & schemas
 * (never embedding private saved row values into requirements).
 * Also returns any existing PersonalApp covering the saved modules so the UI can prefer opening it.
 */
export function deriveReceiptAppIdeas(input: {
  modules: readonly string[];
  apps: readonly PersonalApp[];
  suggestions: readonly PersonalAppSuggestion[];
  dismissedIds: readonly string[];
}): {
  existingApp?: PersonalApp;
  ideas: ReceiptAppIdea[];
} {
  const uniqueModules = [
    ...new Set(input.modules.filter((m): m is string => typeof m === 'string' && m.startsWith('https://'))),
  ];
  if (!uniqueModules.length) return { ideas: [] };

  // Prefer opening an existing usable app that already covers these saved collections.
  const existingApp = input.apps.find(
    app =>
      app.status !== 'failed' &&
      Boolean(app.currentVersion || app.publishedUrl) &&
      uniqueModules.some(uri => app.manifest.bindings.some(binding => binding.module === uri)),
  );
  if (existingApp) {
    return { existingApp, ideas: [] };
  }

  const dismissedSet = new Set(input.dismissedIds);
  // Filter out individual modules whose server-known suggestions were all explicitly dismissed
  // BEFORE ranking ideas, so a combined Events+Tasks save with Events dismissed offers only Tasks.
  const activeModules = uniqueModules.filter(uri => {
    const knownForModule = input.suggestions.filter(s => s.modules.includes(uri));
    if (knownForModule.length === 0) return true;
    return knownForModule.some(s => s.status !== 'dismissed' && !dismissedSet.has(s.suggestionId));
  });
  if (activeModules.length === 0) {
    return { ideas: [] };
  }

  const matchingSuggestions = input.suggestions.filter(
    s =>
      s.status === 'available' &&
      !dismissedSet.has(s.suggestionId) &&
      s.modules.some(uri => activeModules.includes(uri)),
  );

  const matchingSuggestionIdFor = (targetModules: readonly string[]): string | undefined => {
    const match = matchingSuggestions.find(
      s => targetModules.length === s.modules.length && targetModules.every(uri => s.modules.includes(uri)),
    );
    return match?.suggestionId;
  };

  const ideas: ReceiptAppIdea[] = [];

  if (activeModules.includes(EVENTS_MODULE_URI)) {
    const fields = schemaFieldNames(EVENTS_MODULE_URI);
    const hasTimes = fields.has('startsAt') || fields.has('startsOn');
    const hasLocation = fields.has('location') || fields.has('place') || fields.has('coordinates');
    const suggestionId = matchingSuggestionIdFor([EVENTS_MODULE_URI]);

    if (hasTimes) {
      ideas.push({
        id: 'events-itinerary',
        label: 'My itinerary',
        description: 'Day-by-day schedule with times, venues, and quick edits.',
        modules: [EVENTS_MODULE_URI],
        initialRequest:
          'Build a personal itinerary view organized by day and time showing event titles, times, and venues, with quick filtering and a clean form to add or edit events.',
        ...(suggestionId ? { suggestionId } : {}),
      });
    }
    if (hasLocation && ideas.length < 2) {
      ideas.push({
        id: 'events-map',
        label: 'Event map',
        description: 'Interactive map of event venues alongside your schedule.',
        modules: [EVENTS_MODULE_URI],
        initialRequest:
          'Build an interactive Leaflet map and schedule view that plots saved event locations with pins alongside a day-by-day list, and lets me add or edit events.',
        // Only attach suggestionId to the first idea if a single collection suggestion exists, or match if distinct.
        ...(ideas.length === 0 && suggestionId ? { suggestionId } : {}),
      });
    }
  }

  const tasksUri = activeModules.find(uri => uri === TASKS_MODULE_URI || uri === LEGACY_TASKS_MODULE_URI);
  if (tasksUri && ideas.length < 2) {
    const suggestionId = matchingSuggestionIdFor([tasksUri]);
    ideas.push({
      id: 'tasks-today-upcoming',
      label: 'Today and upcoming',
      description: 'Focused checklist grouped by due date and priority.',
      modules: [tasksUri],
      initialRequest:
        'Build a focused Today and Upcoming task board grouped by due date and priority, with quick completion toggles, filtering, and a clean form to add or edit tasks.',
      ...(suggestionId ? { suggestionId } : {}),
    });
  }

  if (ideas.length === 0) {
    const primary = activeModules[0]!;
    const label = moduleDisplayName(primary);
    const suggestionId = matchingSuggestionIdFor(activeModules) ?? matchingSuggestionIdFor([primary]);
    const matchedSuggestion = suggestionId ? matchingSuggestions.find(s => s.suggestionId === suggestionId) : undefined;
    ideas.push({
      id: `explore-${primary}`,
      label:
        matchedSuggestion?.name && matchedSuggestion.name.length <= 42 ? matchedSuggestion.name : `${label} explorer`,
      description: `Browse, filter, and update your ${label.toLowerCase()} records.`,
      modules: activeModules,
      initialRequest: `Build a clean personal workspace to browse, search, filter, and update my ${activeModules.map(moduleDisplayName).join(' and ')} records.`,
      ...(suggestionId ? { suggestionId } : {}),
    });
  }

  return { ideas: ideas.slice(0, 2) };
}
