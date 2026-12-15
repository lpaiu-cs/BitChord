import { party, useParty } from '@/party/listenTogether';
import { Infinity as InfinityIcon, MoreHorizontal, X } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Menu, MenuHeader, MenuItem, MenuSeparator } from '@/components/Menu';
import { desktop } from '@/desktop';
import { config } from '@/config';
import { Artwork } from '@/components/music/Artwork';
import { formatDuration } from '@/components/music/links';
import { autoplaySectionStart, type QueueEntry } from '@/playback/queue/timeline';
import { useTurnOnAutomix } from '@/shell/AutomixWarning';
import { CROSSFADE_CHOICES, usePlayer } from '@/state/player';

// Circular buttons match the full-screen player, with AutoPlay in the key colour when on.
const circleButton =
  'grid size-8 pointer-coarse:size-11 flex-none place-items-center rounded-full bg-quinary text-primary transition-colors duration-100 hover:bg-quaternary aria-pressed:text-key';
const list = 'flex flex-col';

type QueueDrag = { from: string; target?: { entryId: string; side: 'before' | 'after' } };

/** A row: 55px, [art] 40px [title] 1fr [right] 44px, gap 12px, radius 6px; a key-colour line where a drag would drop. */
function Row({
  entry,
  at,
  drag,
  setDrag,
  position,
  total,
}: {
  entry: QueueEntry;
  at: number;
  drag: QueueDrag | null;
  setDrag: (drag: QueueDrag | null) => void;
  position: number;
  total: number;
}) {
  const { jumpTo, removeAt, playNext, moveToNext, move } = usePlayer.getState();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const over = drag?.target?.entryId === entry.entryId ? drag.target.side : undefined;
  // Only the final song has no following row to offer a line below it.
  const dropSide = (e: DragEvent<HTMLLIElement>) => {
    if (position !== total) return 'before';
    const { top, height } = e.currentTarget.getBoundingClientRect();
    return e.clientY > top + height / 2 ? 'after' : 'before';
  };
  const close = useCallback(() => setAnchor(null), []);
  const { track } = entry;

  return (
    <li
      className="group/row relative grid h-[55px] grid-cols-[40px_minmax(0,1fr)_44px] items-center gap-x-3 rounded-row px-2.5 [contain:layout_style] [content-visibility:auto] [contain-intrinsic-size:auto_55px] hover:bg-quinary data-dragging:opacity-40 data-over:before:absolute data-over:before:inset-x-2.5 data-[over=before]:before:-top-px data-[over=after]:before:bottom-0 data-over:before:border-t-2 data-over:before:border-t-key"
      aria-posinset={position}
      aria-setsize={total}
      data-over={over}
      data-dragging={drag?.from === entry.entryId || undefined}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', track.title);
        setDrag({ from: entry.entryId });
      }}
      onDragEnd={() => setDrag(null)}
      onDragOver={(e) => {
        if (!drag || drag.from === entry.entryId) return;
        e.preventDefault();
        const side = dropSide(e);
        if (side !== over) setDrag({ from: drag.from, target: { entryId: entry.entryId, side } });
      }}
      onDragLeave={(e) => {
        if (!drag || !over || (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) return;
        setDrag({ from: drag.from });
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (!drag) return;
        const side = over ?? dropSide(e);
        move(drag.from, side === 'after' ? { after: entry.entryId } : { before: entry.entryId });
        setDrag(null);
      }}
      onDoubleClick={(e) => {
        if (!(e.target as Element).closest('button')) jumpTo(at);
      }}
    >
      <div className="relative size-10">
        <Artwork src={track.thumbnail} displayWidth={40} radius="var(--radius-artwork-small)" />
        {/* Touch uses the menu; keep the entire artwork as a play target. */}
        {!config.ios && (
          <button
            className="absolute -top-1.5 -left-1.5 hidden size-[22px] place-items-center rounded-full bg-thick-material text-primary shadow-[0_1px_3px_#0004] [backdrop-filter:blur(10px)] group-hover/row:grid"
            aria-label={`Remove ${track.title}`}
            onClick={() => removeAt(at)}
          >
            <X size={12} strokeWidth={3} />
          </button>
        )}
      </div>
      <button
        className={`flex h-full min-w-0 flex-col justify-center text-start ${config.ios ? 'before:absolute before:inset-y-0 before:left-0 before:w-[62px]' : ''}`}
        onClick={() => jumpTo(at)}
        aria-label={`Play ${track.title}`}
      >
        <span className="w-full sm:truncate max-sm:line-clamp-2 type-body text-primary max-sm:leading-4!">{track.title}</span>
        <span className="w-full truncate type-body text-secondary max-sm:leading-4!">{track.artists.map((a) => a.name).join(', ')}</span>
      </button>
      <div className="relative grid items-center justify-items-end">
        <span className="type-body tabular-nums text-secondary group-hover/row:invisible group-has-[[data-open]]/row:invisible pointer-coarse:invisible">{formatDuration(track.durationSec)}</span>
        <button
          className="absolute inset-y-0 right-0 my-auto hidden size-7 pointer-coarse:size-11 place-items-center rounded-full text-key group-hover/row:grid data-open:grid pointer-coarse:grid"
          aria-label={`More options for ${track.title}`}
          aria-haspopup="menu"
          aria-expanded={anchor !== null}
          data-open={anchor !== null || undefined}
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
      {anchor && (
        <Menu anchor={anchor} onClose={close} label={track.title}>
          <MenuItem onSelect={() => (close(), jumpTo(at))}>Play Now</MenuItem>
          <MenuItem
            onSelect={() => {
              close();
              if (config.ios && !useParty.getState().code) return moveToNext(at);
              removeAt(at);
              playNext([track], entry.source);
            }}
          >
            Play Next
          </MenuItem>
          {config.ios && position > 1 && (
            <MenuItem onSelect={() => (close(), move(entry.entryId, { offset: -1 }))}>Move Up</MenuItem>
          )}
          {config.ios && position < total && (
            <MenuItem onSelect={() => (close(), move(entry.entryId, { offset: 1 }))}>Move Down</MenuItem>
          )}
          <MenuSeparator />
          <MenuItem destructive onSelect={() => (close(), removeAt(at))}>
            Remove from Up Next
          </MenuItem>
        </Menu>
      )}
    </li>
  );
}

