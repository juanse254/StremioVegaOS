import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  BackHandler,
  FlatList,
  ScrollView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  TVFocusGuideView,
  useComponentInstance,
  useTVEventHandler,
} from '@amazon-devices/react-native-kepler';
import {
  Video,
  type AudioTrack,
  type TextTrack,
} from '@amazon-devices/react-native-w3cmedia';
import {TorrentEngine} from '@amazon-devices/torrentengine';
import Storage from '@amazon-devices/react-native-async-storage__async-storage';
import {languageCode, languageName} from '../api/languages';
import {skipControls, type SkipCommands} from '../api/skipControls';
import {streamLanguages} from '../api/streamLanguages';
import {watchedEpisodes} from '../api/watched';
import {
  movieTextTracks,
  MovieTextTrack,
  sampleAt,
  sampleText,
} from '../api/mp4Captions';
import {Cue, parseCaptions, embeddedCaptionReader} from '../api/captions';
import {
  Stream,
  magnet,
  resumeSources,
  mp4Source,
  seekableSource,
  subtitles,
  Subtitle,
  Addon,
  Meta,
} from '../api/stremio';
import {PlayerControl, MenuItem} from '../components/PlayerControl';
import {CastMenu} from '../components/CastMenu';
import {EpisodeCatalog} from '../components/EpisodeCatalog';
import formatTime from './formatTime';
import {dp} from '../components/tv';

type Props = {
  stream: Stream;
  streams?: Stream[];
  autoResumeSource?: boolean;
  onStream?: (s: Stream, offset: number) => void;
  episodes?: Meta['videos'];
  countdown?: number;
  addons?: Addon[];
  mediaType?: string;
  audioLanguage?: string;
  subtitleLanguage?: string;
  watchedField?: string;
  progress?: {videoId: string; offset: number; duration: number};
  episodeHistory?: ReadonlyMap<
    string,
    {videoId: string; offset: number; duration: number}
  >;
  episodeId?: string;
  onEpisode?: (id: string, automatic?: boolean) => void;
  back: () => void;
  captions?: boolean;
  seek?: number;
  title?: string;
  initialTime?: number;
  onPlaybackState?: (
    playing: boolean,
    seconds: number,
    duration: number,
  ) => Promise<void>;
  onPosition?: (seconds: number, duration: number, finished?: boolean) => void;
};
type EngineAudio = {track: number; language: string; name?: string};
/** The language and name of an audio track that the engine listed. */
function engineLabel(t: EngineAudio, n: number) {
  const language =
    t.language && t.language !== 'und' ? languageName(t.language) : '';
  if (
    t.name &&
    language &&
    !t.name.toLowerCase().includes(language.toLowerCase())
  )
    return `${language} · ${t.name}`;
  return t.name || language || 'Track ' + (n + 1);
}

