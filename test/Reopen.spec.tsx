/* eslint-env es2020 */
import React from 'react';
import {act, fireEvent, render} from '@testing-library/react-native';
import {languageCode} from '../src/api/languages';
import {Player} from '../src/screens/Player';
jest.mock('@amazon-devices/react-native-async-storage__async-storage', () => ({
  multiGet: async () => [],
}));
let mockRemote: (key: {eventType: string; eventKeyAction: number}) => void;
jest.mock('@amazon-devices/react-native-kepler', () => ({
  useComponentInstance: () => ({id: 'test-player'}),
  TVFocusGuideView: require('react-native').View,
  useTVEventHandler: (handler: typeof mockRemote) => {
    mockRemote = handler;
  },
}));
// Simulated minutes take a while on a busy computer.
jest.setTimeout(30000);
type Track = {
  id?: number | string;
  language: string;
  label: string;
  enabled: boolean;
  mode: string;
};
type Events = Record<
  'onPause' | 'onEnded' | 'onError' | 'onPlaying',
  () => void
>;
// Plays like the TV: each address gets a player of its own, which starts after
// `delay` ms, counts from zero and refuses to seek unless the file allows it.
class mockPlayer {
  readyState = 0;
  duration = NaN;
  paused = true;
  seeking = false;
  volume = 1;
  muted = false;
  playbackRate = 1;
  raw = 0;
  events!: Events;
  audioTracks: Track[] = [];
  textTracks: Track[] = [];
  constructor(public src: string) {}
  play = async () => {
    this.paused = false;
  };
  pause = () => {
    this.paused = true;
    this.events.onPause();
  };
  get currentTime() {
    return this.raw;
  }
  set currentTime(target: number) {
    mockTv.seeks.push(target);
    if (mockTv.seeks.length && /mp4|unnamed/.test(this.src)) this.raw = target;
  }
  start() {
    const part = mockTv.parts[this.src];
    this.readyState = 4;
    this.duration = 6000 - (part ?? 0);
    this.raw = part && mockTv.absolute ? part + 0.2 : 0.2;
    this.paused = false;
    const track = (language: string, enabled: boolean) => ({
      language,
      label: language,
      enabled,
      mode: 'disabled',
    });
    this.audioTracks = mockTv.audio?.() ?? [
      track('eng', true),
      track('spa', false),
    ];
    this.textTracks = [track('eng', false), track('por', false)];
  }
}
const mockTv = {
  audio: undefined as undefined | (() => Track[]),
  delay: 1000,
  absolute: false,
  broken: false,
  seeks: [] as number[],
  players: [] as mockPlayer[],
  parts: {} as Record<string, number>,
};
jest.mock('@amazon-devices/react-native-w3cmedia', () => ({
  Video: require('react').forwardRef(
    (props: Events & {src: string}, ref: React.Ref<unknown>) => {
      const {useEffect, useImperativeHandle, useState} = require('react');
      const [player] = useState(() => new mockPlayer(props.src));
      player.events = props;
      useImperativeHandle(ref, () => player);
      useEffect(() => {
        mockTv.players.push(player);
        const timer = setTimeout(() => {
          if (mockTv.broken && mockTv.parts[player.src] !== undefined)
            player.events.onError();
          else player.start();
        }, mockTv.delay);
        return () => clearTimeout(timer);
      }, [player]);
      return null;
    },
  ),
}));
const mockOpenAt = jest.fn();
const mockStop = jest.fn();
jest.mock('@amazon-devices/torrentengine', () => ({
  TorrentEngine: {
    openAt: (...args: unknown[]) => mockOpenAt(...args),
    openStream: () => 'http://127.0.0.1:5000/torrent',
    stopStream: () => mockStop(),
  },
}));
/** The engine: key frames every 4 seconds, an answer after `ms`. */
function engine(ms = 300) {
  let n = 0;
  mockOpenAt.mockImplementation(
    (_address: string, seconds: number) =>
      new Promise((resolve) =>
        setTimeout(() => {
          const url = `http://127.0.0.1:6000/${++n}`;
          const start = Math.floor(seconds / 4) * 4;
          mockTv.parts[url] = start;
          resolve(JSON.stringify({url, start}));
        }, ms),
      ),
  );
}
const refuse = (message: string) =>
  mockOpenAt.mockImplementation(async () => {
    throw new Error(message);
  });

