# StremioVegaOS

An unofficial, **work-in-progress** Stremio client for Fire TV devices running Amazon Vega OS. The goal is to mimic the **computer version of Stremio** on a TV you can operate entirely with the Fire TV remote. The interface runs in React Native for Vega, and the app includes an on-device playback engine so you can turn your computer off after installation.

## What works today

- Sign in with a Stremio account, browse catalogs, search, and open your library and Continue Watching row inside the app.
- Select a season, episode, and stream. During playback, open the episode drawer to switch episodes.
- Press the remote’s Play/Pause button to control playback, including when the controls are hidden. Focus the timeline and press Left or Right to seek. Hold the button to move faster. The player also has audio and subtitle controls.
- Focus the volume bar and press OK, then Left or Right to change the volume. Press OK again when done. The app’s volume and mute do not change Dolby sound that the stick passes to the TV without decoding it. For those films, use the remote’s volume buttons or set the stick’s sound output to PCM.
- In Matroska (`.mkv`) files with several audio languages, the audio menu switches between them. The film opens again at the same moment, so there is a short pause.
- Resume on the Mac after watching on Fire TV, or the other way around. When the countdown ends, the player looks for the same source on the next episode. Cancel the countdown to stop, or select a source manually if the previous provider is unavailable.
- Resume keeps your bookmark until the player reaches it. If the saved source repeatedly rejects the seek, the **Resume** button can try an MP4 for the same episode from the same add-on. When you pick a stream yourself, **Try another source at…** lets you switch at the saved time.
- Adjust timing, size and vertical position for external subtitles and embedded tracks that expose text cues. Other embedded tracks use Vega’s caption renderer.
- In **Settings → Account integrations**, scan the release-calendar QR code on your phone. If your account is linked to Trakt, you can opt in to sharing playback from this TV.
- In **Player → Options → Cast to a device**, select a Google Cast receiver for a direct HTTPS stream. The receiver must be able to open the URL. Handoff still needs verification on physical Google Cast hardware.

### Verification and remaining work

| Feature | Current status |
| --- | --- |
| Continue Watching and next episode | Tested with a three-episode sample on a physical Fire TV and Stremio for macOS. The TV resumed Chapter 1, advanced to Chapter 2, and the Mac resumed Chapter 2 at 00:24 of 00:36. |
| Resume across sources | Tested on two episodes on a physical Fire TV. The player retained the original bookmarks across failed seeks, resumed both episodes on alternate sources, and reopened both through their resume links. Some original sources still reject seeking. |
| Add-on sync | A test add-on installed on the Mac appeared on Fire TV. Removing it on the TV also removed its streams from the Mac. |
| Local HTTP playback | Verified video and seeking on the TV through the loopback media path. Individual codecs and stream formats still depend on the device. |
| YouTube trailers | YouTube links open through the system URL handler. On the test Fire TV the web handler is Silk. The native YouTube launch test opened its Home screen. |
| Trakt | Ordered playback events have automated coverage. Updating a real linked Trakt history still needs an end-to-end check. |
| Fire TV Home and Appstore | The launcher row requires a catalog integrated with Amazon. The Appstore submission is pending. [Amazon Watch Activity](https://developer.amazon.com/docs/vega/2.0/watch-activity) |


## Get started

The build below targets an **ARMv7 Vega Fire TV**. It was tested on macOS with Vega SDK 2.0.15159. Install Git, Node.js 20.19.4 or newer, npm, Go 1.27 or newer, and the Amazon Vega SDK. Run the shell block with Bash or Zsh, including if Fish is your default shell. If you installed the SDK elsewhere, adjust the environment-file path. [Amazon Vega developer documentation](https://developer.amazon.com/docs/vega/)

```sh
git clone https://github.com/Sk7w4tch3r/StremioVegaOS.git
cd StremioVegaOS
. "$HOME/vega/env"
npm ci --legacy-peer-deps
```

Build the on-device engine and its native bridge from source. Run these commands from the repository root.

```sh
sh modules/engine/build-armv7.sh
npx --no-install tsc -p modules/tsconfig.json
(cd modules && vega build -t armv7 -b Release)
```

Type-check the app, run the tests, and build an installable package with its JavaScript bundled.

```sh
npx --no-install tsc --noEmit
npm test -- --runInBand
npx --no-install react-native build-vega --target armv7 --build-type Release --build-number 32 --use-system-js-bundles true
```

For a device install, enable Developer Mode and network debugging on your Vega Fire TV. Connect your computer to the same network and replace the example address with the TV's IP. If multiple devices are connected, specify the intended device with the Vega CLI's `-d` option when installing and launching.

```sh
vega exec vda connect FIRE_TV_IP
vega device list
vega device install-app -p build/armv7-release/stremio-native_armv7.vpkg
vega device launch-app -a com.stremio.vega.native.main
```

## Contributing

**Contributions are welcome.** If you find a problem, open an issue with your Fire TV model, Vega OS version, the screen you were on, and the remote buttons needed to reproduce it. For a desktop UI difference, a screenshot with personal details cropped out is especially helpful.

To contribute code, fork the repository, create a branch, and make a focused change. Run the type check and tests above. For player or navigation changes, describe what you tried on a physical TV in your pull request. Please omit account tokens and private stream or add-on URLs from reports.

| To work on | Start here |
| --- | --- |
| Home, title details, settings, or playback | `src/screens/` |
| Focusable controls and season navigation | `src/components/` |
| Accounts, add-ons, captions, or watch history | `src/api/` |
| The on-device engine and its React Native bridge | `modules/engine/` and `modules/kepler/` |
| Player, history, and navigation tests | `test/` |

## Credits

This community project uses Stremio as its design reference. Stremio branding and third-party assets belong to their respective owners. The player time formatter comes from Stremio Web, and parts of the TV layout and artwork are based on the Stremio Android TV interface. [Stremio Web source](https://github.com/Stremio/stremio-web) · [Included Stremio Web license](vendor/stremio-web/LICENSE.md)

The interface uses Plus Jakarta Sans. The native torrent engine uses anacrolix/torrent, and receiver discovery and handoff use go-chromecast. [Font license](vendor/plus-jakarta-sans/OFL.txt) · [anacrolix/torrent](https://github.com/anacrolix/torrent) · [go-chromecast](https://github.com/vishen/go-chromecast)