type Song = { entry: QueueEntry; at: number };
type Section = { heading: string; autoplay: boolean };

/** Include section headers in the virtual list so rows stay aligned
 * across the boundary between the manual queue, album and AutoPlay. */
function PhoneQueue({ upcoming, renderRow }: { upcoming: Song[]; renderRow: (song: Song) => ReactNode }) {
  const scroll = useRef<HTMLDivElement>(null);
  const items = useMemo(() => {
    const result: (Song | Section)[] = [];
    let previous: QueueEntry['tier'] | undefined;
    for (const song of upcoming) {
      const { tier, source } = song.entry;
      if (tier !== previous) {
        const heading = tier === 'user' ? 'Added by you' : tier === 'autoplay' ? 'AutoPlay' : source?.title ?? 'Up Next';
        result.push({ heading, autoplay: tier === 'autoplay' });
        previous = tier;
      }
      result.push(song);
    }
    return result;
  }, [upcoming]);
  const virtual = upcoming.length >= 60;
  const virtualizer = useVirtualizer({
    count: virtual ? items.length : 0,
    getScrollElement: () => scroll.current,
    getItemKey: useCallback((i: number) => {
      const item = items[i]!;
      return 'entry' in item ? item.entry.entryId : `section-${i}`;
    }, [items]),
    estimateSize: (i) => 'entry' in items[i]! ? 55 : 36,
    overscan: 8,
  });
  const visible = virtualizer.getVirtualItems();
  const first = visible[0];
  const last = visible[visible.length - 1];
  const rows = virtual ? items.slice(first?.index ?? 0, last ? last.index + 1 : 0) : items;
  return (
    <div ref={scroll} data-queue-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-[120px]">
      <ol className="m-0 list-none p-0" style={virtual ? { paddingTop: first?.start ?? 0, paddingBottom: virtualizer.getTotalSize() - (last?.end ?? 0) } : undefined}>
        {rows.map((item, i) => 'entry' in item ? renderRow(item) : (
          <li key={`section-${(first?.index ?? 0) + i}`} role="presentation">
            <h4 className="my-0 flex h-9 items-center gap-1.5 px-2.5 type-callout-emphasized text-secondary">
              {item.autoplay && <InfinityIcon size={14} strokeWidth={2.4} />}
              <span className="truncate">{item.heading}</span>
              {item.autoplay && <span className="type-callout">· Similar songs from YouTube</span>}
            </h4>
          </li>
        ))}
      </ol>
    </div>
  );
}

const hasWindowControls = Boolean(desktop?.windowControls && desktop.platform !== 'darwin');