let screen: ReturnType<typeof render>;
let stopped = false;
const record = jest.fn();
async function wait(ms: number) {
  for (let passed = 0; passed < ms; passed += 50)
    await act(async () => {
      jest.advanceTimersByTime(50);
      const player = mockTv.players[mockTv.players.length - 1];
      if (player && player.readyState > 0 && !player.paused)
        player.raw += 0.05 * player.playbackRate;
    });
}
async function tap(name: string) {
  await act(async () => {
    mockRemote({eventType: name, eventKeyAction: 0});
    mockRemote({eventType: name, eventKeyAction: 1});
  });
}
const now = () => mockTv.players[mockTv.players.length - 1];
async function open(
  props: Partial<React.ComponentProps<typeof Player>> = {},
  settle = true,
) {
  stopped = false;
  screen = render(
    <Player
      stream={{url: 'https://example.org/film.mkv'}}
      back={() => {}}
      onPosition={record}
      {...props}
    />,
  );
  if (!settle) return;
  await wait(1500);
  expect(now().readyState).toBe(4);
}
function leave() {
  if (!stopped) screen.unmount();
  stopped = true;
}
beforeEach(() => {
  jest.useFakeTimers();
  Object.assign(mockTv, {
    audio: undefined,
    delay: 1000,
    absolute: false,
    broken: false,
    seeks: [],
    players: [],
    parts: {},
  });
  mockOpenAt.mockReset();
  mockStop.mockReset();
  record.mockReset();
  engine();
});
afterEach(() => {
  leave();
  jest.useRealTimers();
});

it('skips in a Matroska file by opening it again from there', async () => {
  await open();
  await wait(20000);
  await tap('forward');
  await wait(3000);
  expect(mockTv.seeks).toEqual([]);
  const [address, target, from] = mockOpenAt.mock.calls[0];
  expect(address).toBe('https://example.org/film.mkv');
  expect(target - from).toBeGreaterThan(9);
  expect(target - from).toBeLessThan(11);
  expect(now().src).toBe('http://127.0.0.1:6000/1');
  // The next skip builds on the time in the film, not on the part's own clock.
  await tap('forward');
  await wait(3000);
  expect(mockOpenAt.mock.calls[1][0]).toBe('https://example.org/film.mkv');
  expect(mockOpenAt.mock.calls[1][1]).toBeGreaterThan(target + 7);
  expect(mockOpenAt.mock.calls[1][1]).toBeLessThan(target + 14);
  expect(screen.queryByText(/did not skip|Skipping to/)).toBeNull();
});

it('goes back as well, also to before the start of the part', async () => {
  await open({initialTime: 3000});
  await wait(3000);
  await tap('rewind');
  await wait(3000);
  expect(mockTv.parts[now().src]).toBeGreaterThan(2980);
  expect(mockTv.parts[now().src]).toBeLessThan(3000);
});

it('remembers the time in the film and its whole length', async () => {
  const report = jest.fn(async () => {});
  await open({onPlaybackState: report});
  await wait(60000);
  await tap('forward');
  await wait(21000);
  leave();
  const last = report.mock.calls[report.mock.calls.length - 1] as unknown[];
  expect(last[0]).toBe(false);
  expect(last[1]).toBeGreaterThan(80);
  expect(last[2]).toBeCloseTo(6000, 0);
  const [seconds, duration] = record.mock.calls[record.mock.calls.length - 1];
  expect(seconds).toBeGreaterThan(80);
  expect(seconds).toBeLessThan(92);
  expect(duration).toBeCloseTo(6000, 0);
});

it('resumes at the saved position without playing the beginning first', async () => {
  await open({initialTime: 3054}, false);
  await wait(200);
  expect(screen.getByText(/Resuming at 00:50:54/)).toBeTruthy();
  expect(mockTv.players).toHaveLength(0);
  await wait(3000);
  expect(mockOpenAt.mock.calls).toEqual([
    ['https://example.org/film.mkv', 3054, -1],
  ]);
  expect(mockTv.players.map((p) => p.src)).toEqual(['http://127.0.0.1:6000/1']);
  expect(mockTv.seeks).toEqual([]);
  expect(screen.queryByText(/Resuming at/)).toBeNull();
  leave();
  const [seconds] = record.mock.calls[record.mock.calls.length - 1];
  expect(seconds).toBeGreaterThanOrEqual(3052);
  expect(seconds).toBeLessThan(3056);
});

