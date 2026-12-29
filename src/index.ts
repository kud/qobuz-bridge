import {
  connect,
  createKeychainStore,
  readNowPlayingTrackId,
} from "@kud/qobuz"
import { sendMediaKey } from "@kud/macos-media-keys"
import { createNowPlayingBridge } from "@kud/macos-nowplaying-bridge"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { errorMessage, isAuthError, LOGIN_COMMAND, openClient } from "./client.js"
import { createErrorReporter } from "./errors.js"
import { install, uninstall } from "./launchd.js"
import {
  initialState,
  isStale,
  stateAfterWrite,
  type PlaybackState,
  type Position,
} from "./playback.js"

const PLAYER_STATE_PATH = join(
  homedir(),
  "Library/Application Support/Qobuz/player-0.json",
)
const POLL_INTERVAL_MS = 500
const RETRY_DELAY_MS = 3000

// The whole @kud/qobuz suite (CLI, bridge, …) shares one Keychain entry — the
// default service "qobuz" — so logging in through any of them connects them all.
const store = createKeychainStore()

// @kud/qobuz resolves the track but not playback position; read it straight
// from the player state file (player.data.position.value is milliseconds).
const readPosition = async (): Promise<Position | undefined> => {
  try {
    const file = JSON.parse(await readFile(PLAYER_STATE_PATH, "utf8"))
    const player = file?.player?.data ?? file?.player
    const { value, timestamp } = player?.position ?? {}
    return typeof value === "number" && typeof timestamp === "number"
      ? { value, timestamp }
      : undefined
  } catch {
    return undefined
  }
}

const logError = (error: unknown) => console.error(String(error))

// Read a secret without echoing it — the token is sensitive and shouldn't linger
// on screen or in scrollback. Node's readline has no masking, so print the label
// ourselves and then mute the line writer for the answer the user types.
const promptHidden = (label: string): Promise<string> =>
  new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    process.stdout.write(label)
    ;(rl as unknown as { _writeToOutput: () => void })._writeToOutput = () => {}
    rl.question("", (answer) => {
      rl.close()
      process.stdout.write("\n")
      resolve(answer.trim())
    })
  })

// The bridge stores its Qobuz token here, in the store shared with the rest of the
// suite. connect() does the real work — fetch the app id, validate, persist — so
// this command only has to source the token, which Qobuz exposes nowhere but the
// browser's own network requests. Accepts the token as an argument for scripting,
// otherwise prompts for it hidden so it stays out of shell history.
const login = async () => {
  const provided = process.argv[3]
  // The DevTools walkthrough only matters when we're about to prompt for it.
  if (provided === undefined) {
    console.log(
      "Log in at https://play.qobuz.com/login, then open DevTools → Network,",
    )
    console.log("click any request to www.qobuz.com/api.json, and copy its")
    console.log("X-User-Auth-Token request header.\n")
  }
  const token = provided ?? (await promptHidden("X-User-Auth-Token: "))
  if (!token) {
    console.error("No token provided.")
    process.exit(1)
  }
  try {
    await connect({ token, store, loginCommand: LOGIN_COMMAND })
  } catch (error) {
    console.error(`✗ ${errorMessage(error)}`)
    process.exit(1)
  }
  console.log('✓ connected — token stored in the Keychain (service "qobuz").')
  console.log("Next: qobuz-bridge install")
}

const run = async () => {
  if (process.platform !== "darwin") {
    throw new Error("@kud/qobuz-bridge only works on macOS")
  }

  // A missing token surfaces here for the launchd daemon too, so keep it a clear
  // one-liner in the log rather than an unhandled stack trace.
  const client = await openClient(store).catch((error: unknown) => {
    if (isAuthError(error)) {
      console.error(errorMessage(error))
      process.exit(1)
    }
    throw error
  })
  const bridge = await createNowPlayingBridge()

  // Control Center buttons → Qobuz, via the system media keys its event tap catches.
  bridge.on("next", () => void sendMediaKey("next").catch(logError))
  bridge.on("previous", () => void sendMediaKey("previous").catch(logError))
  for (const event of ["play", "pause", "toggle"] as const) {
    bridge.on(event, () => void sendMediaKey("play").catch(logError))
  }

  // Surface polling failures (e.g. a token expiring mid-run) in the log, once
  // per distinct error rather than every POLL_INTERVAL_MS.
  const pollErrors = createErrorReporter((message) => console.error(message))
  type Track = NonNullable<Awaited<ReturnType<typeof client.nowPlaying>>>
  let track: Track | undefined
  let position: Position | undefined
  let state: PlaybackState = "paused"
  let busy = false
  let retryAt = 0

  // The local file is checked often; the API is called only on a track change.
  const poll = async () => {
    const now = Date.now()
    const trackId = await readNowPlayingTrackId()
    let changed = false

    if (trackId !== undefined && trackId !== track?.id && now >= retryAt) {
      try {
        const first = track === undefined
        track = await client.tracks.get(trackId)
        pollErrors.clear()
        const current = await readPosition()
        state = first && current ? initialState(current, now) : "playing"
        position = current
        changed = true
        console.log(`now playing → ${track.title} — ${track.artist?.name ?? "?"}`)
      } catch (error) {
        retryAt = now + RETRY_DELAY_MS
        pollErrors.report(errorMessage(error))
        return
      }
    }
    if (!track) return

    const next = await readPosition()
    if (
      next &&
      (next.timestamp !== position?.timestamp || next.value !== position.value)
    ) {
      const result = position
        ? stateAfterWrite(position, next, state)
        : { state, seeked: true }
      if (result.state !== state || result.seeked) changed = true
      state = result.state
      position = next
    } else if (position && state === "playing" && isStale(position, Date.now())) {
      state = "paused"
      changed = true
    }
    if (!changed) return

    const sinceWrite =
      position && state === "playing"
        ? Math.max(0, Date.now() - position.timestamp)
        : 0
    bridge.update({
      title: track.title,
      artist: track.artist?.name,
      album: track.album?.title,
      artworkUrl: track.album?.image?.large ?? track.album?.image?.small,
      duration: track.duration,
      elapsed: ((position?.value ?? 0) + sinceWrite) / 1000,
      rate: state === "playing" ? 1 : 0,
      state,
    })
  }

  const tick = async () => {
    if (busy) return
    busy = true
    try {
      await poll()
    } finally {
      busy = false
    }
  }

  const shutdown = () => {
    bridge.stop()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  await tick()
  setInterval(() => void tick(), POLL_INTERVAL_MS)
  console.log("qobuz-bridge running — open Control Center. Ctrl-C to quit.")
}

const main = async () => {
  const command = process.argv[2]
  if (command === "login") return login()
  if (command === "install") {
    // Loading the launchd agent starts the daemon immediately (RunAtLoad), and it
    // would crash-loop on missing credentials. Refuse up front with a fix instead.
    // openClient only reads the store, so this costs no network round trip.
    await openClient(store).catch((error: unknown) => {
      if (isAuthError(error)) {
        console.error(errorMessage(error))
        process.exit(1)
      }
      throw error
    })
    return install()
  }
  if (command === "uninstall") return uninstall()
  return run()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
