import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { describeServicePurpose } from '@briand/shared/public-services';
import { formatHost } from '../format';
import './apps.css';

export function ExternalServicesList({
  sources,
}: {
  sources: readonly NonNullable<PersonalAppManifest['dataSources']>[number][];
}) {
  return (
    <ul>
      {sources.map(source => {
        const host = formatHost(source.url);
        const purpose = describeServicePurpose(source.url, source.purpose, source.label);
        return (
          <li key={source.id || source.url}>
            <div className="preview-service-main">
              <strong>{source.label || host}</strong>
              <code className="sharing-url">{source.url}</code>
            </div>
            <p className="preview-service-purpose">{purpose}</p>
          </li>
        );
      })}
    </ul>
  );
}