it('follows a player that keeps to the times in the file', async () => {
  mockTv.absolute = true;
  await open({initialTime: 3054});
  await wait(3000);
  leave();
  const [seconds, duration] = record.mock.calls[record.mock.calls.length - 1];
  expect(seconds).toBeGreaterThanOrEqual(3052);
  expect(seconds).toBeLessThan(3060);
  expect(duration).toBeCloseTo(6000, 0);
});

it('leaves MP4 files to the player', async () => {
  await open({stream: {url: 'https://example.org/film.mp4'}, initialTime: 600});
  await wait(3000);
  await tap('forward');
  await wait(3000);
  expect(mockOpenAt).not.toHaveBeenCalled();
  expect(mockTv.seeks).toHaveLength(2);
  expect(mockTv.seeks[0]).toBe(600);
  expect(mockTv.players).toHaveLength(1);
});

it('asks only once about a file of another kind', async () => {
  refuse('not a Matroska file');
  await open({stream: {url: 'https://example.org/unnamed'}});
  await tap('forward');
  await wait(3000);
  await tap('forward');
  await wait(3000);
  expect(mockOpenAt).toHaveBeenCalledTimes(1);
  expect(mockTv.seeks).toHaveLength(2);
  expect(mockTv.seeks[1]).toBeGreaterThan(20);
});

it('follows only the last of several skips', async () => {
  engine(2000);
  await open();
  await wait(30000);
  for (let i = 0; i < 3; i++) {
    await tap('forward');
    await wait(700);
  }
  const target = mockOpenAt.mock.calls[2][1];
  expect(target).toBeGreaterThan(60);
  await wait(1000);
  expect(screen.getByText(/Skipping to 00:01:0/)).toBeTruthy();
  await wait(4000);
  expect(mockTv.players).toHaveLength(2);
  expect(mockTv.parts[now().src]).toBe(Math.floor(target / 4) * 4);
  expect(screen.queryByText(/Skipping to/)).toBeNull();
});

it('keeps the sound, subtitles, speed and pause that were chosen', async () => {
  await open({
    audioLanguage: languageCode('spa'),
    subtitleLanguage: languageCode('por'),
    captions: true,
  });
  await wait(2000);
  expect(now().audioTracks.map((t) => t.enabled)).toEqual([false, true]);
  fireEvent.press(screen.getByLabelText('Playback speed'));
  fireEvent.press(screen.getByText('1.5×'));
  await act(async () => now().pause());
  await tap('forward');
  await wait(4000);
  expect(mockTv.players).toHaveLength(2);
  expect(now().audioTracks.map((t) => t.enabled)).toEqual([false, true]);
  expect(now().textTracks.map((t) => t.mode)).toEqual(['disabled', 'showing']);
  expect(now().playbackRate).toBe(1.5);
  expect(now().paused).toBe(true);
});

it('keeps playing and says so when a later skip cannot be done', async () => {
  await open();
  await tap('forward');
  await wait(3000);
  refuse('the source could not be reached');
  const playing = now();
  await tap('forward');
  await wait(1000);
  expect(screen.getByText(/did not skip/)).toBeTruthy();
  expect(now()).toBe(playing);
  expect(playing.paused).toBe(false);
  await wait(9000);
  expect(screen.queryByText(/did not skip/)).toBeNull();
});

it('returns to the source itself if a part cannot be played', async () => {
  await open({initialTime: 0});
  await wait(30000);
  mockTv.broken = true;
  await tap('forward');
  await wait(4000);
  expect(now().src).toBe('https://example.org/film.mkv');
  expect(screen.queryByText(/could not be played/)).toBeNull();
  expect(screen.getByText(/Resuming at 00:00:4/)).toBeTruthy();
});

it('ignores what a replaced player still reports', async () => {
  const back = jest.fn();
  await open({back});
  await wait(5000);
  const before = now();
  await tap('forward');
  await wait(3000);
  expect(now()).not.toBe(before);
  await act(async () => {
    before.events.onEnded();
    before.events.onError();
    before.events.onPause();
  });
  expect(back).not.toHaveBeenCalled();
  expect(screen.queryByText(/could not be played/)).toBeNull();
});

