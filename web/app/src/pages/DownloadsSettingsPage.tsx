import { Download } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { DOWNLOAD_QUALITIES, setDownloadSettings, useDownloadSettings, type DownloadQuality } from '@/playback/download';
import { Select } from '@/components/Select';
import { settingsUi } from './settingsStyles';

/** Downloads: which copy a saved song is. */
export default function DownloadsSettingsPage() {
  const quality = useDownloadSettings((s) => s.quality);

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Downloads" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <label className={settingsUi.controlRow}>
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <Download size={18} />
            </span>
            <span className={settingsUi.rowLabel}>Download Quality</span>
            <Select label="Download Quality" value={quality} options={DOWNLOAD_QUALITIES} onChange={(value) => setDownloadSettings({ quality: value as DownloadQuality })} />
          </label>
        </section>
      </div>
    </div>
  );
}
