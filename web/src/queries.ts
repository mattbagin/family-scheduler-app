import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { addDays, type Bill, type Bootstrap, type Calendar, type Chore, type ChoreForDay, type HubSettings, type LiveTopic, type Occurrence, type Plan, type PrepItem, type Todo, type Weather, type Ymd } from '@shared';
import { api } from './api.ts';

export const useBootstrap = () => useQuery({ queryKey: ['bootstrap'], queryFn: () => api<Bootstrap>('/bootstrap') });

export const useOccurrences = (from: Ymd, to: Ymd, enabled = true) =>
  useQuery({
    queryKey: ['occurrences', from, to],
    queryFn: () => api<Occurrence[]>(`/occurrences?from=${from}&to=${to}`),
    enabled,
    placeholderData: (prev) => prev,
  });

export const usePlans = () => useQuery({ queryKey: ['plans'], queryFn: () => api<Plan[]>('/plans') });
/** Jobs due from one day up to (not including) another, one row per person; just that day by default. */
export const useChores = (from: Ymd, to = addDays(from, 1)) =>
  useQuery({ queryKey: ['chores', from, to], queryFn: () => api<ChoreForDay[]>(`/chores/due?from=${from}&to=${to}`), placeholderData: (prev) => prev });
export const useChoreList = () => useQuery({ queryKey: ['chores', 'list'], queryFn: () => api<Chore[]>('/chores') });
export const useBills = () => useQuery({ queryKey: ['bills'], queryFn: () => api<Bill[]>('/bills') });
export const useTodos = () => useQuery({ queryKey: ['todos'], queryFn: () => api<Todo[]>('/todos') });
/** What to get ready from today on; today's bring notes drop off once their event has started. */
export function usePrep(today: Ymd, to: Ymd, nowMin: number) {
  const q = useQuery({ queryKey: ['prep', today, to], queryFn: () => api<PrepItem[]>(`/prep?from=${today}&to=${to}`), placeholderData: (prev) => prev });
  const items = (q.data ?? []).filter((p) => p.date !== today || p.startMin === null || p.startMin > nowMin);
  return { ...q, data: items };
}
export const useCalendars = () => useQuery({ queryKey: ['calendars'], queryFn: () => api<Calendar[]>('/calendars') });

/** The subscribed calendar an event comes from; undefined for the family's own events. */
export function useFeed(calendarId: number | null | undefined): Calendar | undefined {
  const { data } = useCalendars();
  return calendarId == null ? undefined : data?.find((c) => c.id === calendarId && c.kind === 'ics');
}

export type HubInfo = HubSettings & { photoCount: number | null };
export const useHub = () => useQuery({ queryKey: ['hub'], queryFn: () => api<HubInfo>('/hub-settings'), staleTime: 60_000 });
/** The forecast for the home location (null until one is set). Quietly empty when it can't be reached. */
export const useWeather = () =>
  useQuery({
    queryKey: ['weather'],
    queryFn: () => api<{ weather: Weather | null }>('/weather').then((r) => r.weather),
    refetchInterval: 20 * 60_000,
    staleTime: 10 * 60_000,
    retry: false,
  });
export const usePhotos = (enabled: boolean) =>
  useQuery({ queryKey: ['photos'], queryFn: () => api<string[]>('/photos'), enabled, staleTime: 5 * 60_000 });

const TOPIC_KEYS: Record<LiveTopic, string[][]> = {
  events: [['occurrences'], ['plans'], ['prep']],
  plans: [['plans'], ['occurrences']],
  chores: [['chores']],
  bills: [['bills']],
  members: [['bootstrap'], ['occurrences'], ['plans'], ['chores'], ['calendars'], ['todos'], ['prep']],
  settings: [['bootstrap']],
  calendars: [['calendars']],
  todos: [['todos'], ['prep']],
  nudges: [['nudges']],
  hub: [['hub'], ['weather'], ['photos']],
};

// The server build this page loaded under; a different one later means a deploy happened.
let firstBuild: string | null = null;
let stale = false;
export const isStale = () => stale;

/**
 * Keeps this screen in sync with every other device: the server pushes which topics changed
 * and we refetch those. Reconnects with backoff; returns whether we're connected.
 */
export function useLiveSync(enabled: boolean): boolean {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    let ws: WebSocket | null = null;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let lastSeen = Date.now();
    const connect = () => {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live`);
      lastSeen = Date.now();
      ws.onopen = () => {
        if (retry > 0) qc.invalidateQueries(); // catch up on anything missed while offline
        retry = 0;
        setConnected(true);
      };
      ws.onmessage = (e) => {
        lastSeen = Date.now();
        const msg = JSON.parse(e.data as string) as { type: string; build?: string; topics?: LiveTopic[] };
        if (msg.type === 'hello' && typeof msg.build === 'string' && msg.build !== 'dev') {
          if (firstBuild === null) firstBuild = msg.build;
          else if (msg.build !== firstBuild) stale = true;
        }
        // A nudge just fired somewhere: the banner component decides whether to chime.
        if (msg.type === 'nudge') dispatchEvent(new CustomEvent('hb-nudge', { detail: msg }));
        if (msg.type !== 'changed') return;
        for (const t of msg.topics ?? []) for (const key of TOPIC_KEYS[t] ?? []) qc.invalidateQueries({ queryKey: key });
      };
      ws.onclose = (e) => {
        if (stopped) return;
        if (e.code === 4401) qc.invalidateQueries({ queryKey: ['bootstrap'] }); // signed out elsewhere: show sign-in
        setConnected(false);
        retry++;
        timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(retry, 5)));
      };
    };
    connect();
    // A half-open socket (Wi-Fi drop, router reboot) never closes: after 50 s of silence, start over.
    const reset = () => {
      if (stopped || !ws) return;
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
      setConnected(false);
      clearTimeout(timer);
      retry++;
      connect();
    };
    const watch = setInterval(() => { if (Date.now() - lastSeen > 50_000) reset(); }, 10_000);
    addEventListener('online', reset);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(watch);
      removeEventListener('online', reset);
      ws?.close();
    };
  }, [enabled, qc]);
  return connected;
}