it('gives a torrent more time to find the saved position', async () => {
  let asked = 0;
  mockOpenAt.mockImplementation(async (_: string, seconds: number) => {
    if (++asked < 3) throw new Error('the source could not be reached');
    mockTv.parts['http://127.0.0.1:6000/t'] = seconds;
    return JSON.stringify({url: 'http://127.0.0.1:6000/t', start: seconds});
  });
  await open({stream: {infoHash: 'a'.repeat(40)}, initialTime: 900});
  expect(asked).toBe(3);
  expect(mockOpenAt.mock.calls[0][0]).toBe('http://127.0.0.1:5000/torrent');
  expect(mockTv.parts[now().src]).toBe(900);
});

it('stops the engine when the viewer leaves', async () => {
  await open();
  leave();
  expect(mockStop).not.toHaveBeenCalled();
  await open();
  await tap('forward');
  await wait(600);
  leave();
  expect(mockStop).toHaveBeenCalledTimes(1);
  await wait(2000);
});

it('plays only the audio track that was chosen', async () => {
  await open();
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  fireEvent.press(screen.getByText('spa'));
  expect(now().audioTracks.map((t) => t.enabled)).toEqual([false, true]);
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  fireEvent.press(screen.getByText('✓  spa'));
  expect(now().audioTracks.map((t) => t.enabled)).toEqual([false, true]);
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  fireEvent.press(screen.getByText('eng'));
  expect(now().audioTracks.map((t) => t.enabled)).toEqual([true, false]);
});

it('changes the volume with left and right on the volume bar', async () => {
  engine();
  await open();
  const bar = screen.getByLabelText('Volume');
  fireEvent(bar, 'focus');
  expect(screen.getByText('Volume 100% · OK to change')).toBeTruthy();
  fireEvent.press(bar);
  for (let i = 0; i < 4; i++) await tap('left');
  expect(now().volume).toBeCloseTo(0.6);
  await tap('right');
  expect(now().volume).toBeCloseTo(0.7);
  expect(screen.getByText(/Volume 70%/)).toBeTruthy();
  for (let i = 0; i < 9; i++) await tap('left');
  expect([now().volume, now().muted]).toEqual([0, true]);
  await tap('right');
  expect([now().volume, now().muted]).toEqual([0.1, false]);
  // Neither the film nor the engine was asked to move.
  expect(mockOpenAt).not.toHaveBeenCalled();
  expect(mockTv.seeks).toEqual([]);
  fireEvent.press(bar);
  await tap('left');
  expect(now().volume).toBeCloseTo(0.1);
  // A skip keeps the chosen volume.
  fireEvent(bar, 'blur');
  await tap('forward');
  await wait(4000);
  expect(mockTv.players).toHaveLength(2);
  expect([now().volume, now().muted]).toEqual([0.1, false]);
});

// A list that repeats its first track: 0, 0, 1.
function listedTwice(languages: string[], labels = languages) {
  const on = languages.map((_, i) => i === 0);
  const track = (id: number) => ({
    id,
    language: languages[id],
    label: labels[id],
    mode: 'disabled',
    get enabled() {
      return on[id];
    },
    set enabled(value: boolean) {
      on[id] = value;
    },
  });
  mockTv.audio = () => [track(0), track(0), track(1)];
  return on;
}

it('lists each audio track once and switches between them', async () => {
  const on = listedTwice(['eng', 'spa'], ['', '']);
  await open();
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  expect(screen.getByText('✓  English')).toBeTruthy();
  expect(screen.getAllByText(/English|Spanish/)).toHaveLength(2);
  fireEvent.press(screen.getByText('Spanish'));
  expect(on).toEqual([false, true]);
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  fireEvent.press(screen.getByText('English'));
  expect(on).toEqual([true, false]);
});

it('finds the preferred language by the track name as well', async () => {
  const on = listedTwice(['', ''], ['English 5.1', 'Spanish (Latin America)']);
  await open({audioLanguage: languageCode('spa')});
  await wait(1000);
  expect(on).toEqual([false, true]);
});

