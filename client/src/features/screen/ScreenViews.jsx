import { memo, useEffect, useRef, useState } from "react";
import { useQuery } from "convex/react";
import { motion } from "framer-motion";
import { api } from "../../../../convex/_generated/api";
import TrackPlayer from "../../components/TrackPlayer";
import PlayerBox from "../../components/PlayerBox";
import recordLogo from "../../components/record-logo.svg";
import { fallBackToOriginal, largeCoverArt } from "../../utils/coverArt";
import { useSecondsUntil } from "../quickplay/useQuickPlay";
import { pickStatus, ratingVotes, screenJoinUrl, submitterLabel } from "./screenModel";
import { usePortrait } from "./stage";

/** The site's host as people type it: no "www.". */
function siteLabel() {
  return typeof window === "undefined" ? "aux-wars.com" : window.location.host.replace(/^www\./, "");
}

/** Renders the QR code for `url` (the QR library loads on demand). */
function useQrDataUrl(url) {
  const [state, setState] = useState({ src: null, failed: false });
  useEffect(() => {
    let cancelled = false;
    import("qrcode")
      .then((qr) => qr.toDataURL(url, { margin: 2, width: 640, errorCorrectionLevel: "M" }))
      .then((src) => {
        if (!cancelled) setState({ src, failed: false });
      })
      .catch(() => {
        if (!cancelled) setState({ src: null, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [url]);
  return state;
}

/** Quiet corner tag so someone arriving mid-game can still join. */
export function ScreenJoinTag({ code }) {
  const portrait = usePortrait();
  return (
    <p className={`absolute z-30 text-white/50 ${portrait ? "top-6 inset-x-0 text-center text-2xl" : "top-6 right-8 text-lg"}`}>
      Join at {siteLabel()} · <span className="font-semibold text-white/80 tracking-wider">{code}</span>
    </p>
  );
}

/** "The prompt is:" with the prompt, sized for across the room. */
function ScreenPromptCard({ prompt, size: requested = "lg" }) {
  // Upright screens are often a phone across the table: never the small size.
  const portrait = usePortrait();
  const size = portrait && requested === "sm" ? "md" : requested;
  if (size === "md") {
    return (
      <div className="w-full">
        <p className="text-gray-400 mb-2 text-2xl">The prompt is:</p>
        <div className="bg-[#242424] rounded-xl px-7 py-5">
          <p className="font-bold text-white leading-snug text-3xl">&quot;{prompt}&quot;</p>
        </div>
      </div>
    );
  }
  return (
    <div className="w-full">
      <p className={`text-gray-400 mb-3 ${size === "lg" ? "text-2xl" : "text-lg"}`}>The prompt is:</p>
      <div className={`bg-[#242424] rounded-xl ${size === "lg" ? "px-10 py-8" : "px-6 py-4"}`}>
        <p className={`font-bold text-white leading-snug ${size === "lg" ? "text-5xl" : "text-2xl"}`}>
          &quot;{prompt}&quot;
        </p>
      </div>
    </div>
  );
}

/** Round dots, one per player, filled for the ones who are done. */
function ProgressDots({ done, total }) {
  return (
    <div className="flex gap-3">
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`h-4 w-4 rounded-full transition-all duration-300 ${i < done ? "bg-[#68d570]" : "bg-[#414141]"}`}
        />
      ))}
    </div>
  );
}

/** Countdown pill for a deadline, matching the phones' timer. */
function CountdownPill({ deadline }) {
  const left = useSecondsUntil(deadline);
  if (left === null) return null;
  const mins = Math.floor(left / 60);
  const secs = String(left % 60).padStart(2, "0");
  return (
    <div
      className={`px-6 py-3 rounded-full font-bold text-3xl tabular-nums ${
        left <= 10 ? "bg-red-600 text-white" : "bg-[#242424] text-white"
      }`}
    >
      {mins}:{secs}
    </div>
  );
}

/**
 * Lobby: the room code and a QR for everyone in the room to join on their
 * own phone, and the players as they arrive.
 */
export function ScreenLobby({ code, room, players }) {
  const portrait = usePortrait();
  const qr = useQrDataUrl(screenJoinUrl(code));
  const cap = room?.settings?.hostPro ? 50 : 12;
  const seated = players.filter((p) => !p.isWaiting);
  const qrBox = (size) => (
    <div className="rounded-xl bg-white flex items-center justify-center" style={{ width: size, height: size }}>
      {qr.src ? (
        <img src={qr.src} alt="QR code to join this game" className="w-full h-full rounded-xl" />
      ) : qr.failed ? (
        <p className="text-xl text-black text-center px-8">Join with the code instead.</p>
      ) : (
        <span role="status" className="h-12 w-12 rounded-full border-4 border-[#242424] border-t-transparent animate-spin">
          <span className="sr-only">Making the code...</span>
        </span>
      )}
    </div>
  );
  const playerList = (
    <>
      <div className="flex items-baseline justify-between mb-4">
        <p className="text-3xl">Players</p>
        <p className="text-2xl text-gray-400 tabular-nums">{seated.length}/{cap}</p>
      </div>
      {/* Past 8 players the rows tighten so a full room fits a 720p screen. */}
      <div className={`grid grid-cols-2 content-start overflow-hidden flex-1 min-h-0 ${seated.length > 8 ? "gap-1.5 lobby-players-compact" : "gap-3"} ${portrait ? "text-2xl" : seated.length > 8 ? "text-lg" : "text-xl"}`}>
        {seated.map((p) => (
          <PlayerBox
            key={p.playerId || p._id}
            playerId={p.playerId}
            name={p.name}
            isPlayerHost={!!p.isHost}
            isReady={!!p.isReady}
            canKick={false}
          />
        ))}
      </div>
    </>
  );

  if (portrait) {
    return (
      <div data-vital="screen-lobby" className="h-full w-full flex flex-col px-12 py-14 text-white">
        <p className="text-3xl text-gray-400 text-center">Join at {siteLabel()} with the code</p>
        <p className="text-[124px] leading-none font-bold tracking-[0.06em] mt-3 text-center">{code}</p>
        <div className="flex flex-col items-center gap-4 mt-10">
          {qrBox(420)}
          <p className="text-3xl text-gray-300">Scan to join</p>
        </div>
        <div className="mt-10 flex-1 min-h-0 flex flex-col">{playerList}</div>
        <p className="text-2xl text-white/50 mt-4 text-center">Waiting for the host to start.</p>
      </div>
    );
  }

  return (
    <div data-vital="screen-lobby" className="h-full w-full flex gap-14 px-16 py-14 text-white">
      <div className="flex-1 min-w-0 flex flex-col">
        <p className="text-2xl text-gray-400">Join at {siteLabel()} with the code</p>
        <p className="text-[140px] leading-none font-bold tracking-[0.08em] mt-3">{code}</p>
        <div className="mt-10 flex-1 min-h-0 flex flex-col">{playerList}</div>
        <p className="text-2xl text-white/50 mt-4">Waiting for the host to start.</p>
      </div>
      <div className="w-[400px] shrink-0 flex flex-col items-center justify-center gap-5">
        {qrBox(400)}
        <p className="text-2xl text-gray-300">Scan to join</p>
      </div>
    </div>
  );
}

/** Prompt voting: the prompt, the skip votes, and the clock. */
export function ScreenPrompt({ code, room }) {
  const portrait = usePortrait();
  const status = useQuery(api.game.flow.getPromptVotingStatus, code ? { code } : "skip");
  // The query reports whole seconds left; turn that into a local deadline.
  const [deadline, setDeadline] = useState(null);
  const seconds = status?.timeRemaining;
  const prompt = status?.currentPrompt || room?.currentPrompt || "";
  useEffect(() => {
    if (typeof seconds === "number") setDeadline(Date.now() + seconds * 1000);
  }, [seconds, prompt]);
  const skipVotes = status?.skipVotes || 0;
  const needed = status?.majorityNeeded || 1;
  return (
    <div data-vital="screen-prompt" className={`h-full w-full flex flex-col items-center justify-center gap-12 text-white ${portrait ? "px-12" : "px-24"}`}>
      {deadline && <CountdownPill deadline={deadline} />}
      <motion.div key={prompt} className="w-full" initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3 }}>
        <ScreenPromptCard prompt={prompt} />
      </motion.div>
      <div className="flex flex-col items-center gap-3">
        <p className="text-2xl text-gray-400 text-center">Not feeling it? Vote to skip on your phone.</p>
        <div className={`flex items-center gap-4 text-gray-400 tabular-nums ${portrait ? "text-2xl" : "text-xl"}`}>
          <span>{skipVotes}/{needed} votes to skip</span>
          <div className="w-64 h-3 bg-[#242424] rounded-full overflow-hidden">
            <div className="h-full bg-[#68d570] transition-all duration-300" style={{ width: `${Math.min(1, skipVotes / needed) * 100}%` }} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Song selection: the prompt and who has picked. Never which songs. */
export function ScreenSelection({ room, players }) {
  const portrait = usePortrait();
  const { picked, waiting } = pickStatus(players, room?.currentRound);
  const anonymous = Boolean(room?.settings?.anonymousMode);
  const total = picked.length + waiting.length;
  const roundLength = room?.settings?.roundLength || 0;
  const deadline = room?.selectionStartedAt && roundLength > 0 ? room.selectionStartedAt + roundLength * 1000 : undefined;
  return (
    <div data-vital="screen-selection" className={`h-full w-full flex flex-col justify-center gap-12 text-white ${portrait ? "px-12" : "px-24"}`}>
      <div className="flex items-center justify-between">
        <p className="text-2xl text-gray-400">Round {room?.currentRound || 1} of {room?.settings?.numberOfRounds || 3}</p>
        {deadline && <CountdownPill deadline={deadline} />}
      </div>
      <ScreenPromptCard prompt={room?.currentPrompt || ""} />
      <div className="flex flex-col gap-5">
        <div className={`flex gap-6 ${portrait ? "flex-col items-start" : "items-center"}`}>
          <p className="text-3xl tabular-nums">{picked.length} of {total} picked</p>
          <ProgressDots done={picked.length} total={total} />
        </div>
        {/* Songs are rated in the order they were picked, so live names would
            tell an anonymous room who picked which song. */}
        {!anonymous && (
          <div className="flex flex-wrap gap-3 text-2xl">
          {picked.map((p) => (
            <span key={p.playerId} className="rounded-full bg-[#242424] px-5 py-2 text-white">
              <span className="text-[#68d570] mr-2" aria-hidden="true">✓</span>{p.name}
            </span>
          ))}
          {waiting.map((p) => (
            <span key={p.playerId} className="rounded-full border border-[#414141] px-5 py-2 text-white/45">
              {p.name}
            </span>
          ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The song being rated: plays out loud here, once (no loop: the server
 * moves on shortly after the clip ends), with its art, video or SoundCloud
 * player and a progress bar. Give it a `key` per song to reset it.
 */
const ScreenClip = memo(function ScreenClip({ song, audioOn, coverSize = 420 }) {
  const playerRef = useRef(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [started, setStarted] = useState(false); // has played at least once
  const videoId = song?.videoId;
  const soundcloudUrl = song?.soundcloudUrl;
  // YouTube and SoundCloud draw their own box; a preview shows the cover.
  const hasPlayerBox = !!(videoId || soundcloudUrl);
  const startTime = song?.snippet?.startTime ?? 0;
  const endTime = song?.snippet?.endTime ?? 0;

  // The start tap came while this song was already loaded: play it now.
  useEffect(() => {
    if (audioOn && duration > 0 && !started) playerRef.current?.play?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioOn, duration > 0]);

  // If the browser still refused to start the song, offer a tap. Not after
  // it has played: then it stopped because the clip ended.
  useEffect(() => {
    if (playing) setStarted(true);
    if (!audioOn || duration <= 0 || playing || started) {
      setBlocked(false);
      return undefined;
    }
    const t = setTimeout(() => setBlocked(true), 3000);
    return () => clearTimeout(t);
  }, [audioOn, duration, playing, started]);

  const progress = duration > 0 ? Math.min(1, time / duration) : 0;
  return (
    <div className="flex flex-col gap-5 w-full">
      <div className="relative">
        {!hasPlayerBox && song?.albumCover && (
          <img
            src={largeCoverArt(song.albumCover)}
            onError={fallBackToOriginal(song.albumCover)}
            alt={`${song.name} album art`}
            className="rounded-xl object-cover shadow-lg mx-auto"
            style={{ width: coverSize, height: coverSize }}
          />
        )}
        <div className={hasPlayerBox ? "w-full" : "hidden"}>
          <TrackPlayer
            ref={playerRef}
            videoId={videoId}
            soundcloudUrl={soundcloudUrl}
            src={song?.previewUrl}
            name={song?.name}
            artist={song?.artist}
            artwork={song?.albumCover}
            startTime={startTime}
            endTime={endTime}
            autoPlay={audioOn}
            showControls={false}
            onReady={(d) => setDuration(d)}
            onTimeUpdate={setTime}
            onPlayingChange={setPlaying}
          />
        </div>
        {blocked && (
          <button
            type="button"
            onClick={() => playerRef.current?.play?.()}
            className="absolute inset-0 flex items-center justify-center bg-black/50 rounded-xl text-2xl font-semibold text-white"
          >
            Tap to play the song
          </button>
        )}
      </div>
      {duration > 0 && (
        <div className="h-2 w-full rounded-full bg-[#333] overflow-hidden">
          <div className="h-full bg-[#68d570] transition-[width] duration-300 ease-linear" style={{ width: `${progress * 100}%` }} />
        </div>
      )}
    </div>
  );
});

/** Rating: the song playing out loud, who picked it (unless anonymous), and the votes. */
export function ScreenRating({ code, room, song, audioOn }) {
  const portrait = usePortrait();
  const status = useQuery(api.game.flow.getCurrentRatingStatus, code ? { code } : "skip");
  const submissions = useQuery(api.game.flow.getSubmissionStatus, code ? { code } : "skip");
  const votes = ratingVotes(status);
  const by = submitterLabel(song, room?.settings?.anonymousMode);
  const index = room?.currentRatingIndex ?? 0;
  const totalSongs = submissions?.submitted || submissions?.total || 0;
  const details = (
    <div className="flex flex-col gap-2 min-w-0">
      <p className={`text-gray-400 ${portrait ? "text-2xl" : "text-xl"}`}>Song {index + 1}{totalSongs ? ` of ${totalSongs}` : ""}</p>
      <p className="text-5xl font-bold leading-tight line-clamp-2">{song?.name}</p>
      <p className="text-3xl text-gray-300 truncate">{song?.artist}</p>
      {by && <p className={`text-gray-400 mt-1 truncate ${portrait ? "text-3xl" : "text-2xl"}`}>Picked by {by}</p>}
    </div>
  );
  const voteRow = (
    <div className="flex items-center gap-6">
      <p className={`tabular-nums ${portrait ? "text-3xl" : "text-2xl"}`}>{votes.submitted} of {votes.total} voted</p>
      <ProgressDots done={votes.submitted} total={votes.total} />
    </div>
  );

  // One tree for both orientations, so rotating mid-song keeps the player
  // (and the song) playing instead of remounting it.
  const prompt = <ScreenPromptCard prompt={room?.currentPrompt || ""} size="sm" />;
  return (
    <div
      data-vital="screen-rating"
      className={`h-full w-full flex text-white ${portrait ? "flex-col justify-center gap-9 px-12 pt-20 pb-12" : "items-center gap-14 px-16 pt-16 pb-12"}`}
    >
      <div className={portrait ? "w-full" : `${song?.videoId || song?.soundcloudUrl ? "w-[620px]" : "w-[440px]"} shrink-0`}>
        <ScreenClip key={song?.songId} song={song} audioOn={audioOn} coverSize={portrait ? 480 : 420} />
      </div>
      <div className={`flex flex-col ${portrait ? "gap-9" : "flex-1 min-w-0 gap-8"}`}>
        {!portrait && prompt}
        {details}
        {voteRow}
        {portrait && prompt}
      </div>
    </div>
  );
}

/** The rating phase before its song arrives, or while the last one is totaled. */
export function ScreenTallying() {
  return (
    <div role="status" className="h-full w-full flex flex-col items-center justify-center gap-5 text-white">
      <div className="h-16 w-16 rounded-full border-[6px] border-white/15 border-t-[#68d570] animate-spin" aria-hidden="true" />
      <p className="text-3xl font-semibold">Tallying...</p>
    </div>
  );
}

/** Round result: the winning song big, the rest ranked beside it. */
export function ScreenResults({ code, room }) {
  const portrait = usePortrait();
  const round = room?.currentRound || 1;
  const results = useQuery(api.game.flow.getRoundResults, code ? { code, round } : "skip");
  const songs = results?.songs || [];
  const [winner, ...rest] = songs;
  const isFinal = round >= (room?.settings?.numberOfRounds || 3);
  const cover = portrait ? 260 : 300;
  return (
    <div data-vital="screen-results" className={`h-full w-full flex flex-col text-white ${portrait ? "px-12 pt-20 pb-12" : "px-16 pt-16 pb-10"}`}>
      <p className={`text-gray-400 ${portrait ? "text-2xl line-clamp-2" : "text-2xl"}`}>
        Round {round} results{room?.currentPrompt ? <> · <span className="text-white/70">&quot;{room.currentPrompt}&quot;</span></> : null}
      </p>
      {!winner ? (
        <ScreenTallying />
      ) : (
        <div className={`flex-1 min-h-0 flex mt-8 ${portrait ? "flex-col gap-8" : "gap-14"}`}>
          <motion.div
            className={`shrink-0 flex flex-col items-center text-center ${portrait ? "w-full" : "w-[400px]"}`}
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.6, delay: 0.2 }}
          >
            <div className="relative">
              <img
                src={largeCoverArt(winner.albumCover)}
                onError={fallBackToOriginal(winner.albumCover)}
                alt="Album Cover"
                className="rounded-xl shadow-lg object-cover"
                style={{ width: cover, height: cover }}
              />
              <div className="absolute -top-7 -right-7 flex items-center bg-[#191414] bg-opacity-90 rounded-2xl px-3 py-1 shadow-lg">
                <img src={recordLogo} alt="Record" className="w-14 h-14 mr-1" />
                <span className="text-4xl font-bold">x{winner.totalRecords}</span>
              </div>
            </div>
            <p className={`text-4xl font-bold text-[#68d570] truncate max-w-full ${portrait ? "mt-5" : "mt-6"}`}>{winner.player?.name}</p>
            <p className={`mt-1 truncate max-w-full ${portrait ? "text-3xl" : "text-2xl"}`}>{winner.name}</p>
            <p className={`text-gray-300 truncate max-w-full ${portrait ? "text-2xl" : "text-xl"}`}>{winner.artist}</p>
          </motion.div>
          {/* More than five do not fit one column beside the winner on a wide screen; past eight the rows tighten too. */}
          <div className={`flex-1 min-w-0 overflow-hidden ${portrait ? "flex flex-col gap-2" : rest.length > 8 ? "grid grid-cols-2 content-start gap-2" : rest.length > 5 ? "grid grid-cols-2 content-start gap-3" : "flex flex-col gap-3"}`}>
            {rest.map((s, i) => (
              <motion.div
                key={s.songId || i}
                className={`flex items-center gap-5 rounded-lg bg-[#242424]/85 px-4 ${portrait || rest.length > 8 ? "py-2" : "py-3"}`}
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.4, delay: 0.5 + i * 0.1 }}
              >
                <img src={s.albumCover} alt="Album Cover" className={`rounded-md object-cover shrink-0 ${portrait ? "w-14 h-14" : "w-16 h-16"}`} />
                <div className="flex-1 min-w-0">
                  <p className="text-2xl font-bold truncate">{s.player?.name}</p>
                  <p className={`text-gray-300 truncate ${portrait ? "text-xl" : "text-lg"}`}>{s.name} · {s.artist}</p>
                </div>
                <div className="flex items-center shrink-0">
                  <img src={recordLogo} alt="Record Logo" className={`mr-1 ${portrait ? "w-10 h-10" : "w-12 h-12"}`} />
                  <span className="text-3xl font-bold tabular-nums">{s.totalRecords}</span>
                </div>
              </motion.div>
            ))}
          </div>
        </div>
      )}
      <p className={`text-white/50 mt-4 ${portrait ? "text-2xl text-center" : "text-xl"}`}>
        {isFinal ? "Waiting for the host to show the final results." : "Waiting for the host to start the next round."}
      </p>
    </div>
  );
}
