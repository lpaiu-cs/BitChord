import { QueryClient } from '@tanstack/react-query';
import { config } from '@/config';
import { isYouTubeAccessDenied } from '@/playback/youtube/access';

/** The app's one query client; modules outside React read cached results from it. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60_000,
      retry: 2,
      refetchOnWindowFocus: false,
    },
  },
});

// A reconnect may repair a transport failure, but cannot approve a refused request.
if (config.ios) {
  queryClient.setQueryDefaults(['music'], {
    retry: (count, error) => count < 2 && !isYouTubeAccessDenied(error),
    refetchOnReconnect: ({ state }) => !isYouTubeAccessDenied(state.error),
  });
}