/** Apple's Up Next (report §7), over the three-tier queue: what's next, then AutoPlay's section. */
export function UpNext({ sidePanel = false }: { sidePanel?: boolean }) {
  const queue = usePlayer((s) => s.queue);
  const index = usePlayer((s) => s.index);
  const localAutoplay = usePlayer((s) => s.autoplay);
  // In a party AutoPlay is the party's setting (Autoplay.autoplayEnabledFor).
  const inParty = useParty((s) => !!s.code);
  const playlistPage = usePlayer((s) => inParty ? null : s.playlistPage);
  const partyAutoplay = useParty((s) => s.playback.autoplayEnabled);
  const autoplay = inParty ? partyAutoplay : localAutoplay;
  const repeat = usePlayer((s) => s.repeat);
  const crossfadeSec = usePlayer((s) => s.crossfadeSec);
  const automix = usePlayer((s) => s.automix);
  const { clearUpNext, setAutoplay, setCrossfade } = usePlayer.getState();
  const automixWarning = useTurnOnAutomix();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [drag, setDrag] = useState<QueueDrag | null>(null);
  const close = useCallback(() => setAnchor(null), []);

  const upcoming = useMemo(() => queue.slice(index + 1).map((entry, i) => ({ entry, at: index + 1 + i })), [queue, index]);
  const added = upcoming.reduce((n, { entry }) => n + Number(entry.tier === 'user'), 0);
  const split = config.ios ? 0 : autoplaySectionStart(queue.map((e) => e.tier), index) - index - 1;
  const clear = () => {
    if (!config.ios || window.confirm(`Remove ${added === 1 ? 'the song' : `all ${added} songs`} you added to Up Next?`)) clearUpNext();
  };
  const playingFrom = queue[index]?.source?.title;

  const renderRow = ({ entry, at }: Song) => (
    <Row
      key={entry.entryId}
      entry={entry}
      at={at}
      position={at - index}
      total={upcoming.length}
      drag={drag}
      setDrag={setDrag}
    />
  );

  return (
    <>
      <div className={`flex items-center gap-2 px-5 pb-3 ${sidePanel && hasWindowControls ? 'pt-[52px]' : 'pt-[23px]'}`}>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="type-title-2-emphasized">Up Next</h3>
          {playingFrom && <p className="truncate type-callout text-secondary">Playing from {playingFrom}</p>}
        </div>
        {added > 0 && (
          <button className="mr-1 min-h-11 min-w-11 type-title-3 text-key" onClick={clear} aria-label="Clear songs you added">
            Clear
          </button>
        )}
        <button
          className={circleButton}
          aria-label="AutoPlay"
          title="AutoPlay: keep playing similar music when the queue ends"
          aria-pressed={autoplay}
          onClick={() => (inParty ? party.setAutoplay(!autoplay) : setAutoplay(!autoplay))}
        >
          <InfinityIcon size={18} strokeWidth={2.2} />
        </button>
        {/* Crossfade and Automix blend two tracks by volume, which iOS keeps for itself (state/player.ts). */}
        {!config.ios && (
          <button className={circleButton} aria-label="Playback options" aria-haspopup="menu" onClick={(e) => setAnchor(e.currentTarget)}>
            <MoreHorizontal size={18} />
          </button>
        )}
        {anchor && (
          <Menu anchor={anchor} onClose={close} label="Playback options">
            <MenuHeader>Crossfade</MenuHeader>
            {CROSSFADE_CHOICES.map((seconds) => (
              <MenuItem key={seconds} checked={!automix && crossfadeSec === seconds} onSelect={() => (close(), setCrossfade(seconds))}>
                {seconds === 0 ? 'Off' : `${seconds} seconds`}
              </MenuItem>
            ))}
            <MenuItem checked={automix} onSelect={() => (close(), automixWarning.turnOn())}>
              Automix
            </MenuItem>
          </Menu>
        )}
        {automixWarning.dialog}
      </div>

      {playlistPage && (
        <div className="flex shrink-0 items-center gap-2 px-5 pb-2 type-callout text-secondary">
          <p role="status" className="min-w-0 flex-1">
            {playlistPage.status === 'loading' ? 'Loading more playlist songs…' : 'Couldn’t load more playlist songs.'}
          </p>
          {playlistPage.status === 'error' && (
            <button className="min-h-11 min-w-11 type-callout-emphasized text-key" aria-label="Retry loading playlist songs" onClick={playlistPage.retry}>
              Retry
            </button>
          )}
        </div>
      )}
      {upcoming.length === 0 && !playlistPage ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-20 text-center type-callout text-secondary">
          <p className="type-callout-emphasized">Nothing in Up Next</p>
          <p>
            {autoplay && repeat === 'off' && index >= 0
              ? 'AutoPlay adds similar songs when available.'
              : 'Songs you play next appear here.'}
          </p>
        </div>
      ) : config.ios ? (
        <PhoneQueue key={queue[index]?.entryId} upcoming={upcoming} renderRow={renderRow} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-[120px] [scrollbar-width:thin]">
          <ol className={list}>{upcoming.slice(0, split).map(renderRow)}</ol>
          {split < upcoming.length && (
            <>
              <h4 className="mx-2.5 mt-[18px] mb-0.5 flex items-center gap-1.5 type-callout-emphasized">
                <InfinityIcon size={14} strokeWidth={2.4} /> AutoPlay
              </h4>
              <p className="mx-2.5 mb-2 type-callout text-secondary">Similar music from YouTube Music radio.</p>
              <ol className={list}>{upcoming.slice(split).map(renderRow)}</ol>
            </>
          )}
        </div>
      )}
    </>
  );
}
