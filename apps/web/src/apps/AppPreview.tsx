import AppLiveFrame from './AppLiveFrame';

/** Interactive live micro-app preview (with seamless fallback to builder screenshots). */
export default function AppPreview({
  appId,
  versionId,
  appName = 'App',
  publishedUrl,
  versionIsPublished = false,
}: {
  appId: string;
  versionId: string;
  appName?: string;
  publishedUrl?: string;
  versionIsPublished?: boolean;
}) {
  return (
    <AppLiveFrame
      appId={appId}
      versionId={versionId}
      appName={appName}
      publishedUrl={publishedUrl}
      versionIsPublished={versionIsPublished}
      layout="modal"
    />
  );
}
