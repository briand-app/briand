import type { BackgroundWorkspace } from '../background-workspace.js';
import { ChangeFeed } from '../change-feed.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import { notifyJobPushTransition, type WebPushService } from '../web-push.js';

export function createChangeNotifications(options: {
  coordinator: CloudCoordinator;
  backgroundWorkspace: BackgroundWorkspace;
  oauthIssuer: OAuthIssuer;
  webPush: WebPushService;
}): { changes: ChangeFeed; closeChanges: () => void } {
  const { coordinator, backgroundWorkspace, oauthIssuer, webPush } = options;

  // Open tabs learn about job and connector-queue changes from one stream instead of polling.
  // Changed jobs and the reviews waiting travel in the event itself; the rest name their topic.
  const changes = new ChangeFeed({
    jobs: (owner, ids) =>
      ids.length
        ? {
            jobs: ids.flatMap(id => {
              try {
                return [coordinator.jobs.get(owner, id)];
              } catch {
                return [];
              }
            }),
          }
        : undefined,
    reviews: owner => {
      const reviews = backgroundWorkspace.cachedReviews(owner);
      return reviews ? { reviews } : undefined;
    },
  });

  const notifiedJobTransitions = new Map<string, number>();
  const shouldNotifyJob = (key: string) => {
    const now = Date.now();
    if (notifiedJobTransitions.size > 2000) {
      for (const [k, exp] of notifiedJobTransitions) if (exp < now) notifiedJobTransitions.delete(k);
    }
    if ((notifiedJobTransitions.get(key) ?? 0) > now) return false;
    notifiedJobTransitions.set(key, now + 6 * 60 * 60_000);
    return true;
  };

  const stopChanges = [
    coordinator.jobs.changes.add((owner, id) => {
      changes.notify(owner, 'jobs', id);
      if (!id) return;
      try {
        const job = coordinator.jobs.get(owner, id);
        notifyJobPushTransition(webPush, owner, job, shouldNotifyJob);
      } catch {
        /* Best-effort push notification; never disrupt job events. */
      }
    }),
    oauthIssuer.connectController.changes.add(owner => changes.notify(owner, 'connectors')),
    backgroundWorkspace.listingChanges.add((owner, topic) =>
      changes.notify(owner, topic as 'reviews' | 'receipts' | 'apps' | 'directory' | 'routines'),
    ),
  ];

  const closeChanges = () => {
    changes.close();
    for (const stop of stopChanges.splice(0)) stop();
  };

  return { changes, closeChanges };
}