export function Player({
  stream,
  back,
  captions = true,
  seek = 10,
  title,
  initialTime = 0,
  onPosition,
  onPlaybackState,
  streams = [],
  onStream,
  autoResumeSource = false,
  episodes = [],
  episodeId,
  onEpisode,
  countdown = 10,
  addons,
  mediaType,
  audioLanguage,
  subtitleLanguage,
  watchedField,
  progress,
  episodeHistory,
}: Props) {
  const componentInstance = useComponentInstance();
  const {width, height} = useWindowDimensions(),
    video = useRef<Video>(null);
  const [src, setSrc] = useState(''),
    [notice, say] = useState('Opening stream…'),
    [paused, setPaused] = useState(true);
  const [visible, show] = useState(true),
    [activity, tickle] = useState(0);
  const [pos, setPos] = useState(0),
    [duration, setDuration] = useState(0);
  type Panel =
    | 'Audio'
    | 'Subtitles'
    | 'Playback speed'
    | 'Streams'
    | 'Episodes'
    | 'Cast'
    | 'Options';
  const [panel, setPanel] = useState<Panel>();
  const [scale, setScale] = useState<'fit' | 'fill'>('fit');
  const [volume, setVolume] = useState(1);
  const [slider, setSlider] = useState<'seek' | 'volume'>();
  // Left and right change the volume while this is on.
  const [adjusting, setAdjusting] = useState(false);
  const volumeNow = useRef(1);
  useEffect(() => {
    if (!visible) setAdjusting(false);
  }, [visible]);
  const ordered = React.useMemo(
    () =>
      [...episodes].sort(
        (a, b) =>
          (a.season ?? 1) - (b.season ?? 1) ||
          (a.episode ?? 0) - (b.episode ?? 0),
      ),
    [episodes],
  );
  const currentIndex = ordered.findIndex((v) => v.id === episodeId);
  const next =
    currentIndex < 0
      ? undefined
      : ordered
          .slice(currentIndex + 1)
          .find((v) => !v.released || !(Date.parse(v.released) > Date.now()));
  const seen = React.useMemo(() => {
    try {
      return watchedEpisodes(ordered, watchedField).watched;
    } catch {
      return new Set<string>();
    }
  }, [ordered, watchedField]);
  const automaticTracks = useRef({audio: false, subtitles: false});
  const [cancelled, cancelNext] = useState(false);
  const autoNext = next && currentIndex >= 0 && countdown > 0 && !cancelled;
  const onFinish = useRef<() => void>(() => {});
  onFinish.current = () => {
    if (autoNext && next && onEpisode) onEpisode(next.id, true);
    else back();
  };
  const [extra, setExtra] = useState<Subtitle[]>([]);
  const [subStatus, setSubStatus] = useState('');
  const [external, setExternal] = useState<Subtitle>();
  const [cues, setCues] = useState<Cue[]>([]);
  const [clock, setClock] = useState(0);
  const [embeddedTrack, setEmbeddedTrack] = useState<TextTrack>();
  const [embeddedText, setEmbeddedText] = useState<string>();
  const [movieTracks, setMovieTracks] = useState<MovieTextTrack[]>();
  const [movieTrack, setMovieTrack] = useState<MovieTextTrack>();
  const [movieText, setMovieText] = useState('');
  useEffect(() => {
    if (
      !src ||
      movieTracks ||
      video.current?.textTracks?.length ||
      panel !== 'Subtitles'
    )
      return;
    const controller = new AbortController();
    movieTextTracks(src, controller.signal)
      .then((tracks) => {
        if (!controller.signal.aborted) setMovieTracks(tracks);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setMovieTracks([]);
          setSubStatus('Could not read embedded subtitles from this source.');
        }
      });
    return () => controller.abort();
  }, [src, panel, movieTracks]);
  // Vega's player cannot seek in Matroska files. The engine can offer the same
  // film from another point on instead, and the player then opens that part.
  const [part, setPart] = useState<{url: string; start: number}>();
  const address = part?.url ?? src;
  const opened = useRef('');
  // Added to the player's clock to get the time in the film.
  const offset = useRef(0);
  const offsetKnown = useRef(true);
  // Where the part begins, which its own length leaves out.
  const partStart = useRef(0);
  const reopening = useRef<'finding' | 'loading' | undefined>(undefined);
  const turn = useRef(0);
  const engineUsed = useRef(false);
  const partWorked = useRef(false);
  // Sources for which the player's own seeking is the one to use.
  const seekable = useRef(
    typeof TorrentEngine.openAt !== 'function' || seekableSource(stream),
  );
  // What the viewer had chosen, to choose it again after reopening.
  const kept = useRef({paused: false, audio: -1, text: -1});
  // Audio tracks of a Matroska file, from the engine. The TV's player lists
  // none for a file it plays from an address, so the engine puts the chosen
  // track first, which is the one the player plays.
  const [engineAudio, setEngineAudio] = useState<{
    tracks: EngineAudio[];
    chosen: number;
  }>();
  const [findingAudio, setFindingAudio] = useState(false);
  const audioWanted = useRef(0);
  const audioAsked = useRef(0);
  const audioSource = useRef('');
  const audioFailed = useRef(false);
  useEffect(() => {
    setEngineAudio(undefined);
    setFindingAudio(false);
    audioFailed.current = false;
    audioWanted.current = audioAsked.current = 0;
    audioSource.current = '';
  }, [src]);
  useEffect(() => {
    if (!engineAudio || audioWanted.current || !audioLanguage) return;
    if (automaticTracks.current.audio) return;
    automaticTracks.current.audio = true;
    const name = languageName(audioLanguage).toLowerCase();
    const match = engineAudio.tracks.find(
      (t) =>
        languageCode(t.language) === audioLanguage ||
        (!!t.name && t.name.toLowerCase().includes(name)),
    );
    // The player's clock opens it again with this one.
    if (match && match.track !== engineAudio.chosen)
      audioWanted.current = match.track;
  }, [engineAudio, audioLanguage]);
  useLayoutEffect(() => {
    opened.current = address;
    partStart.current = offset.current = part?.start ?? 0;
    offsetKnown.current = !part;
    if (part && reopening.current === 'finding') reopening.current = 'loading';
  }, [address, part]);
  useEffect(
    () => () => {
      turn.current++;
    },
    [],
  );
  const filmTime = (v: Video) => v.currentTime + offset.current;
  function filmLength(v: Video) {
    if (Number.isFinite(v.duration) && v.duration > 0)
      return v.duration + partStart.current;
    // Known from before while the film is being opened again.
    return partStart.current > 0 ? latest.current.duration : v.duration;
  }
  /** Asks for the film from `target` on; `from` tells where the viewer is. */
  async function findPart(source: string, target: number, from: number) {
    if (seekable.current) return undefined;
    engineUsed.current = true;
    audioAsked.current = audioWanted.current;
    const asked = audioAsked.current
      ? `${source}#stremio-audio=${audioAsked.current}`
      : source;
    try {
      const found = JSON.parse(await TorrentEngine.openAt(asked, target, from));
      if (typeof found.url !== 'string' || !Number.isFinite(found.start))
        return undefined;
      partWorked.current = true;
      noteEngineAudio(found);
      return found as {url: string; start: number};
    } catch (e) {
      if (/not a Matroska|from the middle/.test(String(e)))
        seekable.current = true;
      return undefined;
    }
  }
  const [delay, setDelay] = useState(0);
  const [size, setSize] = useState(18);
  const [heightPercent, setHeightPercent] = useState(12);
  useEffect(() => {
    let live = true;
    Storage.multiGet(['captionSize', 'captionHeight'])
      .then((pairs) => {
        if (!live) return;
        const values = Object.fromEntries(pairs);
        if ([14, 16, 18, 20, 22, 24, 26].includes(Number(values.captionSize)))
          setSize(Number(values.captionSize));
        if ([6, 12, 18, 24, 30].includes(Number(values.captionHeight)))
          setHeightPercent(Number(values.captionHeight));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  function changeSize() {
    const value = size >= 26 ? 14 : size + 2;
    setSize(value);
    Storage.setItem('captionSize', String(value)).catch(() =>
      setSubStatus('Could not save subtitle size.'),
    );
  }
  function changeHeight() {
    const value = heightPercent >= 30 ? 6 : heightPercent + 6;
    setHeightPercent(value);
    Storage.setItem('captionHeight', String(value)).catch(() =>
      setSubStatus('Could not save subtitle position.'),
    );
  }
  const subtitleRequest = useRef<AbortController | null>(null);
  useEffect(() => () => subtitleRequest.current?.abort(), []);
  useEffect(() => {
    if (panel !== 'Subtitles') return;
    let live = true;
    const embedded = stream.subtitles || [];
    setExtra(embedded);
    if (!addons || !mediaType || !episodeId) return;
    setSubStatus('Looking for subtitles…');
    subtitles(addons, mediaType, episodeId)
      .then((found) => {
        if (!live) return;
        const unique = new Map(
          [...embedded, ...found].map((sub) => [sub.url, sub]),
        );
        setExtra(
          [...unique.values()].sort(
            (a, b) =>
              Number(languageCode(b.lang) === subtitleLanguage) -
              Number(languageCode(a.lang) === subtitleLanguage),
          ),
        );
        setSubStatus('');
      })
      .catch(() => {
        if (live) setSubStatus('Subtitle providers could not be reached.');
      });
    return () => {
      live = false;
    };
  }, [panel, addons, mediaType, episodeId, stream, subtitleLanguage]);
  useEffect(() => {
    if (!external && !embeddedTrack && !movieTrack) return;
    const embeddedCaptionAt = embeddedCaptionReader();
    let first: unknown;
    let shift = 0;
    const timer = setInterval(() => {
      const raw = video.current?.currentTime || 0;
      const time = raw + offset.current;
      if (embeddedTrack) {
        const list = embeddedTrack.cues as unknown as Parameters<
          typeof embeddedCaptionAt
        >[0];
        // After a reopening, cues can be timed from there or from the beginning.
        if (list?.[0] && list[0] !== first) {
          first = list[0];
          const start = list[0].startTime;
          shift =
            Math.abs(start - time) < Math.abs(start - raw) ? offset.current : 0;
        }
        const text = list
          ? embeddedCaptionAt(list, raw + shift - delay)
          : undefined;
        setEmbeddedText(text);
      } else setClock(time);
    }, 150);
    return () => clearInterval(timer);
  }, [external, embeddedTrack, movieTrack, delay]);
  const externalText = React.useMemo(
    () =>
      cues
        .filter((c) => c.start <= clock - delay && c.end > clock - delay)
        .map((c) => c.text)
        .join('\n'),
    [clock, delay, cues],
  );
  const currentSample = sampleAt(movieTrack, clock - delay);
  useEffect(() => {
    const controller = new AbortController();
    setMovieText(currentSample?.text || '');
    if (currentSample && currentSample.text === undefined) {
      sampleText(src, currentSample, controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) setMovieText(value);
        })
        .catch(() => {
          if (!controller.signal.aborted)
            setSubStatus('Could not read the embedded subtitle cue.');
        });
    }
    return () => controller.abort();
  }, [src, currentSample]);
  const captionText = movieTrack
    ? movieText
    : external
    ? externalText
    : embeddedText;
  async function chooseExternal(sub: Subtitle) {
    subtitleRequest.current?.abort();
    const controller = new AbortController();
    subtitleRequest.current = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    setSubStatus('Loading subtitle track…');
    try {
      const res = await fetch(sub.url, {signal: controller.signal});
      if (!res.ok) throw new Error();
      const parsed = parseCaptions(await res.text());
      if (!parsed.length) throw new Error();
      if (controller.signal.aborted) return;
      for (const t of subtitleList) t.mode = 'disabled';
      automaticTracks.current.subtitles = true;
      setCues(parsed);
      setEmbeddedTrack(undefined);
      setEmbeddedText(undefined);
      setMovieTrack(undefined);
      setExternal(sub);
      setCc(false);
      setDelay(0);
      setSubStatus('');
      setPanel(undefined);
      wake();
    } catch {
      if (subtitleRequest.current === controller)
        setSubStatus(
          'Could not open this subtitle track. Try another variant.',
        );
    } finally {
      clearTimeout(timeout);
    }
  }
  useEffect(() => {
    if (!panel) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setPanel(undefined);
      return true;
    });
    return () => sub.remove();
  }, [panel]);
  const latest = useRef({time: 0, duration: 0}),
    resume = useRef(
      Number.isFinite(initialTime) && initialTime > 0 ? initialTime : 0,
    ),
    lastWrite = useRef(0),
    ended = useRef(false);
  const resumeAttempt = useRef({count: 0, at: 0, matchedAt: -1});
  const [waitingForResume, setWaitingForResume] = useState(resume.current > 0);
  const [resumeDelayed, setResumeDelayed] = useState(false);
  const alternatives = React.useMemo(
    () => resumeSources(streams, stream),
    [streams, stream],
  );
  const triedAlternate = useRef(false);
  // A skip that was asked for but that the stream has not reached yet.
  const landing = useRef<
    | {
        target: number;
        from: number;
        started: number;
        since: number;
        attempts: number;
        matchedAt: number;
      }
    | undefined
  >(undefined);
  const landingTimer = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const failureTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [skippingTo, setSkippingTo] = useState<number>();
  function finishResume() {
    resume.current = 0;
    setWaitingForResume(false);
    setResumeDelayed(false);
  }
  const report = useRef(onPlaybackState);
  report.current = onPlaybackState;
  const reported = useRef<boolean | undefined>(undefined);
  function reportPlayback(active: boolean, ending = false, force = false) {
    const v = video.current;
    const t = ending
      ? latest.current.duration
      : landing.current?.target ??
        (v ? v.currentTime + offset.current : latest.current.time);
    const d = v?.duration
      ? v.duration + partStart.current
      : latest.current.duration;
    if (
      resume.current > 0 ||
      !report.current ||
      !(d > 0) ||
      !Number.isFinite(d) ||
      !Number.isFinite(t) ||
      (!force && reported.current === active)
    )
      return;
    reported.current = active;
    report.current(active, t, d).catch(() => {});
  }
  const checkpoint = useRef(onPosition);
  checkpoint.current = onPosition;
  const wake = useCallback(() => {
    show(true);
    tickle((n) => n + 1);
  }, []);
  const written = useRef(-1);
  function save() {
    const s = latest.current;
    if (
      resume.current === 0 &&
      !ended.current &&
      s.time > 0 &&
      s.duration > 0 &&
      Math.floor(s.time) !== written.current
    ) {
      written.current = Math.floor(s.time);
      checkpoint.current?.(s.time, s.duration);
    }
  }
  useEffect(
    () => () => {
      save();
      reportPlayback(false);
    },
    [],
  );
  /** Opens the film at the saved position, or plainly if that cannot be. */
  async function resumeInPart(source: string, tries: number) {
    const mine = ++turn.current;
    reopening.current = 'finding';
    let found;
    // A torrent can need a while to find anyone who has the right pieces.
    for (let i = 0; i < tries && !found && !seekable.current; i++) {
      found = await findPart(source, resume.current, -1);
      if (mine !== turn.current) return;
    }
    if (found) setPart(found);
    else reopening.current = undefined;
    setSrc(source);
  }
  const resumePart = useRef(resumeInPart);
  resumePart.current = resumeInPart;
  useEffect(() => {
    if (!waitingForResume) return;
    const timer = setTimeout(() => setResumeDelayed(true), 15000);
    return () => clearTimeout(timer);
  }, [waitingForResume]);
  useEffect(() => {
    const uri = magnet(stream);
    turn.current++;
    setPart(undefined);
    try {
      const address = uri
        ? TorrentEngine.openStream(uri, stream.fileIdx ?? -1)
        : stream.url;
      if (!address || !/^https?:\/\//.test(address))
        throw new Error(address || 'No playable URL');
      if (resume.current > 0 && !seekable.current)
        resumePart.current(address, uri ? 3 : 1);
      else setSrc(address);
    } catch (e) {
      say(String(e));
    }
    return () => {
      if (uri || engineUsed.current) TorrentEngine.stopStream();
    };
  }, [stream]);
  useEffect(() => {
    if (!visible || paused || notice || panel || waitingForResume) return;
    if (skippingTo !== undefined) return;
    const timer = setTimeout(() => show(false), 6000);
    return () => clearTimeout(timer);
  }, [visible, paused, notice, activity, panel, waitingForResume, skippingTo]);
  const openingAt = useRef(Date.now());
  function update() {
    const v = video.current;
    if (!v) return;
    if (v.readyState >= 1) {
      chooseAgain(v);
      if (audioLanguage && !automaticTracks.current.audio) {
        const index = audioTracksOf(v).findIndex((t) => preferred(t));
        if (index >= 0 && pickAudio(v, index))
          automaticTracks.current.audio = true;
      }
      if (captions && subtitleLanguage && !automaticTracks.current.subtitles) {
        const tracks = Array.from(
          v.textTracks as unknown as ArrayLike<TextTrack>,
        );
        const track = tracks.find(
          (t) => languageCode(t.language) === subtitleLanguage,
        );
        if (track) {
          for (const t of tracks) t.mode = t === track ? 'showing' : 'disabled';
          setEmbeddedTrack(track);
          automaticTracks.current.subtitles = true;
        }
      }
    }
    const playerTime = Number.isFinite(v.currentTime) ? v.currentTime : 0;
    const started = v.readyState >= 2 || playerTime > 0;
    if (!offsetKnown.current && playerTime > 0) {
      offsetKnown.current = true;
      // Parts count from zero, unless a player keeps to the times in the file.
      if (offset.current > 5 && playerTime > offset.current - 1)
        offset.current = 0;
    }
    if (reopening.current === 'loading' && started) reopened(v);
    if (started && !seekable.current && v.readyState >= 1) {
      if (audioLanguage && !audioSource.current && audioChoices(v).length < 2)
        lookUpEngineAudio();
      // A language chosen from the engine's list: open the film again here.
      if (
        audioWanted.current &&
        audioWanted.current !== audioAsked.current &&
        !reopening.current
      )
        reopenAt(filmTime(v), -1, true);
    }
    const rawDuration = filmLength(v);
    const d = Number.isFinite(rawDuration) ? rawDuration : 0;
    const t = playerTime + offset.current;
    if (started) {
      say((message) =>
        message === 'Opening stream…' ||
        message.startsWith('The stream has not started')
          ? ''
          : message,
      );
      setPaused(v.paused);
    } else if (Date.now() - openingAt.current > 25000) {
      say((message) =>
        message === 'Opening stream…'
          ? 'The stream has not started. Press Back to choose another source.'
          : message,
      );
    }
    if (resume.current > 0) {
      const target = resume.current;
      const now = Date.now();
      const attempt = resumeAttempt.current;
      const ready = d > target && started && !reopening.current;
      const landed =
        ready &&
        attempt.count > 0 &&
        !v.seeking &&
        t >= target - Math.min(3, target / 2) &&
        t <= target + Math.min(30, Math.max(5, (now - attempt.at) / 1000 + 3));
      if (landed) {
        if (attempt.matchedAt < 0) attempt.matchedAt = now;
        // A bridge can echo the requested time before the demuxer lands.
        if (now - attempt.matchedAt >= 500) finishResume();
      } else {
        attempt.matchedAt = -1;
        if (
          ready &&
          !v.seeking &&
          attempt.count < 3 &&
          (attempt.count === 0 || now - attempt.at >= 5000)
        ) {
          attempt.count++;
          attempt.at = now;
          try {
            v.currentTime = Math.max(0, target - offset.current);
          } catch {
            /* Retry after the stream becomes seekable. */
          }
        }
      }
      if (resume.current > 0) {
        if (
          autoResumeSource &&
          onStream &&
          !panel &&
          !landed &&
          !v.seeking &&
          !reopening.current &&
          attempt.count >= 3 &&
          now - attempt.at >= 5000 &&
          !triedAlternate.current
        ) {
          const alternative = alternatives.find(
            (s) =>
              stream.providerUrl &&
              s.providerUrl === stream.providerUrl &&
              /^https?:\/\//i.test(s.url || '') &&
              mp4Source(s),
          );
          if (alternative) {
            triedAlternate.current = true;
            onStream(alternative, target);
            return;
          }
        }
        setPos(Math.floor(t));
        setDuration(Math.floor(d));
        if (now - openingAt.current >= 15000) setResumeDelayed(true);
        return;
      }
    }
    if (landing.current && !skipLanded(v, t)) {
      // Until it lands the player reports the old time, so keep the chosen one.
      latest.current.duration = d;
      setDuration(Math.floor(d));
      return;
    }
    latest.current = {time: t, duration: d};
    if (!v.paused && t > 0 && !ended.current) reportPlayback(true);
    setPos(Math.floor(t));
    setDuration(Math.floor(d));
    if (t > 0 && Date.now() - lastWrite.current > 15000) {
      lastWrite.current = Date.now();
      save();
    }
  }
  const updatePlayback = useRef(update);
  updatePlayback.current = update;
  useEffect(() => {
    if (!src) return;
    // URL playback on Vega can advance before it emits the first timeupdate.
    const timer = setInterval(() => updatePlayback.current(), 1000);
    return () => clearInterval(timer);
  }, [src]);
  const pendingSeek = useRef<number | undefined>(undefined);
  const seekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const repeats = useRef({direction: 0, time: 0, count: 0});
  const held = useRef<string | undefined>(undefined);
  const [preview, setPreview] = useState<number>();
  const displayTime = preview ?? pos;
  function endSkip() {
    if (landingTimer.current !== undefined) clearInterval(landingTimer.current);
    landing.current = undefined;
    setSkippingTo(undefined);
  }
  function failSkip(target: number) {
    endSkip();
    warn(
      'This source did not skip to ' +
        formatTime(target * 1000) +
        '. Another source may work better.',
    );
  }
  /** Shows a message for a few seconds. */
  function warn(failure: string) {
    say(failure);
    wake();
    if (failureTimer.current !== undefined) clearTimeout(failureTimer.current);
    failureTimer.current = setTimeout(
      () => say((message) => (message === failure ? '' : message)),
      8000,
    );
  }
  function noteEngineAudio(found: {audio?: unknown; chosen?: unknown}) {
    if (!Array.isArray(found.audio)) return;
    const tracks = (found.audio as EngineAudio[]).filter(
      (t) => !!t && Number.isFinite(t.track) && typeof t.language === 'string',
    );
    setEngineAudio({tracks, chosen: Number(found.chosen) || tracks[0]?.track});
  }
  /** Asks the engine once which audio tracks a Matroska file has. */
  async function lookUpEngineAudio() {
    if (audioSource.current === src || seekable.current) return;
    const source = (audioSource.current = src);
    audioFailed.current = false;
    setFindingAudio(true);
    try {
      const found = JSON.parse(
        await TorrentEngine.openAt(source + '#stremio-tracks', 0, 0),
      );
      if (audioSource.current === source) noteEngineAudio(found);
    } catch (e) {
      if (audioSource.current !== source) return;
      if (/not a Matroska|from the middle/.test(String(e)))
        seekable.current = true;
      // Opening the menu again asks again.
      else audioFailed.current = true;
    }
    if (audioSource.current === source) setFindingAudio(false);
  }
  /** Skips, or changes the language, by opening the film again at the target. */
  async function reopenAt(target: number, from: number, forAudio = false) {
    const mine = ++turn.current;
    reopening.current = 'finding';
    const found = await findPart(src, target, from);
    if (mine !== turn.current) return;
    const v = video.current;
    if (found) {
      if (v && v.readyState >= 1)
        kept.current = {
          paused: v.paused,
          audio: Array.from(
            (v.audioTracks ?? []) as unknown as ArrayLike<AudioTrack>,
          ).findIndex((track) => track.enabled),
          text: Array.from(
            (v.textTracks ?? []) as unknown as ArrayLike<TextTrack>,
          ).findIndex((track) => track.mode === 'showing'),
        };
      setPart(found);
      return;
    }
    reopening.current = undefined;
    if (forAudio) {
      // The film plays on in the language it had.
      audioWanted.current = audioAsked.current = engineAudio?.chosen ?? 0;
      warn(
        'This source could not change the audio language. Another source may work better.',
      );
    }
    if (resume.current > 0) {
      resumeAttempt.current = {count: 0, at: 0, matchedAt: -1};
      update();
    } else if (forAudio) {
      return;
    } else if (partWorked.current || !v) {
      // The player would refuse it as well.
      latest.current.time = v ? filmTime(v) : from;
      failSkip(target);
    } else seekInPlayer(v, target);
  }
  function audioTracksOf(v: Video) {
    return Array.from(
      (v.audioTracks ?? []) as unknown as ArrayLike<AudioTrack>,
    );
  }
  /** Whether two entries of the player's list are one track. */
  function sameTrack(a: AudioTrack, b: AudioTrack) {
    return a === b || (a.id !== undefined && a.id !== null && a.id === b.id);
  }
  /** The preferred language, from the track's language or its name. */
  function preferred(track: AudioTrack) {
    if (languageCode(track.language) === audioLanguage) return true;
    const name = languageName(audioLanguage).toLowerCase();
    return !!track.label && track.label.toLowerCase().includes(name);
  }
  /** Each audio track once, with its place in the player's list. */
  function audioChoices(v: Video) {
    const tracks = audioTracksOf(v);
    return tracks
      .map((track, index) => ({track, index}))
      .filter(
        ({track, index}) =>
          tracks.findIndex((other) => sameTrack(other, track)) === index,
      );
  }
  /** Plays only the chosen audio track. Enabling one leaves the others on. */
  function pickAudio(v: Video, index: number) {
    const tracks = audioTracksOf(v);
    const chosen = tracks[index];
    if (!chosen) return false;
    tracks.forEach((track) => {
      if (!sameTrack(track, chosen) && track.enabled) track.enabled = false;
    });
    if (!chosen.enabled) chosen.enabled = true;
    return true;
  }
  function chooseAgain(v: Video) {
    const {audio, text} = kept.current;
    if (audio >= 0 && pickAudio(v, audio)) kept.current.audio = -1;
    if (text >= 0) {
      const tracks = Array.from(
        (v.textTracks ?? []) as unknown as ArrayLike<TextTrack>,
      );
      if (tracks[text]) {
        tracks.forEach((track, i) => {
          track.mode = i === text ? 'showing' : 'disabled';
        });
        setEmbeddedTrack((shown) => (shown ? tracks[text] : shown));
        kept.current.text = -1;
      }
    }
  }
  /** The part that was asked for has started to play. */
  function reopened(v: Video) {
    reopening.current = undefined;
    endSkip();
    if (resume.current > 0) finishResume();
    if (rate !== 1) v.playbackRate = rate;
    if (volume !== 1) {
      v.muted = volume === 0;
      v.volume = volume;
    }
    if (kept.current.paused) {
      kept.current.paused = false;
      v.pause();
    }
  }
  /** A part that cannot be played must not cost the viewer the film. */
  function partFailed() {
    if (!part || reopening.current !== 'loading') return false;
    const target =
      landing.current?.target ?? (resume.current || latest.current.time);
    turn.current++;
    seekable.current = true;
    // The file itself plays its first audio track.
    setEngineAudio(undefined);
    audioWanted.current = audioAsked.current = 0;
    reopening.current = undefined;
    endSkip();
    resume.current = target;
    resumeAttempt.current = {count: 0, at: 0, matchedAt: -1};
    openingAt.current = Date.now();
    setWaitingForResume(true);
    setPart(undefined);
    return true;
  }
  /** Follows a skip until it lands or fails; true once it is over. */
  function skipLanded(v: Video, t: number) {
    const skipping = landing.current;
    if (!skipping) return true;
    const {target, from} = skipping;
    const now = Date.now();
    if (reopening.current) {
      if (now - skipping.started >= 60000) {
        failSkip(target);
        return true;
      }
      if (now - skipping.started >= 700) setSkippingTo(target);
      return false;
    }
    // Loading is not a refusal: only count time in which the stream could play.
    if (v.seeking || v.readyState < 3) skipping.since = now;
    const played = v.paused
      ? 0
      : ((now - skipping.since) / 1000) * (v.playbackRate || 1);
    const moved =
      target > from ? t > from + played + 0.5 : t < from - 0.5 || t <= 1;
    // Streams can only start at certain frames, often some seconds early.
    const near = t >= target - 15 && t <= target + played + 2;
    if (!v.seeking && near && (moved || Math.abs(t - target) <= 1)) {
      if (skipping.matchedAt < 0) skipping.matchedAt = now;
      // As with resume, the requested time can be echoed before it is reached.
      if (now - skipping.matchedAt >= 500) {
        endSkip();
        return true;
      }
    } else {
      skipping.matchedAt = -1;
      const refused = now - skipping.since >= 5000;
      // Repeating a short skip late would be more jarring than missing it.
      if (
        refused &&
        skipping.attempts < 3 &&
        Math.abs(target - from) > 30 &&
        now - skipping.started < 60000
      ) {
        skipping.attempts++;
        skipping.since = now;
        try {
          v.currentTime = Math.max(0, target - offset.current);
        } catch {
          /* Counted as another refusal. */
        }
      } else if (refused || now - skipping.started >= 60000) {
        failSkip(target);
        return true;
      }
    }
    if (now - skipping.started >= 700) setSkippingTo(target);
    return false;
  }
  function finishSeek() {
    if (seekTimer.current !== undefined) clearTimeout(seekTimer.current);
    held.current = undefined;
    const target = pendingSeek.current;
    pendingSeek.current = undefined;
    setPreview(undefined);
    const v = video.current;
    if (target === undefined || !v) return;
    if (resume.current > 0 && target > 0) {
      // The saved position is still being restored: restore to here instead,
      // which keeps the bookmark if this source cannot get there.
      resume.current = target;
      resumeAttempt.current = {count: 0, at: 0, matchedAt: -1};
      if (!seekable.current) reopenAt(target, -1);
      else update();
      return;
    }
    const from = filmTime(v);
    if (resume.current > 0) finishResume();
    if (seekable.current) seekInPlayer(v, target);
    else {
      followSkip(target, from);
      reopenAt(target, from);
    }
    latest.current.time = target;
    reportPlayback(!v.paused, false, true);
    setPos(Math.floor(target));
  }
  function seekInPlayer(v: Video, target: number) {
    const from = filmTime(v);
    v.currentTime = Math.max(0, target - offset.current);
    followSkip(target, from);
  }
  function followSkip(target: number, from: number) {
    const now = Date.now();
    landing.current = {
      target,
      from,
      started: now,
      since: now,
      attempts: 1,
      matchedAt: -1,
    };
    if (landingTimer.current !== undefined) clearInterval(landingTimer.current);
    landingTimer.current = setInterval(() => updatePlayback.current(), 250);
    setSkippingTo((shown) => (shown === undefined ? undefined : target));
  }
  function finishSeekIn(ms: number) {
    if (seekTimer.current !== undefined) clearTimeout(seekTimer.current);
    seekTimer.current = setTimeout(finishSeek, ms);
  }
  useEffect(
    () => () => {
      if (seekTimer.current !== undefined) clearTimeout(seekTimer.current);
      if (landingTimer.current !== undefined)
        clearInterval(landingTimer.current);
      if (failureTimer.current !== undefined)
        clearTimeout(failureTimer.current);
    },
    [],
  );
  /** `key` names a button that is down and will report its release. */
  function skip(delta: number, key?: string) {
    wake();
    const v = video.current;
    const length = v ? filmLength(v) : 0;
    if (!v || !Number.isFinite(length) || length <= 0) return;
    const last = repeats.current;
    const now = Date.now();
    const direction = Math.sign(delta);
    const holding = key !== undefined && held.current === key;
    held.current = key;
    const count =
      direction === last.direction && (holding || now - last.time < 350)
        ? last.count + 1
        : 0;
    repeats.current = {direction, time: now, count};
    // Match Stremio's useKeyboardSeek hold acceleration and cap.
    const step = Math.max(
      Math.abs(delta),
      Math.min(Math.abs(delta) * Math.pow(1.05, count), length * 0.1),
    );
    // Build on where the viewer is headed, not on where the stream still is.
    const start =
      pendingSeek.current ??
      (resume.current > 0
        ? resume.current
        : landing.current?.target ?? filmTime(v));
    const target = Math.max(
      0,
      Math.min(length - 0.1, start + direction * step),
    );
    pendingSeek.current = target;
    setPreview(target);
    // A held button moves once, on release; the long wait covers a lost release.
    finishSeekIn(key === undefined ? 370 : 1000);
  }
  function seekTo(target: number) {
    wake();
    const v = video.current;
    const length = v ? filmLength(v) : 0;
    if (!v || !Number.isFinite(length) || length <= 0) return;
    pendingSeek.current = Math.max(0, Math.min(length - 0.1, target));
    finishSeek();
  }
  const lastSkip = useRef({from: '', direction: 0, at: 0});
  /** One press can reach us as a key and as a media command: use the first. */
  function isEcho(from: 'key' | 'media', direction: number) {
    const last = lastSkip.current;
    const now = Date.now();
    if (
      last.from !== from &&
      last.direction === direction &&
      now - last.at < 500
    )
      return true;
    lastSkip.current = {from, direction, at: now};
    return false;
  }
  const commands = useRef<SkipCommands>({skip: () => {}, seekTo: () => {}});
  commands.current = {
    skip: (direction, seconds = seek) => {
      if (!isEcho('media', direction)) skip(direction * seconds);
    },
    seekTo,
  };
  const [mediaControls] = useState(() => skipControls(() => commands.current));
  function toggle() {
    wake();
    const v = video.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => say('Could not resume playback.'));
    else v.pause();
  }
  const [rate, setRate] = useState(1);
  const [rateEntry, setRateEntry] = useState('');
  const [rateMessage, setRateMessage] = useState('');
  function chooseRate(value: number) {
    if (!Number.isFinite(value) || value <= 0) {
      setRateMessage('Enter a positive speed.');
      return;
    }
    try {
      if (!video.current) return;
      video.current.playbackRate = value;
      setRate(value);
      setRateMessage('');
      setPanel(undefined);
    } catch {
      setRateMessage('This speed is unavailable for this stream.');
    }
  }

  const [cc, setCc] = useState(captions);

  const audioList =
    panel === 'Audio' && video.current ? audioChoices(video.current) : [];
  const engineList =
    panel === 'Audio' && audioList.length < 2 && engineAudio
      ? engineAudio.tracks
      : [];
  const subtitleList =
    panel === 'Subtitles' && video.current
      ? Array.from(video.current.textTracks as unknown as ArrayLike<TextTrack>)
      : [];
  function chooseSub(track?: TextTrack) {
    automaticTracks.current.subtitles = true;
    subtitleRequest.current?.abort();
    subtitleRequest.current = null;
    setMovieTrack(undefined);
    setEmbeddedTrack(track);
    setEmbeddedText(undefined);
    setDelay(0);
    setExternal(undefined);
    setCues([]);
    for (const t of subtitleList) t.mode = t === track ? 'showing' : 'disabled';
    setCc(!!track);
    setPanel(undefined);
    wake();
  }
  function changeVolume(value: number) {
    const v = video.current;
    if (!v) return;
    const next = Math.max(0, Math.min(1, value));
    v.muted = next === 0;
    v.volume = next;
    volumeNow.current = next;
    setVolume(next);
    wake();
  }
  const handler = useRef(
    (_event: {eventType: string; eventKeyAction?: number}) => {},
  );
  handler.current = (e) => {
    const event = e.eventType.toLowerCase();
    if (e.eventKeyAction === 1) {
      if (held.current === event) {
        held.current = undefined;
        // Leaves time for another tap to join this one.
        if (pendingSeek.current !== undefined) finishSeekIn(370);
      }
      return;
    }
    const key = e.eventKeyAction === 0 ? event : undefined;
    if (
      adjusting &&
      slider === 'volume' &&
      !panel &&
      (event === 'left' || event === 'right')
    ) {
      const step = event === 'left' ? -0.1 : 0.1;
      changeVolume(Math.round((volumeNow.current + step) * 10) / 10);
      return;
    }
    if (
      !panel &&
      // The timeline takes a moment to get focus after a first press.
      (!visible || slider === 'seek' || pendingSeek.current !== undefined) &&
      (event === 'left' || event === 'right')
    ) {
      const sign = event === 'left' ? -1 : 1;
      skip(sign * seek, key);
      return;
    }
    switch (event) {
      case 'forward':
      case 'fastforward':
      case 'skip_forward':
        if (!isEcho('key', 1)) skip(seek, key);
        break;
      case 'rewind':
      case 'skip_backward':
        if (!isEcho('key', -1)) skip(-seek, key);
        break;
      case 'up':
      case 'down':
      case 'left':
      case 'right':
      case 'menu':
        wake();
        break;
    }
  };
  useTVEventHandler(useCallback((event) => handler.current(event), []));
  return (
    <View style={{flex: 1, backgroundColor: 'black'}}>
      {src && componentInstance ? (
        <Video
          key={address}
          ref={video}
          mediaControlFocus={componentInstance}
          overrideMediaControlHandler={mediaControls}
          width={width}
          height={height}
          src={address}
          controls={false}
          autoplay
          showCaptions={cc && embeddedText === undefined}
          scalingmode={scale}
          onLoadedMetadata={update}
          onCanPlay={update}
          onSeeked={update}
          onTimeUpdate={update}
          onPlaying={() => {
            if (opened.current !== address) return;
            say('');
            setPaused(false);
          }}
          onPause={() => {
            // The player that a reopening replaces can still report its end.
            if (opened.current !== address) return;
            setPaused(true);
            reportPlayback(false);
            wake();
            save();
          }}
          onEnded={() => {
            if (opened.current !== address) return;
            if (ended.current || resume.current > 0) return;
            ended.current = true;
            reportPlayback(false, true, true);
            checkpoint.current?.(0, latest.current.duration, true);
            onFinish.current();
          }}
          onError={() => {
            if (opened.current !== address || partFailed()) return;
            say('This stream could not be played on the Fire TV.');
            wake();
          }}
        />
      ) : null}
      {!!captionText && (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            left: '6%',
            right: '6%',
            bottom: ((visible ? Math.max(17, heightPercent) : heightPercent) +
              '%') as `${number}%`,
            alignItems: 'center',
          }}>
          <Text
            style={{
              color: 'white',
              fontSize: dp(size),
              textAlign: 'center',
              backgroundColor: 'rgba(0,0,0,0.66)',
              paddingHorizontal: dp(5),
            }}>
            {captionText}
          </Text>
        </View>
      )}
      {!visible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show playback controls"
          hasTVPreferredFocus
          style={StyleSheet.absoluteFill}
          onPress={wake}
        />
      ) : null}
      {visible && !panel && (
        <>
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              paddingHorizontal: dp(12),
              height: dp(42),
              backgroundColor: 'rgba(0,0,0,0.72)',
              flexDirection: 'row',
              alignItems: 'center',
            }}>
            <PlayerControl
              icon="back"
              label="Back"
              onPress={back}
              onFocus={wake}
            />
            <Text
              numberOfLines={1}
              style={{flex: 1, color: '#eee', fontSize: dp(11)}}>
              {title || stream.name || 'Playback'}
            </Text>
            <PlayerControl
              icon={scale === 'fit' ? 'fit' : 'fill'}
              label="Change video size"
              onPress={() => {
                setScale(scale === 'fit' ? 'fill' : 'fit');
                wake();
              }}
              onFocus={wake}
            />
          </View>
          {!!episodes.length && !panel && (
            <View
              style={{
                position: 'absolute',
                right: 0,
                top: '43%',
                height: dp(76),
                borderTopLeftRadius: dp(44),
                borderBottomLeftRadius: dp(44),
                backgroundColor: '#171423',
                justifyContent: 'center',
              }}>
              <PlayerControl
                icon="back"
                label="Browse seasons and episodes"
                onPress={() => setPanel('Episodes')}
                onFocus={wake}
              />
            </View>
          )}
          <View
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              paddingHorizontal: dp(14),
              paddingBottom: dp(4),
              backgroundColor: 'rgba(0,0,0,0.84)',
            }}>
            {waitingForResume && (
              <View>
                <Text style={{color: 'white', fontSize: dp(12)}}>
                  {resumeDelayed
                    ? 'Still waiting for this source to seek to '
                    : 'Resuming at '}
                  {formatTime(resume.current * 1000)}
                  {resumeDelayed ? '. Your saved position is kept.' : '…'}
                </Text>
                {resumeDelayed && onStream && (
                  <View style={{flexDirection: 'row'}}>
                    {alternatives.length > 0 && (
                      <MenuItem
                        first
                        label={
                          'Try another source at ' +
                          formatTime(resume.current * 1000)
                        }
                        onPress={() => setPanel('Streams')}
                      />
                    )}
                    <MenuItem
                      label="Play from the beginning"
                      onPress={() => onStream(stream, 0)}
                    />
                  </View>
                )}
              </View>
            )}
            {!!notice && (
              <Text
                style={{
                  color: 'white',
                  fontSize: dp(12),
                  marginVertical: dp(4),
                }}>
                {notice}
              </Text>
            )}
            {(slider === 'seek' ||
              slider === 'volume' ||
              preview !== undefined ||
              skippingTo !== undefined) && (
              <Text
                style={{color: 'white', fontSize: dp(11), alignSelf: 'center'}}>
                {preview !== undefined
                  ? formatTime(preview * 1000)
                  : skippingTo !== undefined
                  ? 'Skipping to ' + formatTime(skippingTo * 1000) + '…'
                  : slider === 'volume'
                  ? adjusting
                    ? '◀   Volume ' +
                      Math.round(volume * 100) +
                      '%   ▶     OK when done'
                    : 'Volume ' + Math.round(volume * 100) + '% · OK to change'
                  : '◀   Seek   ▶     Hold to move faster'}
              </Text>
            )}
            <TVFocusGuideView
              trapFocusLeft
              trapFocusRight
              style={{flexDirection: 'row', alignItems: 'center'}}>
              <Text style={styles.time}>{formatTime(displayTime * 1000)}</Text>
              <Pressable
                accessibilityRole="adjustable"
                accessibilityLabel="Playback position"
                hasTVPreferredFocus={!resumeDelayed}
                onPress={
                  pendingSeek.current === undefined ? toggle : finishSeek
                }
                onFocus={() => {
                  setSlider('seek');
                  wake();
                }}
                onBlur={() => setSlider(undefined)}
                style={{
                  flex: 1,
                  height: dp(22),
                  justifyContent: 'center',
                  marginHorizontal: dp(9),
                }}>
                <View
                  style={{
                    height: dp(
                      slider === 'seek' || preview !== undefined ? 5 : 3,
                    ),
                    backgroundColor: '#322747',
                    borderRadius: dp(4),
                  }}>
                  <View
                    style={{
                      height: '100%',
                      width: `${
                        duration
                          ? Math.min(100, (displayTime / duration) * 100)
                          : 0
                      }%`,
                      backgroundColor: '#7957ef',
                      borderRadius: dp(4),
                      alignItems: 'flex-end',
                      justifyContent: 'center',
                    }}>
                    <View
                      style={{
                        width: dp(9),
                        height: dp(9),
                        marginRight: -dp(4),
                        borderRadius: dp(5),
                        backgroundColor:
                          slider === 'seek' ? 'white' : '#a58aff',
                        borderWidth: dp(1.5),
                        borderColor: '#7957ef',
                      }}
                    />
                  </View>
                </View>
              </Pressable>
              <Text style={styles.time}>
                {formatTime(duration ? duration * 1000 : null)}
              </Text>
            </TVFocusGuideView>
            <View style={{flexDirection: 'row', alignItems: 'center'}}>
              <PlayerControl
                icon={paused ? 'play' : 'pause'}
                label={paused ? 'Play' : 'Pause'}
                onPress={toggle}
                onFocus={wake}
              />
              {onEpisode && next && (
                <PlayerControl
                  icon="next"
                  label="Next episode"
                  onPress={() => onEpisode(next.id)}
                  onFocus={wake}
                />
              )}
              <PlayerControl
                icon={volume ? 'sound' : 'mute'}
                label="Mute or unmute"
                onPress={() => changeVolume(volume ? 0 : 1)}
                onFocus={wake}
              />
              {/* While adjusting, left and right stay on the bar. */}
              <TVFocusGuideView
                trapFocusLeft={adjusting}
                trapFocusRight={adjusting}>
                <Pressable
                  accessibilityRole="adjustable"
                  accessibilityLabel="Volume"
                  onFocus={() => {
                    setSlider('volume');
                    wake();
                  }}
                  onBlur={() => {
                    setSlider(undefined);
                    setAdjusting(false);
                  }}
                  onPress={() => {
                    setAdjusting((on) => !on);
                    wake();
                  }}
                  style={{
                    width: dp(70),
                    height: dp(30),
                    justifyContent: 'center',
                    marginLeft: dp(4),
                  }}>
                  <View
                    style={{
                      height: dp(adjusting ? 5 : 3),
                      backgroundColor: '#70636a',
                      borderRadius: dp(3),
                    }}>
                    <View
                      style={{
                        width: `${volume * 100}%`,
                        height: '100%',
                        backgroundColor: 'white',
                        alignItems: 'flex-end',
                        justifyContent: 'center',
                      }}>
                      <View
                        style={{
                          width: dp(adjusting ? 9 : 7),
                          height: dp(adjusting ? 9 : 7),
                          borderRadius: dp(4),
                          backgroundColor:
                            slider === 'volume' ? '#ac92ff' : 'white',
                        }}
                      />
                    </View>
                  </View>
                </Pressable>
              </TVFocusGuideView>
              <View style={{flex: 1}} />
              <PlayerControl
                icon="speed"
                label="Playback speed"
                onPress={() => setPanel('Playback speed')}
                onFocus={wake}
              />
              <PlayerControl
                icon="captions"
                label="Subtitles"
                onPress={() => setPanel('Subtitles')}
                onFocus={wake}
              />
              <PlayerControl
                icon="audio"
                label="Audio tracks"
                onPress={() => {
                  setPanel('Audio');
                  const v = video.current;
                  if (audioFailed.current) audioSource.current = '';
                  if (v && audioChoices(v).length < 2) lookUpEngineAudio();
                }}
                onFocus={wake}
              />
              {!!episodes.length && (
                <PlayerControl
                  icon="episodes"
                  label="Episodes"
                  onPress={() => setPanel('Episodes')}
                  onFocus={wake}
                />
              )}
              {!!streams.length && (
                <PlayerControl
                  icon="streams"
                  label="Streams"
                  onPress={() => setPanel('Streams')}
                  onFocus={wake}
                />
              )}
              <PlayerControl
                icon="more"
                label="More options"
                onPress={() => setPanel('Options')}
                onFocus={wake}
              />
            </View>
          </View>
        </>
      )}
      {!waitingForResume &&
        autoNext &&
        !panel &&
        !paused &&
        duration > 0 &&
        duration - pos <= countdown &&
        next && (
          <View
            style={{
              position: 'absolute',
              bottom: dp(90),
              right: dp(14),
              borderRadius: dp(8),
              padding: dp(8),
              backgroundColor: '#211c2c',
            }}>
            <Text style={styles.time}>
              Up next in {Math.max(0, duration - pos)}s · {next.title}
            </Text>
            <MenuItem
              label="Cancel autoplay"
              onPress={() => cancelNext(true)}
            />
          </View>
        )}
      {panel && (
        <View
          style={{
            position: 'absolute',
            right: dp(14),
            bottom: dp(64),
            top: dp(50),
            width: dp(245),
            padding: dp(10),
            borderRadius: dp(10),
            backgroundColor: '#191622',
          }}>
          <Text
            style={{
              fontSize: dp(15),
              fontWeight: 'bold',
              color: 'white',
              margin: dp(5),
            }}>
            {panel}
          </Text>
          {panel === 'Episodes' || panel === 'Streams' ? (
            <>
              <MenuItem label="Close" onPress={() => setPanel(undefined)} />
              {panel === 'Episodes' ? (
                <EpisodeCatalog
                  videos={episodes}
                  watched={seen}
                  progress={progress}
                  episodeHistory={episodeHistory}
                  currentId={episodeId}
                  choose={(id) => {
                    setPanel(undefined);
                    if (id !== episodeId) onEpisode?.(id);
                  }}
                />
              ) : (
                <FlatList
                  data={waitingForResume ? alternatives : streams}
                  keyExtractor={(_, i) => String(i)}
                  renderItem={({item, index}) => (
                    <MenuItem
                      first={index === 0}
                      label={
                        (waitingForResume && mp4Source(item) ? 'MP4 · ' : '') +
                        (item.name || 'Stream ' + (index + 1))
                      }
                      languages={streamLanguages(item)}
                      detail={item.description || item.title}
                      onPress={() => {
                        setPanel(undefined);
                        if (item !== stream)
                          onStream?.(
                            item,
                            resume.current || latest.current.time,
                          );
                      }}
                    />
                  )}
                />
              )}
            </>
          ) : (
            <ScrollView key={panel}>
              <MenuItem
                first
                label="Close"
                onPress={() => setPanel(undefined)}
              />
              {panel === 'Audio' &&
                engineList.length > 1 &&
                engineList.map((t, n) => (
                  <MenuItem
                    key={'engine' + t.track}
                    label={
                      (t.track === engineAudio?.chosen ? '✓  ' : '') +
                      engineLabel(t, n)
                    }
                    onPress={() => {
                      setPanel(undefined);
                      automaticTracks.current.audio = true;
                      if (t.track === engineAudio?.chosen) return;
                      audioWanted.current = t.track;
                      const v = video.current;
                      if (v && !reopening.current) reopenAt(filmTime(v), -1, true);
                    }}
                  />
                ))}
              {panel === 'Audio' &&
                engineList.length < 2 &&
                (audioList.length ? (
                  audioList.map(({track: t, index: i}, n) => (
                    <MenuItem
                      key={i}
                      label={
                        (t.enabled ? '✓  ' : '') +
                        (t.label ||
                          (t.language && languageName(t.language)) ||
                          'Track ' + (n + 1))
                      }
                      onPress={() => {
                        automaticTracks.current.audio = true;
                        if (video.current) pickAudio(video.current, i);
                        setPanel(undefined);
                      }}
                    />
                  ))
                ) : (
                  <Text style={styles.time}>
                    {findingAudio
                      ? 'Looking for audio tracks…'
                      : 'Default audio track'}
                  </Text>
                ))}
              {panel === 'Subtitles' && (
                <>
                  <MenuItem label="Off" onPress={() => chooseSub()} />
                  {!!subStatus && <Text style={styles.time}>{subStatus}</Text>}
                  {(movieTrack || external || embeddedText !== undefined) && (
                    <>
                      <Text style={styles.time}>
                        {external
                          ? external.lang +
                            ' · ' +
                            (external.provider || 'Stream')
                          : (movieTrack && languageName(movieTrack.language)) ||
                            embeddedTrack?.label ||
                            embeddedTrack?.language ||
                            'Embedded'}{' '}
                        · Delay {delay.toFixed(1)} s
                      </Text>
                      <MenuItem
                        label="Subtitles earlier"
                        onPress={() =>
                          setDelay((n) => Math.round((n - 0.1) * 10) / 10)
                        }
                      />
                      <MenuItem
                        label="Subtitles later"
                        onPress={() =>
                          setDelay((n) => Math.round((n + 0.1) * 10) / 10)
                        }
                      />
                      <MenuItem
                        label={'Subtitle size · ' + size}
                        onPress={changeSize}
                      />
                      <MenuItem
                        label={'Vertical position · ' + heightPercent + '%'}
                        onPress={changeHeight}
                      />
                    </>
                  )}
                  {movieTracks?.map((track) => (
                    <MenuItem
                      key={'mp4-' + track.id}
                      label={
                        (movieTrack === track ? '✓  ' : '') +
                        languageName(track.language) +
                        ' · Embedded'
                      }
                      onPress={() => {
                        chooseSub();
                        setMovieTrack(track);
                        setClock(video.current ? filmTime(video.current) : 0);
                      }}
                    />
                  ))}
                  {subtitleList.map((t, i) => (
                    <MenuItem
                      key={i}
                      label={
                        (t.mode === 'showing' ? '✓  ' : '') +
                        (t.label || t.language || 'Track ' + (i + 1))
                      }
                      onPress={() => chooseSub(t)}
                    />
                  ))}
                </>
              )}
              {panel === 'Subtitles' &&
                extra.map((sub, i) => (
                  <MenuItem
                    key={sub.url}
                    label={
                      (external?.url === sub.url ? '✓  ' : '') +
                      languageName(sub.lang) +
                      ' · ' +
                      (sub.provider || 'Stream')
                    }
                    detail={'Variant ' + (i + 1)}
                    onPress={() => chooseExternal(sub)}
                  />
                ))}
              {panel === 'Playback speed' &&
                [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 4].map((n) => (
                  <MenuItem
                    key={n}
                    label={(n === rate ? '✓  ' : '') + n + '×'}
                    onPress={() => chooseRate(n)}
                  />
                ))}
              {panel === 'Playback speed' && (
                <View>
                  <TextInput
                    accessibilityLabel="Custom playback speed"
                    placeholder="Custom speed"
                    placeholderTextColor="#aaa"
                    keyboardType="decimal-pad"
                    value={rateEntry}
                    onChangeText={setRateEntry}
                    onSubmitEditing={() =>
                      chooseRate(Number(rateEntry.replace(',', '.')))
                    }
                    style={{
                      color: 'white',
                      backgroundColor: '#302a39',
                      padding: dp(6),
                    }}
                  />
                  <MenuItem
                    label="Apply speed"
                    onPress={() =>
                      chooseRate(Number(rateEntry.replace(',', '.')))
                    }
                  />
                  {!!rateMessage && (
                    <Text style={styles.time}>{rateMessage}</Text>
                  )}
                </View>
              )}
              {panel === 'Cast' && (
                <CastMenu
                  url={stream.url || src}
                  position={() => (video.current ? filmTime(video.current) : 0)}
                  transferred={() => video.current?.pause()}
                />
              )}
              {panel === 'Options' && (
                <>
                  {src.startsWith('https://') && (
                    <MenuItem
                      label="Cast to a device"
                      onPress={() => setPanel('Cast')}
                    />
                  )}
                  <MenuItem
                    label={'Video size · ' + scale}
                    onPress={() => {
                      setScale(scale === 'fit' ? 'fill' : 'fit');
                      setPanel(undefined);
                    }}
                  />
                  <MenuItem
                    label={'Rewind ' + seek + ' seconds'}
                    onPress={() => {
                      skip(-seek);
                      setPanel(undefined);
                    }}
                  />
                  <MenuItem
                    label={'Forward ' + seek + ' seconds'}
                    onPress={() => {
                      skip(seek);
                      setPanel(undefined);
                    }}
                  />
                  <MenuItem
                    label="Hide controls"
                    onPress={() => {
                      setPanel(undefined);
                      show(false);
                    }}
                  />
                </>
              )}
            </ScrollView>
          )}
        </View>
      )}
    </View>
  );
}
const styles = StyleSheet.create({time: {color: '#dedde0', fontSize: dp(10)}});
export function episodeLabel(v: {
  title?: string;
  season?: number;
  episode?: number;
}) {
  return [
    v.title,
    v.season != null && v.episode != null
      ? '(' + v.season + '×' + v.episode + ')'
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}
