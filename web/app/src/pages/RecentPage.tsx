import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { EmptyState, LoadError, LoadMoreError } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import type { Paged } from '@/data/music/api';
import { clearDeviceHistory, useDeviceHistory } from '@/data/music/deviceHistory';
import type { Track } from '@/data/music/types';
import { youtubeHistory } from '@/data/music/youtube';
import { useYtAuth } from '@/extension/useYtAuth';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';

const tab = 'min-h-10 flex-1 rounded-[8px] px-3 type-callout-emphasized text-secondary aria-pressed:bg-segmented-selected aria-pressed:text-primary';

function OnDevice() {
  const { tracks, enabled, ready } = useDeviceHistory();
  const [confirm, setConfirm] = useState(false);
  if (!ready) return <EmptyState title="Waiting for your profile" detail="Your history will appear when your profile is confirmed." />;
  if (!tracks.length) {
    return <EmptyState title={enabled ? 'No songs played yet' : 'Device history is paused'}
      detail={enabled ? 'Play a song to find it here.' : 'Turn it on in Account & Integrations.'} />;
  }
  return (
    <>
      <div className="mx-(--body-gutter) flex items-center justify-between type-callout text-secondary">
        <span>{enabled ? 'Most recent first' : 'Device history is paused'}</span>
        <button className="min-h-11 font-semibold text-key" onBlur={() => setConfirm(false)}
          onClick={() => confirm ? clearDeviceHistory('tracks') : setConfirm(true)}>
          {confirm ? 'Confirm clear' : 'Clear history'}
        </button>
      </div>
      <TrackList tracks={tracks} variant="playlist" source={{ title: 'Recently Played', type: 'library', id: 'device-history' }} />
    </>
  );
}

// Only request the account's wider watch history when the listener opens it.
function YouTubeHistory({ channel }: { channel: string }) {
  const history = useInfiniteQuery({
    queryKey: ['music', 'youtube-history', channel],
    initialPageParam: null as Paged<Track[]>['next'],
    queryFn: ({ pageParam }) => pageParam ? pageParam() : youtubeHistory(),
    getNextPageParam: (page) => page.next,
    staleTime: 60_000,
  });
  if (history.isError && !history.data) return <LoadError error={history.error} onRetry={() => void history.refetch()} />;
  if (!history.data) return <PlainSkeleton />;
  const tracks = history.data.pages.flatMap((p) => p.data);
  return (
    <>
      <p className="mx-(--body-gutter) py-3 type-callout text-secondary">YouTube watch history can include non-music videos.</p>
      <TrackList tracks={tracks} variant="playlist" source={{ title: 'YouTube History', type: 'library', id: 'recent' }} />
      {!tracks.length && !history.hasNextPage && <EmptyState title="No watch history" />}
      {history.isFetchNextPageError ? <LoadMoreError onRetry={() => void history.fetchNextPage()} /> : history.hasNextPage && (
        <button className="min-h-11 w-full text-key" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
          {history.isFetchingNextPage ? 'Loading…' : 'Show more'}
        </button>
      )}
    </>
  );
}

export default function RecentPage() {
  const auth = useYtAuth();
  const channel = auth.state === 'ready' && auth.auth.signedIn && auth.confirmedIdentity;
  const [account, setAccount] = useState(false);
  return (
    <>
      <PageHeader title="Recently Played" />
      {channel && (
        <div role="group" aria-label="History source" className="mx-(--body-gutter) mt-4 flex rounded-[10px] bg-segmented p-0.5">
          <button className={tab} aria-pressed={!account} onClick={() => setAccount(false)}>On device</button>
          <button className={tab} aria-pressed={account} onClick={() => setAccount(true)}>YouTube</button>
        </div>
      )}
      {channel && account ? <YouTubeHistory channel={channel} /> : <OnDevice />}
    </>
  );
}