// The engine lists three audio tracks of the file and plays the one asked for.
const engineTracks = [
  {track: 1, language: 'eng'},
  {track: 3, language: 'spa', name: 'Latino'},
  {track: 4, language: 'fr-CA'},
];
function audioFromEngine() {
  engine();
  const plain = mockOpenAt.getMockImplementation()!;
  mockOpenAt.mockImplementation(
    async (address: string, seconds: number, from: number) => {
      if (address.endsWith('#stremio-tracks'))
        return JSON.stringify({url: '', start: 0, audio: engineTracks});
      const asked = /#stremio-audio=(\d+)$/.exec(address);
      const found = JSON.parse(
        await plain(address.replace(/#stremio-.*$/, ''), seconds, from),
      );
      return JSON.stringify({
        ...found,
        audio: engineTracks,
        chosen: asked ? Number(asked[1]) : 1,
      });
    },
  );
}

it('switches the language through the engine when the TV player lists none', async () => {
  mockTv.audio = () => [];
  audioFromEngine();
  await open();
  await wait(5000);
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  await wait(200);
  expect(mockOpenAt.mock.calls[0][0]).toBe(
    'https://example.org/film.mkv#stremio-tracks',
  );
  expect(screen.getByText('✓  English')).toBeTruthy();
  expect(screen.getByText('French')).toBeTruthy();
  fireEvent.press(screen.getByText('Spanish · Latino'));
  await wait(3000);
  const [address, target, from] = mockOpenAt.mock.calls[1];
  expect(address).toBe('https://example.org/film.mkv#stremio-audio=3');
  expect(target).toBeGreaterThan(4);
  expect(target).toBeLessThan(8);
  expect(from).toBe(-1);
  expect(now().src).toBe('http://127.0.0.1:6000/1');
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  expect(screen.getByText('✓  Spanish · Latino')).toBeTruthy();
  fireEvent.press(screen.getByText('Close'));
  // A skip keeps the language.
  await tap('forward');
  await wait(3000);
  expect(mockOpenAt.mock.calls[2][0]).toBe(
    'https://example.org/film.mkv#stremio-audio=3',
  );
  expect(mockOpenAt).toHaveBeenCalledTimes(3);
});

it('plays the preferred language through the engine', async () => {
  mockTv.audio = () => [];
  audioFromEngine();
  await open({audioLanguage: languageCode('fre')});
  await wait(4000);
  expect(mockOpenAt.mock.calls.map((call) => call[0])).toEqual([
    'https://example.org/film.mkv#stremio-tracks',
    'https://example.org/film.mkv#stremio-audio=4',
  ]);
  expect(mockOpenAt.mock.calls[1][2]).toBe(-1);
  expect(now().src).toBe('http://127.0.0.1:6000/1');
});

it('asks again for the audio tracks when the menu is opened again', async () => {
  mockTv.audio = () => [];
  refuse('the source could not be reached');
  await open();
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  expect(screen.getByText('Looking for audio tracks…')).toBeTruthy();
  await wait(200);
  expect(screen.getByText('Default audio track')).toBeTruthy();
  expect(mockOpenAt).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByText('Close'));
  audioFromEngine();
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  await wait(200);
  expect(screen.getByText('✓  English')).toBeTruthy();
});

it('keeps the language when the engine cannot change it', async () => {
  mockTv.audio = () => [];
  audioFromEngine();
  await open();
  await wait(5000);
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  await wait(200);
  refuse('the source could not be reached');
  fireEvent.press(screen.getByText('French'));
  await wait(2000);
  expect(screen.getByText(/could not change the audio language/)).toBeTruthy();
  expect(screen.queryByText(/did not skip/)).toBeNull();
  // The film was left alone and the engine is not asked over and over.
  expect(mockOpenAt).toHaveBeenCalledTimes(2);
  expect(mockTv.players).toHaveLength(1);
  expect(mockTv.seeks).toEqual([]);
  // Choosing it again tries again.
  audioFromEngine();
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  expect(screen.getByText('✓  English')).toBeTruthy();
  fireEvent.press(screen.getByText('French'));
  await wait(3000);
  expect(now().src).toBe('http://127.0.0.1:6000/1');
});

it('shows no language as chosen after returning to the source itself', async () => {
  mockTv.audio = () => [];
  audioFromEngine();
  await open();
  await wait(5000);
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  await wait(200);
  mockTv.broken = true;
  fireEvent.press(screen.getByText('French'));
  await wait(6000);
  expect(now().src).toBe('https://example.org/film.mkv');
  fireEvent.press(screen.getByLabelText('Audio tracks'));
  expect(screen.queryByText('✓  French')).toBeNull();
  expect(screen.getByText('Default audio track')).toBeTruthy();
});
