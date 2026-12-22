import type { BackgroundWorkspace } from '../background-workspace.js';
import { ChangeFeed } from '../change-feed.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import type { WebPushService } from '../web-push.js';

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
        if (job.kind === 'routine.run') return;
        const dedupeKey = `${job.id}:${job.status}:${job.stage}`;
        if ((job.status === 'waiting_permission' || job.status === 'waiting_review') && shouldNotifyJob(dedupeKey)) {
          void webPush.notifyOwner(owner, 'job_needs_you', {
            title: job.status === 'waiting_permission' ? 'Wallet access needed' : 'Needs your review',
            body: `${job.title || 'A request'} is waiting in Briand Inbox.`,
            url: `/?view=activity&job=${encodeURIComponent(job.id)}`,
            tag: `job-${job.id}`,
          });
        } else if (
          (job.kind === 'apps.build' || job.kind === 'apps.publish') &&
          job.status === 'succeeded' &&
          shouldNotifyJob(dedupeKey)
        ) {
          void webPush.notifyOwner(owner, 'app_ready', {
            title: job.kind === 'apps.publish' ? 'Your app is live' : 'Your app is ready',
            body: `${job.title || 'Personal app'} finished in Briand.`,
            url: `/?view=apps`,
            tag: `app-${job.id}`,
          });
        }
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
