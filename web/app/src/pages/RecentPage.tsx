import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { EmptyState, LoadError, LoadMoreError } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import type { Paged } from '@/data/music/api';
import { clearDeviceHistory, matchWatchHistory, useDeviceHistory, type ShareState } from '@/data/music/deviceHistory';
import type { Track } from '@/data/music/types';
import { youtubeHistory } from '@/data/music/youtube';
import { useRefreshYtAuth, useYtAuth } from '@/extension/useYtAuth';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';

const tab = 'min-h-11 flex-1 rounded-[8px] px-3 type-callout-emphasized text-secondary aria-pressed:bg-segmented-selected aria-pressed:text-primary';

const shareLabel: Record<ShareState, string> = {
  sent: 'Report sent. Check the YouTube tab to see whether the song appears.',
  unavailable: 'YouTube did not offer history sharing for this song.',
  declined: 'YouTube declined sharing. Automatic reports for this profile have stopped for this session.',
  failed: 'Couldn’t send this play. BitChord won’t resend it.',
  partial: 'The play was sent, but a follow-up report failed.',
};

function OnDevice() {
  const { tracks, enabled, ready, listening } = useDeviceHistory();
  const last = tracks[0] && listening?.[tracks[0].videoId]?.shareState;
  const [confirm, setConfirm] = useState(false);
  const refresh = useRefreshYtAuth();
  if (!ready) return (
    <div className="text-center">
      <EmptyState title="Device history unavailable" detail="BitChord needs to confirm your profile to keep your history separate." />
      <button className="min-h-11 text-key" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
        {refresh.isPending ? 'Checking profile…' : 'Check profile again'}
      </button>
    </div>
  );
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
      {enabled && last && (
        <p role="status" className="mx-(--body-gutter) mb-2 type-callout text-secondary">
          <strong className="text-primary">Latest song · </strong>{shareLabel[last]}
        </p>
      )}
      <TrackList tracks={tracks} variant="playlist" source={{ title: 'Recently Played', type: 'library', id: 'device-history' }} />
    </>
  );
}

// Only request the account's wider watch history when the listener opens it.
function YouTubeHistory({ channel }: { channel: string }) {
  const device = useDeviceHistory();
  const [revision, setRevision] = useState(0);
  const history = useInfiniteQuery({
    // A manual check starts at the newest page, even after "Show more".
    queryKey: ['music', 'youtube-history', channel, revision],
    initialPageParam: null as Paged<Track[]>['next'],
    queryFn: ({ pageParam }) => pageParam ? pageParam() : youtubeHistory(channel.startsWith('session:') ? null : channel),
    getNextPageParam: (page) => page.next,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const tracks = useMemo(() => history.data?.pages.flatMap((p) => p.data) ?? [], [history.data]);
  const ids = useMemo(() => new Set(tracks.map((track) => track.videoId)), [tracks]);
  const local = device.ready && device.enabled ? device.tracks : [];
  const recent = local.slice(0, 10);
  const latest = recent[0];
  const matches = recent.filter((t) => ids.has(t.videoId)).length;
  useEffect(() => {
    if (device.enabled && device.ready && history.data) matchWatchHistory(channel, ids);
  }, [channel, device.enabled, device.ready, history.data, ids]);
  if (history.isError && !history.data) return <LoadError error={history.error} onRetry={() => void history.refetch()} />;
  if (!history.data) return <PlainSkeleton />;
  return (
    <>
      <div className="mx-(--body-gutter) py-3 type-callout text-secondary">
        <div className="flex items-center justify-between gap-3">
          <span role="status" className="font-semibold text-primary">
            {latest ? (ids.has(latest.videoId) ? 'Latest song found in YouTube history' : 'Latest song not in these results')
              : 'YouTube watch history'}
          </span>
          <button className="min-h-11 shrink-0 font-semibold text-key" disabled={history.isFetching}
            onClick={() => setRevision((n) => n + 1)}>Check again</button>
        </div>
        {latest ? (
          <p>{matches} of {recent.length} recent songs match the {tracks.length} loaded entries. A match can be from an earlier play.
            Matching songs can influence on-device picks during this session.</p>
        ) : <p>Watch history can include non-music videos.</p>}
      </div>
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
  // A single confirmed session is sufficient for a live watch-history
  // request. Its temporary key is never used to read or save local data.
  const channel = auth.state === 'ready' && auth.signedSession !== null
    ? auth.confirmedIdentity ?? 'session:' + auth.signedSession : null;
  const [selected, setSelected] = useState<string | null>(null);
  const account = channel !== null && channel === selected;
  return (
    <>
      <PageHeader title="Recently Played" />
      {channel && (
        <div role="group" aria-label="History source" className="mx-(--body-gutter) mt-4 flex rounded-[10px] bg-segmented p-0.5">
          <button className={tab} aria-pressed={!account} onClick={() => setSelected(null)}>On device</button>
          <button className={tab} aria-pressed={account} onClick={() => setSelected(channel)}>YouTube</button>
        </div>
      )}
      {auth.state === 'checking' ? <PlainSkeleton /> : account ? <YouTubeHistory key={channel} channel={channel} /> : <OnDevice key={channel} />}
    </>
  );
}
